// Diagnóstico (só leitura): conta TikTok no cofre, pedidos TikTok no banco e últimas sincronizações.
// Rode FORA do Claude (PowerShell normal): node tools/diagnostico-tiktok-db.ts
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
const dir = join(process.env.LOCALAPPDATA!, 'ezoo-checkout', 'data');
const cred = new DatabaseSync(join(dir, 'credenciais.db'), { readOnly: true });
const cols = (cred.prepare('PRAGMA table_info(channel_accounts)').all() as any[]).map(c => c.name);
for (const a of cred.prepare("SELECT * FROM channel_accounts WHERE channel = 'tiktok'").all() as any[])
  console.log('conta:', a.name, '| sync', a.sync_enabled, '| etiqueta', a.labels_enabled, '| refresh?', !!a.refresh_token, '| expira', new Date(a.expires_at * 1000).toLocaleString('pt-BR'),
    '| desconectada', cols.includes('disconnected_at') ? a.disconnected_at : '(coluna ainda não existe)', '| erro', a.last_error);
const app = cred.prepare("SELECT config FROM channel_apps WHERE channel = 'tiktok'").get() as any;
const cfg = app ? JSON.parse(app.config) : null;
console.log('app tiktok: secret?', !!cfg?.app_secret, '| lojas', JSON.stringify(Object.fromEntries(Object.entries(cfg?.shops ?? {}).map(([k, v]: any) => [k, v.map((s: any) => s.name)]))));
const db = new DatabaseSync(join(dir, 'ezoo-marketplaces.db'), { readOnly: true });
console.log('pedidos tiktok no banco:', JSON.stringify(db.prepare("SELECT order_number, status, source_status, synced_at FROM orders WHERE platform = 'tiktok' ORDER BY id DESC LIMIT 5").all()));
for (const r of db.prepare('SELECT started_at, status, imported, updated, error FROM sync_runs ORDER BY id DESC LIMIT 3').all() as any[])
  console.log('sync', r.started_at, r.status, `novos ${r.imported} atual ${r.updated}`, r.error ? String(r.error).slice(0, 400) : '');
// Em quais abas da tela Pedidos o pedido TikTok aparece (mesmas regras de orders-view.ts)
const { TABS } = await import('../src/domain/orders-view.ts');
for (const [k, t] of Object.entries(TABS)) {
  let n = 0; try { n = (db.prepare(`SELECT COUNT(*) n FROM packages p JOIN orders o ON o.id = p.order_id JOIN shops s ON s.id = o.shop_id WHERE o.platform = 'tiktok' AND (${t.where})`).get() as any).n; } catch (e: any) { console.log(`aba ${t.label}: (consulta falhou: ${e.message})`); }
  if (n) console.log(`aba ${t.label}: ${n}`);
}
console.log('prazo:', JSON.stringify(db.prepare("SELECT order_number, deadline_at FROM orders WHERE platform = 'tiktok'").all()));
// SKUs TikTok sem vínculo: existe vínculo verificado do mesmo SKU em outro canal? (é o que o Checkout reaproveita)
for (const r of db.prepare(`SELECT DISTINCT ol.commercial_sku sku FROM order_lines ol JOIN orders o ON o.id = ol.order_id WHERE o.platform = 'tiktok'`).all() as any[]) {
  const m = db.prepare(`SELECT m.platform, m.verified, COALESCE(p.sku, 'KIT:' || k.sku) alvo FROM sku_mappings m LEFT JOIN products p ON p.id = m.product_id LEFT JOIN kits k ON k.id = m.kit_id WHERE m.commercial_sku = ?`).all(r.sku) as any[];
  console.log('SKU', r.sku, '→', m.length ? m.map((x: any) => `${x.platform}:${x.alvo}${x.verified ? ' (verificado)' : ' (sugerido)'}`).join(' | ') : 'nenhum vínculo em canal nenhum');
}
