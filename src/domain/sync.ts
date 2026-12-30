import { createHash } from 'node:crypto';
import type { DB } from '../db.ts';
import { tx, now, audit } from '../db.ts';
import type { OrderProvider, SourceOrder } from '../providers/types.ts';

export function orderHash(o: SourceOrder): string {
  const canon = {
    status: o.status, fx: o.fulfillExternal,
    lines: [...o.lines].sort((a, b) => a.externalLineId.localeCompare(b.externalLineId)).map(l => [l.externalLineId, l.commercialSku, l.qty]),
    // rastreio/etiqueta NÃO entram: o ML cria o rastreio quando a etiqueta é gerada e isso não muda o conteúdo do volume
    packages: [...o.packages].sort((a, b) => a.volumeNo - b.volumeNo).map(p => [p.volumeNo, [...p.lines].sort((a, b) => a.externalLineId.localeCompare(b.externalLineId)).map(l => [l.externalLineId, l.qty])]),
  };
  return createHash('sha256').update(JSON.stringify(canon)).digest('hex').slice(0, 32);
}

/** Grava/atualiza um pedido da fonte no banco local. Nunca grava nome/endereço de comprador. */
function mergeDuplicates(o: SourceOrder): SourceOrder {
  const lines = new Map<string, SourceOrder['lines'][number]>();
  for (const l of o.lines) { const e = lines.get(l.externalLineId); if (e) e.qty += l.qty; else lines.set(l.externalLineId, { ...l }); }
  const packages = o.packages.map(p => {
    const m = new Map<string, number>();
    for (const pl of p.lines) m.set(pl.externalLineId, (m.get(pl.externalLineId) ?? 0) + pl.qty);
    return { ...p, lines: [...m].map(([externalLineId, qty]) => ({ externalLineId, qty })) };
  });
  return { ...o, lines: [...lines.values()], packages };
}

export function upsertOrder(db: DB, source: string, input: SourceOrder): 'novo' | 'atualizado' | 'igual' {
  const o = mergeDuplicates(input);
  return tx(db, () => {
    db.prepare('INSERT INTO shops(source, platform, external_id, name) VALUES (?,?,?,?) ON CONFLICT(source, external_id) DO UPDATE SET name = excluded.name, platform = excluded.platform')
      .run(source, o.shop.platform, o.shop.externalId, o.shop.name);
    const shop = db.prepare('SELECT id FROM shops WHERE source = ? AND external_id = ?').get(source, o.shop.externalId) as any;
    const hash = orderHash(o);
    const existing = db.prepare('SELECT * FROM orders WHERE source = ? AND shop_id = ? AND external_id = ?').get(source, shop.id, o.externalId) as any;
    const ts = now();
    // Só é "igual" se a situação gravada também bate: um pedido marcado "saiu da lista da fonte" (fora_escopo) que volta
    // à lista com o mesmo conteúdo precisa voltar a "pronto" (antes ficava preso em Fora da fila).
    if (existing && existing.content_hash === hash && existing.status === o.status) {
      db.prepare('UPDATE orders SET synced_at = ?, deadline_at = COALESCE(?, deadline_at), source_status = ? WHERE id = ?').run(ts, o.deadlineAt ?? null, o.sourceStatus ?? null, existing.id);
      for (const p of o.packages) if (p.trackingCode) db.prepare('UPDATE packages SET tracking_code = ? WHERE order_id = ? AND volume_no = ?').run(p.trackingCode, existing.id, p.volumeNo);
      return 'igual';
    }
    let orderId: number;
    if (!existing) {
      const r = db.prepare('INSERT INTO orders(source, shop_id, external_id, order_number, platform, status, source_status, fulfill_external, deadline_at, content_hash, synced_at, first_seen_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(source, shop.id, o.externalId, o.orderNumber, o.shop.platform, o.status, o.sourceStatus ?? null, o.fulfillExternal ? 1 : 0, o.deadlineAt ?? null, hash, ts, ts);
      orderId = Number(r.lastInsertRowid);
    } else {
      orderId = existing.id;
      db.prepare('UPDATE orders SET status = ?, source_status = ?, fulfill_external = ?, deadline_at = ?, content_hash = ?, synced_at = ? WHERE id = ?')
        .run(o.status, o.sourceStatus ?? null, o.fulfillExternal ? 1 : 0, o.deadlineAt ?? null, hash, ts, orderId);
    }
    // Pacotes já em conferência ou conferidos não têm linhas reescritas: a divergência é detectada na finalização.
    const busy = db.prepare("SELECT id, check_status FROM packages WHERE order_id = ? AND check_status != 'pendente'").all(orderId) as any[];
    if (busy.length && existing) {
      for (const p of busy) {
        if (p.check_status === 'conferido') {
          db.prepare("UPDATE packages SET check_status = 'excecao' WHERE id = ?").run(p.id);
          db.prepare("INSERT INTO checkout_exceptions(package_id, type, reason, created_at) VALUES (?, 'alterado_apos_conferencia', ?, ?)")
            .run(p.id, `Pedido ${o.orderNumber} mudou na fonte após a conferência (situação: ${o.status}).`, ts);
        }
      }
      audit(db, { action: 'sync.pedido_alterado_em_conferencia', entity: 'order', entityId: orderId, details: { status: o.status } });
      return 'atualizado';
    }
    // Reescreve linhas e pacotes (somente pedidos sem conferência iniciada)
    const oldPk = db.prepare('SELECT id FROM packages WHERE order_id = ?').all(orderId) as any[];
    for (const p of oldPk) db.prepare('DELETE FROM package_lines WHERE package_id = ?').run(p.id);
    const lineIds = new Map<string, number>();
    for (const l of o.lines) {
      db.prepare('INSERT INTO order_lines(order_id, external_line_id, commercial_sku, name, variant, image_url, qty) VALUES (?,?,?,?,?,?,?) ON CONFLICT(order_id, external_line_id) DO UPDATE SET commercial_sku = excluded.commercial_sku, name = excluded.name, variant = excluded.variant, image_url = excluded.image_url, qty = excluded.qty')
        .run(orderId, l.externalLineId, l.commercialSku, l.name, l.variant ?? null, l.imageUrl ?? null, l.qty);
      const id = (db.prepare('SELECT id FROM order_lines WHERE order_id = ? AND external_line_id = ?').get(orderId, l.externalLineId) as any).id;
      lineIds.set(l.externalLineId, id);
    }
    const keep = new Set(o.lines.map(l => l.externalLineId));
    for (const r of db.prepare('SELECT id, external_line_id FROM order_lines WHERE order_id = ?').all(orderId) as any[])
      if (!keep.has(r.external_line_id)) db.prepare('UPDATE order_lines SET qty = 0 WHERE id = ?').run(r.id);
    const total = o.packages.length;
    for (const p of o.packages) {
      db.prepare('INSERT INTO packages(order_id, volume_no, volume_total, tracking_code, label_ref) VALUES (?,?,?,?,?) ON CONFLICT(order_id, volume_no) DO UPDATE SET volume_total = excluded.volume_total, tracking_code = excluded.tracking_code, label_ref = excluded.label_ref')
        .run(orderId, p.volumeNo, total, p.trackingCode ?? null, p.labelRef ?? null);
      const pk = (db.prepare('SELECT id FROM packages WHERE order_id = ? AND volume_no = ?').get(orderId, p.volumeNo) as any).id;
      for (const pl of p.lines) {
        const lid = lineIds.get(pl.externalLineId);
        if (lid) db.prepare('INSERT INTO package_lines(package_id, order_line_id, qty) VALUES (?,?,?)').run(pk, lid, pl.qty);
      }
    }
    return existing ? 'atualizado' : 'novo';
  });
}

const running = new WeakMap<object, Promise<any>>();
/** Uma sincronização por vez por fonte: o timer e o botão "Sincronizar agora" não se sobrepõem. */
export function runSync(db: DB, provider: OrderProvider, userId?: number, opts: { force?: boolean } = {}) {
  const cur = running.get(provider);
  if (cur) return cur;
  const p = runSyncOnce(db, provider, userId, opts).finally(() => running.delete(provider));
  running.set(provider, p);
  return p;
}

async function runSyncOnce(db: DB, provider: OrderProvider, userId?: number, opts: { force?: boolean } = {}) {
  const started = now();
  const run = db.prepare("INSERT INTO sync_runs(provider, started_at, status) VALUES (?, ?, 'executando')").run(provider.name, started);
  const runId = Number(run.lastInsertRowid);
  try {
    const orders = await provider.listOrders({ force: !!opts.force });
    let imported = 0, updated = 0;
    for (const o of orders) {
      const r = upsertOrder(db, provider.name, o);
      if (r === 'novo') imported++; else if (r === 'atualizado') updated++;
    }
    // Pedido pendente que sumiu da lista da fonte (conta respondeu OK) saiu da fila: expedido/cancelado fora deste sistema.
    const failed = new Set((provider.lastErrors ?? []).map(e => e.split(':')[0].replace('/', ':')));
    const gone = db.prepare(`SELECT o.id, s.external_id AS shop FROM orders o JOIN shops s ON s.id = o.shop_id
                               WHERE o.source = ? AND o.status = 'pronto' AND o.synced_at < ?
                                 AND NOT EXISTS (SELECT 1 FROM packages p WHERE p.order_id = o.id AND p.check_status <> 'pendente')`).all(provider.name, started) as any[];
    for (const g of gone) if (!failed.has(g.shop)) db.prepare("UPDATE orders SET status = 'fora_escopo', source_status = 'saiu da lista da fonte' WHERE id = ?").run(g.id);
    const partial = provider.lastErrors?.length ? provider.lastErrors.join(' | ').slice(0, 1000) : null;
    db.prepare('UPDATE sync_runs SET finished_at = ?, status = ?, imported = ?, updated = ?, partial_errors = ? WHERE id = ?').run(now(), partial ? 'parcial' : 'ok', imported, updated, partial, runId);
    reuseVerifiedMappings(db);
    suggestMappings(db);
    audit(db, { userId, action: 'sync.ok', entity: 'sync_run', entityId: runId, details: { imported, updated, total: orders.length } });
    return { ok: true as const, imported, updated, total: orders.length, partialErrors: provider.lastErrors ?? [] };
  } catch (e: any) {
    db.prepare("UPDATE sync_runs SET finished_at = ?, status = 'falhou', error = ? WHERE id = ?").run(now(), String(e?.message ?? e).slice(0, 500), runId);
    audit(db, { userId, action: 'sync.falhou', entity: 'sync_run', entityId: runId, details: { error: String(e?.message ?? e).slice(0, 200) } });
    return { ok: false as const, error: String(e?.message ?? e) };
  }
}

/** Canais que reaproveitam o vínculo verificado do mesmo SKU de anúncio em outro canal (pedido do usuário, 11/12/2026). */
export const REUSE_MAPPING_PLATFORMS = ['tiktok'];

/**
 * TikTok: o SKU do anúncio costuma ser o mesmo do Mercado Livre/Shopee. Se o mesmo SKU já tem vínculo VERIFICADO em outro
 * canal e todos apontam para o mesmo produto/kit, cria o vínculo verificado no TikTok (ou confirma uma sugestão não verificada).
 * Se os canais discordam, não faz nada (fica para vincular na mão).
 */
export function reuseVerifiedMappings(db: DB, platforms = REUSE_MAPPING_PLATFORMS) {
  let n = 0;
  for (const platform of platforms) {
    const skus = db.prepare(`SELECT DISTINCT ol.commercial_sku FROM order_lines ol JOIN orders o ON o.id = ol.order_id
                               WHERE o.platform = ? AND NOT EXISTS (SELECT 1 FROM sku_mappings m WHERE m.platform = o.platform AND m.commercial_sku = ol.commercial_sku AND m.verified = 1)`).all(platform) as any[];
    for (const { commercial_sku } of skus) {
      const alvos = db.prepare(`SELECT DISTINCT product_id, kit_id FROM sku_mappings WHERE commercial_sku = ? AND platform <> ? AND verified = 1`).all(commercial_sku, platform) as any[];
      if (alvos.length !== 1) continue;
      const { product_id, kit_id } = alvos[0];
      db.prepare(`INSERT INTO sku_mappings(platform, commercial_sku, product_id, kit_id, verified, suggested, created_at) VALUES (?,?,?,?,1,0,?)
                  ON CONFLICT(platform, commercial_sku) DO UPDATE SET product_id = excluded.product_id, kit_id = excluded.kit_id, verified = 1, suggested = 0
                  WHERE sku_mappings.verified = 0`).run(platform, commercial_sku, product_id ?? null, kit_id ?? null, now());
      audit(db, { userId: null, action: 'vinculo.reaproveitado', entity: 'sku_mapping', entityId: `${platform}:${commercial_sku}`, details: { product_id, kit_id } });
      n++;
    }
  }
  return n;
}

/**
 * Sugere vínculo quando o SKU do anúncio é IGUAL a um SKU físico do catálogo.
 * Fica "sugerido, não verificado": continua bloqueando a conferência até um supervisor verificar.
 */
export function suggestMappings(db: DB) {
  const rows = db.prepare(`SELECT DISTINCT o.platform, ol.commercial_sku, p.id AS product_id FROM order_lines ol JOIN orders o ON o.id = ol.order_id
                             JOIN products p ON upper(p.sku) = upper(trim(ol.commercial_sku, ' ' || char(9) || char(10) || char(13)))
                            WHERE NOT EXISTS (SELECT 1 FROM sku_mappings m WHERE m.platform = o.platform AND m.commercial_sku = ol.commercial_sku)`).all() as any[];
  for (const r of rows) db.prepare('INSERT OR IGNORE INTO sku_mappings(platform, commercial_sku, product_id, verified, suggested, created_at) VALUES (?,?,?,0,1,?)').run(r.platform, r.commercial_sku, r.product_id, now());
  const kits = db.prepare(`SELECT DISTINCT o.platform, ol.commercial_sku, k.id AS kit_id FROM order_lines ol JOIN orders o ON o.id = ol.order_id
                             JOIN kits k ON upper(k.sku) = upper(trim(ol.commercial_sku, ' ' || char(9) || char(10) || char(13)))
                            WHERE NOT EXISTS (SELECT 1 FROM sku_mappings m WHERE m.platform = o.platform AND m.commercial_sku = ol.commercial_sku)`).all() as any[];
  for (const r of kits) db.prepare('INSERT OR IGNORE INTO sku_mappings(platform, commercial_sku, kit_id, verified, suggested, created_at) VALUES (?,?,?,0,1,?)').run(r.platform, r.commercial_sku, r.kit_id, now());
  return rows.length + kits.length;
}
