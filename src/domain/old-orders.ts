// Aba "Pedidos antigos" (tela Pedidos): busca pedidos na loja por período (qualquer situação) ou pelo número, e baixa a
// etiqueta oficial DE NOVO. Nada é gravado em orders/packages/print_jobs: as outras abas não mudam.
// A etiqueta só é baixada se a loja já a gerou antes (nunca organiza coleta/envio por aqui) e sempre com motivo, auditado.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, existsSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DB } from '../db.ts';
import { audit, tx } from '../db.ts';
import { AppError } from './errors.ts';
import type { Actor } from './errors.ts';
import { allowedShops } from './shop-access.ts';
import type { SourceOrder } from '../providers/types.ts';
import type { MarketplacesProvider } from '../providers/marketplaces.ts';
import { explodeKits } from './label-template.ts';
import type { Page } from './label-template.ts';

export const OLD_MAX_DAYS = 366;   // até 1 ano para trás
export const OLD_CAP = 500;         // máximo de pedidos por conta numa busca

const DAY = 86400_000;
/** Data "AAAA-MM-DD" (horário de Brasília) → instante. fim=true → 23:59:59 do dia. */
export function brDay(s: string, fim = false): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new AppError('DADOS', 'Data inválida.', 400);
  const d = new Date(`${s}T${fim ? '23:59:59.999' : '00:00:00.000'}-03:00`);
  if (isNaN(d.getTime())) throw new AppError('DADOS', 'Data inválida.', 400);
  return d;
}

function canSee(db: DB, actor: Actor, o: SourceOrder) {
  const allowed = allowedShops(db, actor);
  return !allowed || allowed.some(a => a.platform === o.shop.platform && a.name === o.shop.name);
}

function row(o: SourceOrder) {
  const pk = o.packages[0];
  return {
    externalId: o.externalId, orderNumber: o.orderNumber, platform: o.shop.platform, shop: o.shop.name,
    createdAt: o.createdAt ?? null, status: o.status, statusText: o.statusText ?? o.sourceStatus ?? null, sourceStatus: o.sourceStatus ?? null,
    fulfillExternal: o.fulfillExternal, tracking: pk?.trackingCode ?? null, labelRef: pk?.labelRef ?? null, volumes: o.packages.length,
    items: o.lines.filter(l => l.qty > 0).map(l => ({ sku: l.commercialSku, name: l.name, variant: l.variant ?? null, qty: l.qty })),
  };
}
type Row = ReturnType<typeof row>;
const PREFIX: Record<string, string> = { ml: 'mercadolivre', sp: 'shopee', az: 'amazon', tt: 'tiktok', sh: 'shein' };
const accountKey = (externalId: string) => { const [p, acc] = externalId.split(':'); return `${PREFIX[p] ?? p}:${acc}`; };
const labelKey = (externalId: string, ref: string | null) => createHash('sha256').update(`${externalId}|${ref ?? ''}`).digest('hex').slice(0, 24);
const oldFile = (dataDir: string, externalId: string, ref: string | null) => join(dataDir, 'etiquetas', `antigo-${labelKey(externalId, ref)}.pdf`);

/** Linha guardada → pedaço de SourceOrder suficiente para decidir se a etiqueta pode sair. */
function asSource(r: Row): SourceOrder {
  return { externalId: r.externalId, orderNumber: r.orderNumber, shop: { externalId: '', name: r.shop, platform: r.platform }, status: r.status as any,
    sourceStatus: r.sourceStatus, fulfillExternal: r.fulfillExternal, lines: [], packages: [{ volumeNo: 1, labelRef: r.labelRef, lines: [] }] };
}

/** Marca em cada linha se a etiqueta pode sair (cópia salva de impressão normal ou da própria aba, ou a loja ainda entrega). */
function withLabelInfo(db: DB, dataDir: string, rows: Row[]) {
  const copies = new Set<string>();
  for (let i = 0; i < rows.length; i += 400) {
    const ids = rows.slice(i, i + 400).map(o => o.externalId);
    if (!ids.length) continue;
    for (const x of db.prepare(`SELECT o.external_id, j.label_file FROM print_jobs j JOIN packages p ON p.id = j.package_id JOIN orders o ON o.id = p.order_id
                                  WHERE j.label_source = 'oficial' AND j.label_file IS NOT NULL AND o.external_id IN (${ids.map(() => '?').join(',')})`).all(...ids) as any[])
      if (existsSync(x.label_file)) copies.add(x.external_id);
  }
  return rows.map(r => {
    const saved = copies.has(r.externalId) || existsSync(oldFile(dataDir, r.externalId, r.labelRef));
    const hint = labelHint(asSource(r), saved);
    return { ...r, canLabel: !hint, labelHint: hint, savedCopy: saved };
  });
}

/** "Puxar" da loja: busca por período ou número e GUARDA em old_orders (atualiza os que já existiam). */
export async function searchOldOrders(db: DB, actor: Actor, prov: MarketplacesProvider, q: { de?: string; ate?: string; contas?: string; numero?: string }, dataDir = '') {
  const numero = (q.numero ?? '').trim();
  const accounts = (q.contas ?? '').split(',').map(s => s.trim()).filter(Boolean);
  let from = new Date(Date.now() - 7 * DAY), to = new Date();
  if (!numero) {
    if (!q.de || !q.ate) throw new AppError('DADOS', 'Escolha a data inicial e a final.', 400);
    from = brDay(q.de); to = brDay(q.ate, true);
    if (to.getTime() > Date.now()) to = new Date();
    if (from > to) throw new AppError('DADOS', 'A data inicial é depois da final.', 400);
    if (Date.now() - from.getTime() > OLD_MAX_DAYS * DAY) throw new AppError('DADOS', `A busca vai até ${OLD_MAX_DAYS} dias para trás.`, 400);
  }
  const r = await prov.searchOld({ from, to, accounts, number: numero || undefined, cap: OLD_CAP });
  const visible = r.orders.filter(o => canSee(db, actor, o));
  saveOldOrders(db, visible);
  const rows = withLabelInfo(db, dataDir, visible.map(row)).sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
  return { rows, saved: visible.length, errors: r.errors, capped: r.capped, searched: r.searched, cap: OLD_CAP };
}

export function saveOldOrders(db: DB, orders: SourceOrder[]) {
  const ts = new Date().toISOString();
  const st = db.prepare(`INSERT INTO old_orders(external_id, account_key, platform, shop, order_number, created_at, status, status_text, source_status, data, fetched_at)
                         VALUES (?,?,?,?,?,?,?,?,?,?,?)
                         ON CONFLICT(external_id) DO UPDATE SET account_key = excluded.account_key, platform = excluded.platform, shop = excluded.shop,
                           order_number = excluded.order_number, created_at = COALESCE(excluded.created_at, old_orders.created_at), status = excluded.status,
                           status_text = excluded.status_text, source_status = excluded.source_status, data = excluded.data, fetched_at = excluded.fetched_at`);
  tx(db, () => { for (const o of orders) { const r = row(o); st.run(r.externalId, accountKey(r.externalId), r.platform, r.shop, r.orderNumber, r.createdAt, r.status, r.statusText, r.sourceStatus, JSON.stringify(r), ts); } });
}

/** Situações da aba (filtro). */
export const OLD_SITUACOES: Record<string, { label: string; where: string }> = {
  todos: { label: 'Todos', where: '1=1' },
  aberto: { label: 'Em aberto', where: "status = 'pronto'" },
  enviado: { label: 'Enviados / entregues', where: "status = 'expedido'" },
  cancelado: { label: 'Cancelados', where: "status = 'cancelado'" },
  outros: { label: 'Devolução / outros', where: "status = 'fora_escopo'" },
};

/** Pedidos antigos já puxados (guardados no Checkout): filtros por compra, conta, situação e busca. */
export function listSavedOldOrders(db: DB, actor: Actor, dataDir: string, q: { de?: string; ate?: string; contas?: string; situacao?: string; q?: string; limit?: number }) {
  const w: string[] = [], a: any[] = [];
  if (q.de) { w.push('created_at >= ?'); a.push(brDay(q.de).toISOString()); }
  if (q.ate) { w.push('created_at <= ?'); a.push(brDay(q.ate, true).toISOString()); }
  const contas = (q.contas ?? '').split(',').map(s => s.trim()).filter(Boolean);
  if (contas.length) { w.push(`account_key IN (${contas.map(() => '?').join(',')})`); a.push(...contas); }
  const allowed = allowedShops(db, actor);
  if (allowed) { w.push(`(${allowed.map(() => '(platform = ? AND shop = ?)').join(' OR ')})`); for (const s of allowed) a.push(s.platform, s.name); }
  for (const word of String(q.q ?? '').toLowerCase().split(/\s+/).filter(Boolean)) { w.push('(lower(order_number) LIKE ? OR lower(shop) LIKE ? OR lower(data) LIKE ?)'); const l = `%${word}%`; a.push(l, l, l); }
  const base = w.length ? w.join(' AND ') : '1=1';
  const counts: Record<string, number> = {};
  for (const [k, s] of Object.entries(OLD_SITUACOES)) counts[k] = (db.prepare(`SELECT COUNT(*) AS n FROM old_orders WHERE ${base} AND ${s.where}`).get(...a) as any).n;
  const sit = OLD_SITUACOES[q.situacao ?? ''] ?? OLD_SITUACOES.todos;
  const limit = Math.min(Math.max(Number(q.limit) || 500, 1), 2000);
  const list = db.prepare(`SELECT data, fetched_at FROM old_orders WHERE ${base} AND ${sit.where} ORDER BY created_at DESC LIMIT ?`).all(...a, limit) as any[];
  const rows = withLabelInfo(db, dataDir, list.map(x => ({ ...JSON.parse(x.data), fetchedAt: x.fetched_at })));
  return { rows, counts, situacoes: Object.entries(OLD_SITUACOES).map(([k, v]) => [k, v.label]), limit };
}

export function oldSearchAccounts(db: DB, actor: Actor, prov: MarketplacesProvider) {
  const allowed = allowedShops(db, actor);
  const plat: Record<string, string> = { mercadolivre: 'mercado', shopee: 'shopee', amazon: 'amazon', tiktok: 'tiktok', shein: 'shein' };
  // TikTok: as lojas têm nome próprio; a conta aparece se o login tiver alguma loja TikTok liberada
  return prov.oldSearchAccounts().filter(a => !allowed || allowed.some(s => s.platform === plat[a.channel] && (a.channel === 'tiktok' || s.name === a.name)));
}

/**
 * A loja já gerou a etiqueta? Só nesse caso dá para "pegar de novo" sem comprometer nada na loja.
 * Devolve o motivo da recusa, ou null se pode baixar.
 */
export function labelBlockReason(o: SourceOrder): string | null {
  const recent = 'Imprima pela aba Pedidos recentes (com conferência).';
  if (o.status === 'cancelado') return 'Pedido cancelado: a etiqueta não vale mais.';
  if (o.fulfillExternal) return 'Pedido de fulfillment (Full/FBA): a etiqueta é da plataforma.';
  const ss = String(o.sourceStatus ?? '');
  if (o.shop.platform === 'amazon') return 'Etiqueta da Amazon não é baixada por este sistema.';
  if (o.shop.platform === 'mercado') {
    const [st, sub] = ss.split('/');
    if (st === 'pending' || st === 'handling') return 'O Mercado Livre ainda não liberou a etiqueta deste envio.';
    if (st === 'ready_to_ship' && sub !== 'printed' && !['dropped_off', 'picked_up', 'authorized_by_carrier', 'in_hub'].includes(sub)) return `A etiqueta deste envio ainda não foi impressa. ${recent}`;
  }
  if (o.shop.platform === 'shopee' && ['UNPAID', 'READY_TO_SHIP', 'RETRY_SHIP', 'INVOICE_PENDING', 'PENDING_INVOICE'].includes(ss)) return `Pedido Shopee ainda não organizado (sem etiqueta). ${recent}`;
  // A Shopee só entrega a etiqueta enquanto o pedido está organizado e não despachado (PROCESSED)
  if (o.shop.platform === 'shopee' && ss !== 'PROCESSED') return `A Shopee não entrega mais a etiqueta deste pedido (${SHOPEE_SIT[ss] ?? ss}).`;
  if (o.shop.platform === 'tiktok' && ['UNPAID', 'ON_HOLD', 'AWAITING_SHIPMENT', 'PARTIALLY_SHIPPING'].includes(ss)) return `Pedido TikTok ainda não organizado (sem etiqueta). ${recent}`;
  if (o.shop.platform === 'tiktok' && !['AWAITING_COLLECTION', 'IN_TRANSIT'].includes(ss)) return `A TikTok não entrega mais a etiqueta deste pedido (${ss}).`;
  // Shein: AGUARDANDO_COLETA = etiqueta já impressa e pacote ainda não coletado
  if (o.shop.platform === 'shein' && ['PENDENTE', 'AGUARDANDO_ENVIO'].includes(ss)) return `Pedido Shein ainda sem etiqueta impressa. ${recent}`;
  if (o.shop.platform === 'shein' && ss !== 'AGUARDANDO_COLETA') return 'A Shein não entrega mais a etiqueta deste pedido (já coletado ou fora da expedição da loja).';
  return null;
}

const SHOPEE_SIT: Record<string, string> = { SHIPPED: 'já despachado', TO_CONFIRM_RECEIVE: 'já entregue', COMPLETED: 'concluído', TO_RETURN: 'em devolução', IN_CANCEL: 'cancelando', CANCELLED: 'cancelado' };

/**
 * Na lista: dá para pegar a etiqueta? A busca do ML não traz a situação do envio, então lá só fica de fora o entregue/cancelado;
 * a conferência definitiva é feita de novo ao clicar (oldOrderLabel). Cópia salva de impressão normal (90 dias, LABEL_RETENTION_DAYS) sempre vale.
 */
function labelHint(o: SourceOrder, hasCopy: boolean): string | null {
  if (hasCopy) return null;
  if (!o.packages[0]?.labelRef || /:pedido-/.test(o.externalId)) return 'Sem envio pelo marketplace.';
  if (o.shop.platform === 'mercado') {
    if (o.status === 'cancelado') return 'Pedido cancelado.';
    if (o.status === 'expedido') return 'Já entregue: o Mercado Livre não entrega mais a etiqueta.';
    if (o.fulfillExternal) return 'Full: a etiqueta é do Mercado Livre.';
    return null;
  }
  return labelBlockReason(o);
}

type Saved = { file: string; page: Omit<Page, 'pdfUrl'>; platform: string; shop: string; at: number };
const saved = new Map<string, Saved>();

/** Baixa (ou reaproveita a cópia salva) a etiqueta oficial de um pedido antigo. Devolve o endereço do documento 10×15. */
export async function oldOrderLabel(db: DB, actor: Actor, prov: MarketplacesProvider, dataDir: string, externalId: string, labelRef: string | null, reason: string) {
  if (!reason || reason.trim().length < 3) throw new AppError('JUSTIFICATIVA', 'Informe o motivo para pegar a etiqueta de novo.', 400);
  if (!externalId || /:pedido-/.test(externalId)) throw new AppError('SEM_ETIQUETA', 'Este pedido não tem envio pelo marketplace: não há etiqueta.', 409);
  // situação atual na loja (também confirma que a conta existe e de que loja é)
  const o = await prov.getOrder(externalId);
  if (!o) throw new AppError('NAO_ENCONTRADO', 'Pedido não encontrado na loja.', 404);
  if (!canSee(db, actor, o)) throw new AppError('LOJA_NAO_LIBERADA', 'Este pedido é de uma loja que não está liberada para o seu login.', 403);
  const ref = labelRef || o.packages[0]?.labelRef || null;
  const key = labelKey(externalId, ref);
  mkdirSync(join(dataDir, 'etiquetas'), { recursive: true });
  const file = oldFile(dataDir, externalId, ref);
  let source = 'loja';
  // 1) cópia oficial já baixada por uma impressão normal (o ML deixa de entregar a etiqueta depois do despacho)
  const copy = (db.prepare(`SELECT j.label_file FROM print_jobs j JOIN packages p ON p.id = j.package_id JOIN orders o ON o.id = p.order_id
                              WHERE o.external_id = ? AND j.label_source = 'oficial' AND j.label_file IS NOT NULL AND (? IS NULL OR p.label_ref = ? OR p.label_ref IS NULL)
                              ORDER BY j.id DESC`).all(externalId, ref, ref) as any[]).find(x => existsSync(x.label_file))?.label_file;
  if (copy) { copyFileSync(copy, file); source = 'copia_salva'; }
  else if (existsSync(file)) source = 'copia_salva'; // já baixada antes por esta aba (guardada 90 dias)
  else {
    const block = labelBlockReason(o);
    if (block) throw new AppError('SEM_ETIQUETA', block, 409);
    if (!prov.labelsEnabled(externalId)) throw new AppError('ETIQUETA_DESLIGADA', 'Etiqueta oficial desligada para esta loja (ligue em Conexões).', 409);
    let lbl;
    try { lbl = await prov.getShippingLabel(externalId, 1, { format: 'pdf', labelRef: ref, noArrange: true }); }
    catch (e: any) { throw new AppError('ETIQUETA_FALHOU', `A loja não entregou a etiqueta: ${String(e?.message ?? e).slice(0, 300)}`, 409); }
    if (!lbl || lbl.format !== 'pdf') throw new AppError('ETIQUETA_FALHOU', 'A loja não devolveu a etiqueta em PDF.', 409);
    writeFileSync(file, lbl.data);
  }
  const pk = o.packages.find(p => p.labelRef === ref) ?? o.packages[0];
  const lines = o.lines.filter(l => !pk || pk.lines.some(pl => pl.externalLineId === l.externalLineId)).map(l => {
    const qty = pk?.lines.find(pl => pl.externalLineId === l.externalLineId)?.qty ?? l.qty;
    const m = db.prepare(`SELECT pr.sku AS psku, COALESCE(pr.short_name, pr.name) AS pname, pr.variant AS pvariant, k.sku AS ksku, COALESCE(k.short_name, k.name) AS kname
                            FROM sku_mappings m LEFT JOIN products pr ON pr.id = m.product_id LEFT JOIN kits k ON k.id = m.kit_id
                           WHERE m.platform = ? AND m.commercial_sku = ? AND m.verified = 1 LIMIT 1`).get(o.shop.platform, l.commercialSku) as any;
    return { commercial_sku: l.commercialSku, name: l.name, variant: l.variant ?? null, qty, ...(m ?? {}) };
  }).filter(l => l.qty > 0);
  const page: Saved['page'] = {
    jobId: 0, seq: 1, total: 1, batchCode: 'ANTIGO', batchAt: new Date().toISOString(), source: 'oficial', hasFile: true, isReprint: true,
    orderNumber: o.orderNumber, platform: o.shop.platform, shop: o.shop.name, volumeNo: pk?.volumeNo ?? 1, volumeTotal: o.packages.length || 1,
    tracking: pk?.trackingCode ?? null, checkStatus: 'pendente', checkedBy: null, responsible: null, items: explodeKits(db, lines),
  };
  saved.set(key, { file, page, platform: o.shop.platform, shop: o.shop.name, at: Date.now() });
  audit(db, { userId: actor.userId, stationId: actor.stationId, action: 'impressao.pedido_antigo', entity: 'order_externo', details: { externalId, order: o.orderNumber, reason: reason.trim(), source } });
  return { key, source, documentUrl: `/api/old-orders/label/${key}/document`, fileUrl: `/api/old-orders/label/${key}/file` };
}

/** Etiqueta salva desta sessão do servidor (com conferência de loja do login). */
export function savedOldLabel(db: DB, actor: Actor, key: string) {
  const s = saved.get(key);
  if (!s || !existsSync(s.file)) throw new AppError('ETIQUETA_EXPIRADA', 'Etiqueta não está mais salva. Clique em Pegar etiqueta de novo.', 410);
  const allowed = allowedShops(db, actor);
  if (allowed && !allowed.some(a => a.platform === s.platform && a.name === s.shop)) throw new AppError('LOJA_NAO_LIBERADA', 'Loja não liberada para o seu login.', 403);
  return { file: s.file, page: { ...s.page, pdfUrl: `/api/old-orders/label/${key}/file` } as Page };
}
