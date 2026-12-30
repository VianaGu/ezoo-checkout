// Testes do cofre de tokens, conversão dos pedidos reais (formato da API, dados anonimizados) e catálogo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TokenBroker } from '../src/channels/broker.ts';
import { activate, deactivate, isOwner } from '../src/channels/owner.ts';
import { ShopeeChannel } from '../src/providers/shopee.ts';
import { MercadoLivreChannel } from '../src/providers/mercadolivre.ts';
import { openDb } from '../src/db.ts';
import { seed } from '../src/seed.ts';
import { runSync, upsertOrder } from '../src/domain/sync.ts';
import { importCsv, parseCsv, unmappedSkus, orderCounts } from '../src/domain/orders-view.ts';
import type { OrderProvider, SourceOrder } from '../src/providers/types.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'ezoo-mk-'));

// Conectores falsos com a mesma estrutura dos reais
function fakeConnectors(root: string) {
  const ml = join(root, 'ml'), sp = join(root, 'sp'), az = join(root, 'az');
  for (const d of [ml, sp, az]) mkdirSync(d, { recursive: true });
  writeFileSync(join(ml, 'config.json'), JSON.stringify({ client_id: '123', client_secret: 's', redirect_uri: 'x' }));
  writeFileSync(join(ml, 'contas.json'), JSON.stringify({ delta: { access_token: 'A1', refresh_token: 'R1', user_id: 111, expira_em: 0 } }));
  writeFileSync(join(ml, 'ml_client.py'), 'import httpx\nfrom pathlib import Path\n\nclass MLErro(Exception):\n    pass\n\n\nclass ML:\n    def conta(self, nome: str, forcar_renovacao: bool = False) -> dict:\n        return {}\n');
  writeFileSync(join(sp, 'config.json'), JSON.stringify({ partner_id: 9, partner_key: 'k', host: 'https://h', redirect_url: 'x' }));
  writeFileSync(join(sp, 'lojas.json'), JSON.stringify({ beta: { shop_id: 222, access_token: 'SA', refresh_token: 'SR', expira_em: 0 } }));
  writeFileSync(join(sp, 'shopee_client.py'), 'import httpx\nfrom pathlib import Path\n\nclass ShopeeErro(Exception):\n    pass\n\n\nclass Shopee:\n    def _loja(self, nome: str, forcar_renovacao: bool = False) -> dict:\n        return {}\n');
  return {
    mercadolivre: { dir: ml, config: 'config.json', tokens: 'contas.json', client: 'ml_client.py' },
    shopee: { dir: sp, config: 'config.json', tokens: 'lojas.json', client: 'shopee_client.py' },
    amazon: { dir: az, config: 'config.json', tokens: 'contas.json', client: 'amz_client.py' },
  } as any;
}

test('cofre: não renova sem ser dono; depois de ativar, renova uma vez só (single-flight) e grava o token novo', async () => {
  const dir = tmp(); const paths = fakeConnectors(dir);
  const b = new TokenBroker(join(dir, 'data'));
  b.importFromConnectors(paths);
  let calls = 0;
  b.httpPost = async () => { calls++; await new Promise(r => setTimeout(r, 30)); return { access_token: 'A2', refresh_token: 'R2', expires_in: 21600 }; };
  await assert.rejects(b.getToken('mercadolivre', 'delta'), /ainda não é o dono/);
  assert.equal(calls, 0);
  activate(b, 'http://127.0.0.1:3999', paths);
  assert.equal(isOwner(b), true);
  const [x, y] = await Promise.all([b.getToken('mercadolivre', 'DELTA'), b.getToken('mercadolivre', 'delta')]);
  assert.equal(calls, 1, 'duas chamadas simultâneas = uma renovação');
  assert.equal(x.access_token, 'A2'); assert.equal(y.refresh_token, 'R2');
  assert.equal(b.account('mercadolivre', 'delta')!.refresh_token, 'R2', 'token novo persistido');
  await b.getToken('mercadolivre', 'delta'); assert.equal(calls, 1, 'token válido não renova de novo');
  // conectores agora pedem token ao servidor local
  assert.match(readFileSync(join(paths.mercadolivre.dir, 'ml_client.py'), 'utf8'), /_token_ezoo\("mercadolivre"/);
  assert.match(readFileSync(join(paths.shopee.dir, 'shopee_client.py'), 'utf8'), /_token_ezoo\("shopee"/);
});

test('cofre: desfazer devolve os tokens ATUAIS aos conectores e remove o patch sem rastro', async () => {
  const dir = tmp(); const paths = fakeConnectors(dir);
  const original = readFileSync(join(paths.mercadolivre.dir, 'ml_client.py'), 'utf8');
  const b = new TokenBroker(join(dir, 'data'));
  activate(b, 'http://127.0.0.1:3999', paths);
  b.httpPost = async () => ({ access_token: 'A9', refresh_token: 'R9', expires_in: 21600 });
  await b.getToken('mercadolivre', 'delta');
  assert.throws(() => activate(b, 'http://127.0.0.1:3999', paths), /já é o dono/);
  deactivate(b, paths);
  assert.equal(isOwner(b), false);
  assert.equal(readFileSync(join(paths.mercadolivre.dir, 'ml_client.py'), 'utf8'), original);
  assert.equal(JSON.parse(readFileSync(join(paths.mercadolivre.dir, 'contas.json'), 'utf8')).delta.refresh_token, 'R9');
});

// Formato real da Shopee (get_order_detail), anonimizado
const SHOPEE_ORDER = { order_sn: 'TESTE001', order_status: 'READY_TO_SHIP', fulfillment_flag: 'fulfilled_by_local_seller', ship_by_date: 9000000081,
  buyer_user_id: 1, buyer_username: 'comprador', recipient_address: { name: '****', full_address: '****' },
  item_list: [{ item_id: 10, model_id: 20, item_name: 'Tapete Higiênico', model_name: '1 Unidade Grande', item_sku: 'SKU-012VA', model_sku: 'SKU-012VA1unid', model_quantity_purchased: 2, image_info: { image_url: 'https://x/img' } }],
  package_list: [{ package_number: 'PKG1', item_list: [{ item_id: 10, model_id: 20, model_quantity: 2 }] }] };

test('Shopee: pedido vira volume pelo package_number, SKU da variação, sem dados do comprador', () => {
  const ch = new ShopeeChannel({} as any);
  const o: SourceOrder = (ch as any).toSource({ name: 'beta', external_id: '222' }, SHOPEE_ORDER);
  assert.equal(o.status, 'pronto'); assert.equal(o.fulfillExternal, false);
  assert.equal(o.lines[0].commercialSku, 'SKU-012VA1unid'); assert.equal(o.lines[0].qty, 2);
  assert.equal(o.packages[0].labelRef, 'PKG1'); assert.equal(o.packages[0].lines[0].qty, 2);
  assert.equal(o.shop.platform, 'shopee');
  const json = JSON.stringify(o);
  assert.ok(!/comprador|recipient|buyer/.test(json), 'nenhum dado do comprador');
  const full = (ch as any).toSource({ name: 'beta', external_id: '222' }, { ...SHOPEE_ORDER, fulfillment_flag: 'fulfilled_by_shopee' });
  assert.equal(full.fulfillExternal, true);
});

test('Mercado Livre: pack com 2 pedidos = 1 envio = 1 volume/etiqueta; Full vira fulfillment externo', () => {
  const ch = new MercadoLivreChannel({} as any);
  const orders = [
    { id: 1, pack_id: 99, status: 'paid', buyer: { nickname: 'X' }, order_items: [{ quantity: 3, item: { id: 'MLB1', title: 'Tapete', seller_sku: 'SKU-012', variation_id: null, variation_attributes: [] } }] },
    { id: 2, pack_id: 99, status: 'paid', order_items: [{ quantity: 1, item: { id: 'MLB2', title: 'Coleira', seller_sku: null, variation_id: 55, variation_attributes: [{ name: 'Cor', value_name: 'Azul' }] } }] },
  ];
  const ship = { id: 'S1', status: 'ready_to_ship', substatus: 'ready_to_print', logistic: 'cross_docking', tracking: 'TRK', deadline: null, at: 0 };
  const o: SourceOrder = (ch as any).toSource({ name: 'beta' }, 'S1', orders, ship);
  assert.equal(o.orderNumber, '99'); assert.equal(o.packages.length, 1); assert.equal(o.packages[0].labelRef, 'S1');
  assert.equal(o.lines.length, 2); assert.equal(o.lines[1].commercialSku, 'MLB2-55'); assert.equal(o.lines[1].variant, 'Cor: Azul');
  assert.equal(o.status, 'pronto'); assert.equal(o.fulfillExternal, false);
  assert.ok(!JSON.stringify(o).includes('nickname'));
  assert.equal((ch as any).toSource({ name: 'beta' }, 'S1', orders, { ...ship, logistic: 'fulfillment' }).fulfillExternal, true);
  assert.equal((ch as any).toSource({ name: 'beta' }, 'S1', [{ ...orders[0], status: 'cancelled' }], ship).status, 'cancelado');
});

test('sincronização: pedido que sai da lista sai da fila; conta com erro não perde os pedidos', async () => {
  const db = openDb(':memory:'); seed(db, { demo: false });
  const mk = (id: string, shop: string): SourceOrder => ({ externalId: id, orderNumber: id, shop: { externalId: shop, name: shop.split(':')[1], platform: 'shopee' }, status: 'pronto', fulfillExternal: false,
    lines: [{ externalLineId: 'L', commercialSku: 'SKU-X', name: 'X', qty: 1 }], packages: [{ volumeNo: 1, lines: [{ externalLineId: 'L', qty: 1 }] }] });
  let list = [mk('A', 'shopee:beta'), mk('B', 'shopee:beta'), mk('C', 'shopee:epsilon')];
  const prov: OrderProvider = { name: 'marketplaces', readEnabled: true, lastErrors: [], listOrders: async () => list, getOrder: async () => null, getShippingLabel: async () => null };
  await runSync(db, prov);
  await new Promise(r => setTimeout(r, 5));
  list = [mk('A', 'shopee:beta')]; prov.lastErrors = ['shopee/epsilon: timeout'];
  const r = await runSync(db, prov);
  assert.equal(r.ok, true);
  const st = (x: string) => (db.prepare('SELECT status FROM orders WHERE external_id = ?').get(x) as any).status;
  assert.equal(st('A'), 'pronto'); assert.equal(st('B'), 'fora_escopo'); assert.equal(st('C'), 'pronto', 'epsilon falhou: não mexe');
  assert.equal(unmappedSkus(db).length, 1, 'SKU-X aparece como sem vínculo');
  assert.equal(orderCounts(db, {}).counts.a_conferir, 2);
});

test('catálogo: importação de planilha (produtos + vínculos) e sugestão de vínculo não libera sozinha', async () => {
  const db = openDb(':memory:'); seed(db, { demo: false });
  const sup = { userId: (db.prepare("SELECT id FROM users WHERE username='supervisor'").get() as any).id, role: 'supervisor' as const, stationId: null };
  const op = { ...sup, role: 'operador' as const };
  const csv = 'SKU;Nome;Variante;EAN\nSKU-012;Tapete Higiênico;Grande;7891234567895|17891234567892\n;sem sku;;\n';
  assert.throws(() => importCsv(db, op, 'produtos', csv), /supervisor/);
  const r = importCsv(db, sup, 'produtos', csv);
  assert.equal(r.ok, 1); assert.equal(r.totalErrors, 1);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM product_barcodes').get() as any).n, 2);
  upsertOrder(db, 'marketplaces', { externalId: 'O1', orderNumber: 'O1', shop: { externalId: 'shopee:beta', name: 'beta', platform: 'shopee' }, status: 'pronto', fulfillExternal: false,
    lines: [{ externalLineId: 'L', commercialSku: 'SKU-012', name: 'Tapete', qty: 1 }], packages: [{ volumeNo: 1, lines: [{ externalLineId: 'L', qty: 1 }] }] });
  const { suggestMappings } = await import('../src/domain/sync.ts');
  assert.equal(suggestMappings(db), 1);
  const m = db.prepare("SELECT verified, suggested FROM sku_mappings WHERE commercial_sku='SKU-012'").get() as any;
  assert.equal(m.verified, 0); assert.equal(m.suggested, 1);
  const v = importCsv(db, sup, 'vinculos', 'plataforma,sku_anuncio,sku_fisico,verificado\nshopee,SKU-012,SKU-012,sim\n');
  assert.equal(v.ok, 1);
  assert.equal((db.prepare("SELECT verified FROM sku_mappings WHERE commercial_sku='SKU-012'").get() as any).verified, 1);
  assert.deepEqual(parseCsv('"a;b";c\n"x ""y""";z'), [{ a_b: 'x "y"', c: 'z' }]);
});

test('desfazer não sobrescreve token de conta que o Checkout nunca renovou ou que deu erro', async () => {
  const dir = tmp(); const paths = fakeConnectors(dir);
  const b = new TokenBroker(join(dir, 'data'));
  activate(b, 'http://127.0.0.1:3999', paths);
  b.httpPost = async () => { throw new Error('invalid_grant'); };
  await assert.rejects(b.getToken('mercadolivre', 'delta'));
  // conector (desatualizado) renovou sozinho e gravou outro token no arquivo
  const f = join(paths.mercadolivre.dir, 'contas.json');
  writeFileSync(f, JSON.stringify({ delta: { access_token: 'VIVO', refresh_token: 'RVIVO', user_id: 111, expira_em: 9 } }));
  const rep = deactivate(b, paths);
  assert.equal(JSON.parse(readFileSync(f, 'utf8')).delta.refresh_token, 'RVIVO', 'token vivo preservado');
  assert.ok(rep.some(l => l.includes('mantido')));
});

test('rastreio novo (etiqueta gerada) não conta como pedido alterado', async () => {
  const { orderHash } = await import('../src/domain/sync.ts');
  const o: SourceOrder = { externalId: 'X', orderNumber: 'X', shop: { externalId: 's', name: 's', platform: 'mercado' }, status: 'pronto', fulfillExternal: false,
    lines: [{ externalLineId: 'L', commercialSku: 'A', name: 'A', qty: 2 }], packages: [{ volumeNo: 1, trackingCode: null, lines: [{ externalLineId: 'L', qty: 2 }] }] };
  const withTracking = { ...o, packages: [{ ...o.packages[0], trackingCode: 'TRK123' }] };
  assert.equal(orderHash(o), orderHash(withTracking));
  assert.notEqual(orderHash(o), orderHash({ ...o, lines: [{ ...o.lines[0], qty: 3 }] }));
});

test('sincronização: chamadas simultâneas viram uma só', async () => {
  const db = openDb(':memory:'); seed(db, { demo: false });
  let calls = 0;
  const prov: OrderProvider = { name: 'marketplaces', readEnabled: true, listOrders: async () => { calls++; await new Promise(r => setTimeout(r, 30)); return []; }, getOrder: async () => null, getShippingLabel: async () => null };
  await Promise.all([runSync(db, prov), runSync(db, prov), runSync(db, prov)]);
  assert.equal(calls, 1);
});

test('Shopee: mesmo item repetido em duas linhas é somado (não quebra a gravação)', () => {
  const db = openDb(':memory:'); seed(db, { demo: false });
  const o: SourceOrder = { externalId: 'D', orderNumber: 'D', shop: { externalId: 'shopee:beta', name: 'beta', platform: 'shopee' }, status: 'pronto', fulfillExternal: false,
    lines: [{ externalLineId: '1-2', commercialSku: 'X', name: 'X', qty: 1 }, { externalLineId: '1-2', commercialSku: 'X', name: 'X', qty: 2 }],
    packages: [{ volumeNo: 1, lines: [{ externalLineId: '1-2', qty: 1 }, { externalLineId: '1-2', qty: 2 }] }] };
  assert.equal(upsertOrder(db, 'marketplaces', o), 'novo');
  assert.equal((db.prepare('SELECT qty FROM package_lines').get() as any).qty, 3);
});

test('Shopee: organizar envio como coleta escolhe endereço de coleta e horário recomendado', async () => {
  const ch = new ShopeeChannel({} as any);
  const calls: any[] = [];
  (ch as any).call = async (_acc: any, method: string, path: string, params: any, body: any) => {
    calls.push({ method, path, params, body });
    if (path === 'logistics/get_shipping_parameter') return { info_needed: { pickup: ['address_id', 'pickup_time_id'], dropoff: [] },
      pickup: { address_list: [
        { address_id: 1, address_flag: ['default_address'], time_slot_list: [{ pickup_time_id: 'a' }] },
        { address_id: 2, address_flag: ['pickup_address'], time_slot_list: [{ pickup_time_id: 'x' }, { pickup_time_id: 'y', flags: ['recommended'] }] }] } };
    return {};
  };
  await ch.arrangePickup({ name: 'beta' } as any, 'SN1', 'PKG1');
  const ship = calls.find(c => c.path === 'logistics/ship_order');
  assert.deepEqual(ship.body, { order_sn: 'SN1', package_number: 'PKG1', pickup: { address_id: 2, pickup_time_id: 'y' } });
  (ch as any).call = async () => ({ info_needed: { dropoff: ['branch_id'] } });
  await assert.rejects(ch.arrangePickup({ name: 'beta' } as any, 'SN2', null), /não oferece coleta/);
});

test('nome simplificado e catálogo do UpSeller (kits ficam sem composição = bloqueiam)', async () => {
  const { simplifyName } = await import('../src/domain/short-name.ts');
  const { importUpSellerCatalog } = await import('../src/channels/upseller-api.ts');
  assert.equal(simplifyName('Kit 4 Areia Sanitária Higiênica Natural Biodegradável Grãos Finos Milho e Mandioca Gatos Kadi 8 kg'), 'Kit 4x Areia Sanitária 8kg');
  assert.ok(simplifyName('Ração Úmida Para Cães Dudogs Mr.chef Premium Completo 1kg').length <= 34);
  const db = openDb(':memory:'); seed(db, { demo: false });
  const fakeApi = { warehouseSkus: async () => [
    { sku: 'bplj022a', title: 'Comedouro ou Bebedouro Pesado Polido de Alumínio Para Cães e Gatos', img: null, isGroup: false, available: 3 },
    { sku: 'KIT-BPIJ022A', title: 'Kit 2un Comedouro Bebedouro', img: null, isGroup: true, available: 0 }] } as any;
  const r = await importUpSellerCatalog(db, fakeApi);
  assert.deepEqual([r.products, r.kits], [1, 1]);
  const p = db.prepare("SELECT short_name FROM products WHERE sku = 'BPLJ022A'").get() as any;
  assert.equal(p.short_name, 'Comedouro Bebedouro Pesado Polido');
  db.prepare("UPDATE products SET short_name = 'Comedouro Alumínio', short_name_manual = 1 WHERE sku = 'BPLJ022A'").run();
  await importUpSellerCatalog(db, fakeApi);
  assert.equal((db.prepare("SELECT short_name FROM products WHERE sku = 'BPLJ022A'").get() as any).short_name, 'Comedouro Alumínio', 'nome editado à mão é mantido');
  assert.equal((db.prepare("SELECT COUNT(*) n FROM kit_versions").get() as any).n, 0, 'kit sem composição');
});

test('etiqueta: Shopee sai lado a lado, Mercado Livre em pé (padrão)', async () => {
  const { renderLabelDocument } = await import('../src/domain/label-template.ts');
  const base = { jobId: 1, seq: 1, total: 2, batchCode: 'EZX', batchAt: new Date().toISOString(), source: 'interna', hasFile: false, isReprint: false, orderNumber: 'A', shop: 's', volumeNo: 1, volumeTotal: 1, tracking: 'T1', checkStatus: 'pendente', checkedBy: null, items: [{ sku: 'X', name: 'Y', variant: null, qty: 1 }] };
  const html = renderLabelDocument([{ ...base, platform: 'shopee' }, { ...base, seq: 2, platform: 'mercado' }] as any, {});
  const shopee = html.indexOf('class="sheet"'), ml = html.indexOf('class="vsheet"');
  assert.ok(shopee > 0 && ml > shopee, 'primeira (Shopee) lado a lado, segunda (ML) em pé');
});

test('vínculos do UpSeller: chaves por SKU/ID, kit, conflito entre lojas não é verificado', async () => {
  const { importUpSellerMappings, keysFor } = await import('../src/domain/upseller-mappings.ts');
  assert.deepEqual(keysFor({ platform: 'shopee', itemId: '10', variantId: '20', isVariation: true, itemSku: 'PAI', variantSku: 'FILHO' }).sort(), ['10-20', 'FILHO'].sort(), 'SKU pai não vira chave em anúncio com variação');
  const db = openDb(':memory:'); seed(db, { demo: false });
  const ts = new Date().toISOString();
  db.prepare("INSERT INTO products(sku, name, created_at) VALUES ('A1','A',?), ('B1','B',?)").run(ts, ts);
  db.prepare("INSERT INTO kits(sku, name, created_at) VALUES ('KIT-A','Kit',?)").run(ts);
  const r = importUpSellerMappings(db, [
    { platform: 'shopee', itemId: '1', variantId: '0', isVariation: false, itemSku: 'AN-A', sku: 'a1' },
    { platform: 'mercado', itemId: 'MLB9', variantId: '', isVariation: false, itemSku: 'AN-K', sku: 'KIT-A' },
    { platform: 'shopee', shopName: 'loja1', itemId: '5', isVariation: false, itemSku: 'DUP', sku: 'A1' },
    { platform: 'shopee', shopName: 'loja2', itemId: '6', isVariation: false, itemSku: 'DUP', sku: 'B1' },
    { platform: 'shopee', itemId: '7', itemSku: 'NAO-EXISTE', sku: 'ZZZ' },
  ]);
  assert.equal(r.missingSku, 1); assert.equal(r.conflicts, 1);
  const m = (k: string, pl = 'shopee') => db.prepare('SELECT * FROM sku_mappings WHERE platform = ? AND commercial_sku = ?').get(pl, k) as any;
  assert.equal(m('AN-A').verified, 1); assert.equal(m('1-0').verified, 1);
  assert.ok(m('AN-K', 'mercado').kit_id); assert.ok(m('MLB9', 'mercado'));
  assert.equal(m('DUP').verified, 0, 'mesmo SKU de anúncio para itens diferentes: não verifica');
});

test('kits e códigos do UpSeller: composição vira versão ativa; código compartilhado é reportado', async () => {
  const { importKitsAndCodes } = await import('../src/domain/upseller-kits-codes.ts');
  const db = openDb(':memory:'); seed(db, { demo: false });
  const ts = new Date().toISOString();
  db.prepare("INSERT INTO products(sku, name, created_at) VALUES ('MOR-001','Papelão',?), ('X1','X',?)").run(ts, ts);
  db.prepare("INSERT INTO kits(sku, name, created_at) VALUES ('KIT5-MOR001','Kit',?), ('KIT-FALTA','Kit2',?)").run(ts, ts);
  const r = importKitsAndCodes(db, 'K > KIT5-Mor001 > Mor-001 > 5\nK > KIT-FALTA > NAO-EXISTE > 1\nC > Mor-001 > 7891234567895|S8NUP13192\nC > X1 > 7891234567895');
  assert.equal(r.kits, 1); assert.equal(r.componentsMissing.length, 1); assert.equal(r.codesShared.length, 1);
  const comp = db.prepare("SELECT c.qty FROM kit_components c JOIN kit_versions v ON v.id = c.kit_version_id JOIN kits k ON k.id = v.kit_id WHERE k.sku = 'KIT5-MOR001' AND v.active = 1").get() as any;
  assert.equal(comp.qty, 5);
  assert.equal(importKitsAndCodes(db, 'K > KIT5-Mor001 > Mor-001 > 5').kitsUnchanged, 1, 'mesma composição não cria versão');
  assert.equal((db.prepare("SELECT kind FROM product_barcodes WHERE code = 'S8NUP13192'").get() as any).kind, 'UPSELLER');
});

test('pedido que "saiu da lista da fonte" e volta igual sai de Fora da fila e vira pronto de novo', () => {
  const db = openDb(':memory:'); seed(db, { demo: false });
  const o: SourceOrder = { externalId: 'V', orderNumber: 'V', shop: { externalId: 'shopee:delta', name: 'delta', platform: 'shopee' }, status: 'pronto', sourceStatus: 'PROCESSED', fulfillExternal: false,
    lines: [{ externalLineId: '1', commercialSku: 'X', name: 'X', qty: 1 }], packages: [{ volumeNo: 1, lines: [{ externalLineId: '1', qty: 1 }] }] };
  assert.equal(upsertOrder(db, 'marketplaces', o), 'novo');
  db.prepare("UPDATE orders SET status = 'fora_escopo', source_status = 'saiu da lista da fonte' WHERE order_number = 'V'").run();
  assert.equal(upsertOrder(db, 'marketplaces', o), 'atualizado');
  assert.deepEqual({ ...(db.prepare("SELECT status, source_status FROM orders WHERE order_number = 'V'").get() as any) }, { status: 'pronto', source_status: 'PROCESSED' });
  assert.equal(upsertOrder(db, 'marketplaces', o), 'igual');
});
