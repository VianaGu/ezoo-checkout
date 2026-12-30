import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { saveMapping } from '../src/domain/admin.ts';
import { suggestMappings } from '../src/domain/sync.ts';

test('vínculo: SKU de kit digitado sem "KIT:" vincula ao kit; SKU com quebra de linha escondida recebe sugestão', () => {
  const db = openDb(':memory:');
  const ts = new Date().toISOString();
  db.prepare("INSERT INTO users(id, username, name, role, pass_hash, created_at) VALUES (1,'adm','Adm','administrador','x',?)").run(ts);
  const adm = { userId: 1, role: 'administrador' as const, stationId: null };
  const kitId = Number(db.prepare("INSERT INTO kits(sku, name, created_at) VALUES ('KIT-BPIJ022AR','Dupla função',?)").run(ts).lastInsertRowid);

  db.prepare("INSERT INTO shops(id, source, platform, external_id, name) VALUES (1,'t','mercado','a','beta'),(2,'t','shopee','b','beta')").run();
  const order = (shop: number, plat: string, n: string) => Number(db.prepare("INSERT INTO orders(source, shop_id, external_id, order_number, platform, status, fulfill_external, deadline_at, content_hash, synced_at, first_seen_at) VALUES ('t',?,?,?,?,'pronto',0,?,'h',?,?)").run(shop, n, n, plat, ts, ts, ts).lastInsertRowid);
  const line = (o: number, sku: string) => db.prepare("INSERT INTO order_lines(order_id, external_line_id, commercial_sku, name, qty) VALUES (?,'l1',?,'Kit',1)").run(o, sku);
  line(order(2, 'shopee', 'S1'), 'KIT-BPIJ022AR\n');

  // tela Vínculos: digita o SKU sem o caractere escondido e o SKU do kit sem "KIT:"
  saveMapping(db, adm, { platform: 'shopee', commercialSku: 'KIT-BPIJ022AR', productSku: 'KIT-BPIJ022AR', verified: true });
  const m = db.prepare("SELECT kit_id, product_id, verified FROM sku_mappings WHERE commercial_sku = 'KIT-BPIJ022AR\n'").get() as any;
  assert.deepEqual({ ...m }, { kit_id: kitId, product_id: null, verified: 1 }, 'vínculo vale para o SKU com quebra de linha do pedido');
  assert.throws(() => saveMapping(db, adm, { platform: 'shopee', commercialSku: 'X', productSku: 'NAO-EXISTE' }), /existente/);

  line(order(1, 'mercado', 'M1'), 'KIT-BPIJ022AR\n');
  suggestMappings(db);
  const s = db.prepare("SELECT kit_id, suggested FROM sku_mappings WHERE platform='mercado' AND commercial_sku = 'KIT-BPIJ022AR\n'").get() as any;
  assert.deepEqual({ ...s }, { kit_id: kitId, suggested: 1 });
});

test('vínculo: TikTok reaproveita o vínculo verificado do mesmo SKU em outro canal (só quando não há conflito)', async () => {
  const { reuseVerifiedMappings } = await import('../src/domain/sync.ts');
  const db = openDb(':memory:');
  const ts = new Date().toISOString();
  const prod = (sku: string) => Number(db.prepare("INSERT INTO products(sku, name, created_at) VALUES (?,?,?)").run(sku, sku, ts).lastInsertRowid);
  const p1 = prod('AREIA-PINUS-10'), p2 = prod('OUTRO');
  db.prepare("INSERT INTO shops(id, source, platform, external_id, name) VALUES (1,'t','tiktok','a','Gama Pet')").run();
  const map = (plat: string, sku: string, pid: number, ver: number) => db.prepare("INSERT INTO sku_mappings(platform, commercial_sku, product_id, verified, created_at) VALUES (?,?,?,?,?)").run(plat, sku, pid, ver, ts);
  map('shopee', 'MAXX-GRMAD-10KG', p1, 1); map('mercado', 'MAXX-GRMAD-10KG', p1, 1);   // concordam
  map('shopee', 'CONFLITO', p1, 1); map('mercado', 'CONFLITO', p2, 1);                 // discordam
  map('shopee', 'SO-SUGERIDO', p1, 0);                                                  // não verificado
  map('tiktok', 'JA-SUGERIDO', p2, 0); map('shopee', 'JA-SUGERIDO', p1, 1);             // sugestão TikTok é corrigida
  const o = Number(db.prepare("INSERT INTO orders(source, shop_id, external_id, order_number, platform, status, fulfill_external, deadline_at, content_hash, synced_at, first_seen_at) VALUES ('t',1,'x','1','tiktok','pronto',0,?,'h',?,?)").run(ts, ts, ts).lastInsertRowid);
  ['MAXX-GRMAD-10KG', 'CONFLITO', 'SO-SUGERIDO', 'JA-SUGERIDO'].forEach((s, i) => db.prepare("INSERT INTO order_lines(order_id, external_line_id, commercial_sku, name, qty) VALUES (?,?,?,'x',1)").run(o, 'l' + i, s));
  assert.equal(reuseVerifiedMappings(db), 2);
  const get = (s: string) => db.prepare("SELECT product_id, verified FROM sku_mappings WHERE platform='tiktok' AND commercial_sku=?").get(s) as any;
  assert.deepEqual({ ...get('MAXX-GRMAD-10KG') }, { product_id: p1, verified: 1 });
  assert.deepEqual({ ...get('JA-SUGERIDO') }, { product_id: p1, verified: 1 });
  assert.equal(get('CONFLITO'), undefined);
  assert.equal(get('SO-SUGERIDO'), undefined);
  assert.equal(reuseVerifiedMappings(db), 0, 'roda de novo sem mudar nada');
});

test('pedidos: aba "Próximos dias" mostra prontos com prazo depois de hoje (fora de "Enviar hoje")', async () => {
  const { orderCounts } = await import('../src/domain/orders-view.ts');
  const db = openDb(':memory:');
  const ts = new Date().toISOString(), futuro = new Date(Date.now() + 3 * 864e5).toISOString();
  db.prepare("INSERT INTO shops(id, source, platform, external_id, name) VALUES (1,'t','tiktok','a','Gama Pet')").run();
  const o = Number(db.prepare("INSERT INTO orders(source, shop_id, external_id, order_number, platform, status, fulfill_external, deadline_at, content_hash, synced_at, first_seen_at) VALUES ('t',1,'x','1','tiktok','pronto',0,?,'h',?,?)").run(futuro, ts, ts).lastInsertRowid);
  db.prepare("INSERT INTO packages(order_id, volume_no, volume_total) VALUES (?,1,1)").run(o);
  const c = orderCounts(db, { channel: 'tiktok' });
  assert.equal(c.counts.proximos, 1);
  assert.equal(c.counts.enviar_hoje, 0);
});
