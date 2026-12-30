// Importa os vínculos "anúncio -> SKU do armazém" que a equipe já fez no UpSeller (tela Gerenciar Mapeamento).
// Os dados chegam do navegador do usuário (sessão dele no UpSeller), direto para o servidor local, só leitura do lado do UpSeller.
import type { DB } from '../db.ts';
import { tx, now, audit } from '../db.ts';

export type UpMapRow = {
  platform: string; shopName?: string; itemId?: string; variantId?: string; isVariation?: boolean;
  itemSku?: string; variantSku?: string; sku?: string; isGroup?: number; title?: string;
};

const PLAT: Record<string, string> = { mercado: 'mercado', mercadolivre: 'mercado', shopee: 'shopee', amazon: 'amazon', tiktok: 'tiktok', shein: 'shein' };

/**
 * Chaves pelas quais o pedido pode citar o anúncio (o sistema usa a primeira que existir no pedido):
 * - SKU da variação; SKU do anúncio só quando NÃO tem variação (senão é o SKU "pai", comum a todas as variações)
 * - IDs: Shopee "itemId-modelId" / Mercado Livre "itemId-variationId" ou "itemId" (anúncio sem SKU)
 */
export function keysFor(r: UpMapRow): string[] {
  const k = new Set<string>();
  const vs = (r.variantSku ?? '').trim(), is = (r.itemSku ?? '').trim();
  if (vs) k.add(vs);
  if (is && (!r.isVariation || !r.variantId)) k.add(is);
  if (r.itemId) {
    const vid = r.variantId && r.variantId !== '0' ? r.variantId : null;
    k.add(`${r.itemId}-${vid ?? 0}`);
    if (vid) k.add(`${r.itemId}-${vid}`); else k.add(String(r.itemId));
  }
  return [...k];
}

export function importUpSellerMappings(db: DB, rows: UpMapRow[], userId?: number) {
  const stats = { received: rows.length, mapped: 0, verified: 0, conflicts: 0, missingSku: 0, ignoredPlatform: 0, keys: 0 };
  // 1) resolve destino (produto ou kit) e junta chaves -> destinos possíveis
  const targets = new Map<string, Set<string>>(); // "plat|key" -> {"p:ID" | "k:ID"}
  for (const r of rows) {
    const plat = PLAT[String(r.platform ?? '').toLowerCase()];
    if (!plat) { stats.ignoredPlatform++; continue; }
    const sku = String(r.sku ?? '').trim().toUpperCase();
    if (!sku) continue;
    stats.mapped++;
    const p = db.prepare('SELECT id FROM products WHERE sku = ?').get(sku) as any;
    const k = p ? null : db.prepare('SELECT id FROM kits WHERE sku = ?').get(sku) as any;
    if (!p && !k) { stats.missingSku++; continue; }
    const t = p ? `p:${p.id}` : `k:${k.id}`;
    for (const key of keysFor(r)) { const id = `${plat}|${key}`; if (!targets.has(id)) targets.set(id, new Set()); targets.get(id)!.add(t); }
  }
  // 2) grava; chave com destinos diferentes (ex.: mesmo SKU de anúncio em lojas diferentes apontando para itens diferentes) NÃO é verificada
  const conflicts: string[] = [];
  tx(db, () => {
    for (const [id, set] of targets) {
      const [plat, key] = [id.slice(0, id.indexOf('|')), id.slice(id.indexOf('|') + 1)];
      const t = [...set][0];
      const ok = set.size === 1;
      if (!ok) { stats.conflicts++; if (conflicts.length < 30) conflicts.push(`${plat} ${key}`); }
      const productId = t.startsWith('p:') ? Number(t.slice(2)) : null;
      const kitId = t.startsWith('k:') ? Number(t.slice(2)) : null;
      db.prepare(`INSERT INTO sku_mappings(platform, commercial_sku, product_id, kit_id, verified, suggested, created_at) VALUES (?,?,?,?,?,0,?)
                  ON CONFLICT(platform, commercial_sku) DO UPDATE SET product_id = excluded.product_id, kit_id = excluded.kit_id, verified = excluded.verified, suggested = 0`)
        .run(plat, key, productId, kitId, ok ? 1 : 0, now());
      stats.keys++; if (ok) stats.verified++;
    }
    audit(db, { userId, action: 'vinculo.importado_upseller', details: { ...stats, conflicts } });
  });
  return { ...stats, conflictExamples: conflicts };
}
