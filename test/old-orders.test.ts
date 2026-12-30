// Aba Pedidos antigos: busca na loja só leitura e etiqueta "de novo" sem organizar envio.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MercadoLivreChannel, mlDate } from '../src/providers/mercadolivre.ts';
import { ShopeeChannel } from '../src/providers/shopee.ts';
import { labelBlockReason, brDay } from '../src/domain/old-orders.ts';
import type { SourceOrder } from '../src/providers/types.ts';

const acc: any = { name: 'beta', external_id: '123', channel: 'mercadolivre' };

test('ML: data da busca no formato do ML (horário de Brasília)', () => {
  assert.equal(mlDate('2026-12-01T03:00:00.000Z'), '2026-12-01T00:00:00.000-03:00');
  assert.equal(brDay('2026-12-01').toISOString(), '2026-12-01T03:00:00.000Z');
  assert.equal(brDay('2026-12-01', true).toISOString(), '2026-12-02T02:59:59.999Z');
});

test('ML: busca antiga agrupa por envio, não consulta envio por pedido e mostra a situação', async () => {
  const ml = new MercadoLivreChannel({} as any);
  const calls: any[] = [];
  (ml as any).get = async (_a: any, path: string, params: any) => {
    calls.push([path, params]);
    return { paging: { total: 3 }, results: [
      { id: 1, pack_id: 900, status: 'paid', tags: ['paid', 'delivered'], date_created: '2026-10-01T10:00:00.000-03:00', shipping: { id: 55 }, order_items: [{ quantity: 1, item: { id: 'MLB1', title: 'Areia', seller_sku: 'A1' } }] },
      { id: 2, pack_id: 900, status: 'paid', tags: ['paid', 'delivered'], date_created: '2026-10-01T10:00:00.000-03:00', shipping: { id: 55 }, order_items: [{ quantity: 2, item: { id: 'MLB2', title: 'Pá', seller_sku: 'P1' } }] },
      { id: 3, status: 'cancelled', tags: [], date_created: '2026-10-02T10:00:00.000-03:00', shipping: { id: 56 }, order_items: [] },
    ] };
  };
  const r = await ml.searchOrders(acc, '2026-10-01T03:00:00.000Z', '2026-10-31T03:00:00.000Z', 500);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/orders/search');
  assert.equal(calls[0][1]['order.date_created.from'], '2026-10-01T00:00:00.000-03:00');
  assert.equal(calls[0][1]['shipping.status'], undefined, 'qualquer situação');
  assert.equal(r.orders.length, 2);
  const a = r.orders.find(o => o.externalId === 'ml:beta:55')!;
  assert.equal(a.orderNumber, '900'); assert.equal(a.lines.length, 2); assert.equal(a.statusText, 'Entregue'); assert.equal(a.packages[0].labelRef, '55');
  assert.equal(r.orders.find(o => o.externalId === 'ml:beta:56')!.status, 'cancelado');
});

test('ML: limite por conta avisa que cortou', async () => {
  const ml = new MercadoLivreChannel({} as any);
  let n = 0;
  (ml as any).get = async () => ({ paging: { total: 1000 }, results: Array.from({ length: 50 }, () => ({ id: ++n, status: 'paid', tags: [], shipping: { id: n }, order_items: [] })) });
  const r = await ml.searchOrders(acc, '2026-10-01T03:00:00.000Z', '2026-10-31T03:00:00.000Z', 100);
  assert.equal(r.capped, true); assert.equal(r.orders.length, 100);
});

test('Shopee: "pegar etiqueta de novo" nunca organiza envio', async () => {
  const sp = new ShopeeChannel({} as any);
  let arranged = false;
  (sp as any).details = async () => [{ order_sn: 'X1', order_status: 'READY_TO_SHIP' }];
  (sp as any).arrangePickup = async () => { arranged = true; };
  await assert.rejects(sp.getShippingLabel(acc, 'X1', null, { noArrange: true }), /não organizado/);
  assert.equal(arranged, false);
});

test('etiqueta antiga: só sai se a loja já gerou', () => {
  const o = (platform: string, sourceStatus: string, extra: Partial<SourceOrder> = {}): SourceOrder => ({ externalId: 'x', orderNumber: '1', shop: { externalId: 's', name: 'beta', platform }, status: 'pronto', sourceStatus, fulfillExternal: false, lines: [], packages: [], ...extra });
  assert.match(labelBlockReason(o('mercado', 'ready_to_ship/ready_to_print/cross_docking'))!, /ainda não foi impressa/);
  assert.equal(labelBlockReason(o('mercado', 'ready_to_ship/printed/cross_docking')), null);
  assert.equal(labelBlockReason(o('mercado', 'shipped//cross_docking')), null);
  assert.match(labelBlockReason(o('shopee', 'READY_TO_SHIP'))!, /não organizado/);
  assert.equal(labelBlockReason(o('shopee', 'PROCESSED')), null);
  assert.match(labelBlockReason(o('tiktok', 'AWAITING_SHIPMENT'))!, /não organizado/);
  assert.equal(labelBlockReason(o('tiktok', 'AWAITING_COLLECTION')), null);
  assert.match(labelBlockReason(o('amazon', 'Shipped'))!, /Amazon/);
  assert.match(labelBlockReason(o('shopee', 'PROCESSED', { status: 'cancelado' }))!, /cancelado/);
  assert.match(labelBlockReason(o('mercado', 'shipped//fulfillment', { fulfillExternal: true }))!, /fulfillment/);
});

test('Shopee: pedido não dividido — ship_order repete sem package_number quando a Shopee recusa', async () => {
  const sp = new ShopeeChannel({} as any);
  const bodies: any[] = [];
  (sp as any).call = async (_a: any, _m: string, path: string, _p: any, body: any) => {
    if (path === 'logistics/get_shipping_parameter') return { info_needed: { pickup: ['address_id'] }, pickup: { address_list: [{ address_id: 7, address_flag: ['pickup_address'] }] } };
    if (path === 'logistics/ship_order') {
      bodies.push(body);
      if (body.package_number) throw new Error("Shopee logistics/ship_order: logistics.ship_order_not_need_pacakge_number Please don't request with package_number for this unsplit order.");
      return {};
    }
    throw new Error('inesperado ' + path);
  };
  await sp.arrangePickup(acc, 'SN1', 'PK1');
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].package_number, undefined);
  assert.equal(bodies[1].order_sn, 'SN1');
  assert.deepEqual(bodies[1].pickup, { address_id: 7 });
});

test('etiqueta antiga: Shopee em devolução/despachado e TikTok entregue não oferecem etiqueta', () => {
  const o = (platform: string, sourceStatus: string): SourceOrder => ({ externalId: 'x', orderNumber: '1', shop: { externalId: 's', name: 'beta', platform }, status: 'expedido', sourceStatus, fulfillExternal: false, lines: [], packages: [] });
  assert.match(labelBlockReason(o('shopee', 'TO_RETURN'))!, /em devolução/);
  assert.match(labelBlockReason(o('shopee', 'SHIPPED'))!, /já despachado/);
  assert.match(labelBlockReason(o('tiktok', 'DELIVERED'))!, /não entrega mais/);
  assert.equal(labelBlockReason(o('tiktok', 'IN_TRANSIT')), null);
});

test('pedidos antigos puxados ficam salvos separados de orders, com filtro por situação e loja', async () => {
  const { openDb } = await import('../src/db.ts');
  const { saveOldOrders, listSavedOldOrders } = await import('../src/domain/old-orders.ts');
  const { listOrdersTab } = await import('../src/domain/orders-view.ts');
  const db = openDb(':memory:');
  const mk = (id: string, platform: string, shop: string, status: any, ss: string, created: string): SourceOrder => ({
    externalId: id, orderNumber: id.split(':').pop()!, shop: { externalId: '', name: shop, platform }, status, sourceStatus: ss, statusText: ss, createdAt: created,
    fulfillExternal: false, lines: [{ externalLineId: 'l', commercialSku: 'SKU-X', name: 'Areia', qty: 2 }], packages: [{ volumeNo: 1, labelRef: 'PK', lines: [{ externalLineId: 'l', qty: 2 }] }] });
  saveOldOrders(db, [mk('sp:beta:A1', 'shopee', 'beta', 'fora_escopo', 'TO_RETURN', '2026-10-01T10:00:00.000Z'), mk('sp:beta:A2', 'shopee', 'beta', 'expedido', 'COMPLETED', '2026-10-02T10:00:00.000Z'), mk('ml:delta:9', 'mercado', 'delta', 'pronto', 'paid', '2026-10-03T10:00:00.000Z')]);
  saveOldOrders(db, [mk('sp:beta:A2', 'shopee', 'beta', 'expedido', 'COMPLETED', '2026-10-02T10:00:00.000Z')]); // puxar de novo não duplica
  const adm = { userId: 1, role: 'administrador' as const, stationId: null };
  const all = listSavedOldOrders(db, adm, '', {});
  assert.deepEqual(all.rows.map((r: any) => r.orderNumber), ['9', 'A2', 'A1'], 'mais novo primeiro');
  assert.equal(all.counts.todos, 3); assert.equal(all.counts.outros, 1); assert.equal(all.counts.enviado, 1);
  assert.equal(listSavedOldOrders(db, adm, '', { contas: 'shopee:beta' }).rows.length, 2);
  assert.equal(listSavedOldOrders(db, adm, '', { q: 'sku-x' }).rows.length, 3);
  const a1 = all.rows.find((r: any) => r.orderNumber === 'A1');
  assert.equal(a1.canLabel, false); assert.match(a1.labelHint, /em devolução/);
  assert.equal(listOrdersTab(db, { actor: adm, tab: 'todos' } as any).length, 0, 'não entra nas outras abas');
  db.prepare("INSERT INTO users(id, username, name, role, pass_hash, created_at) VALUES (5,'op','Op','operador','x','t')").run();
  db.prepare("INSERT INTO user_shops(user_id, platform, name) VALUES (5,'mercado','delta')").run();
  assert.deepEqual(listSavedOldOrders(db, { userId: 5, role: 'operador', stationId: null } as any, '', {}).rows.map((r: any) => r.orderNumber), ['9'], 'só lojas do login');
});

test('Shopee: pedido já organizado e não dividido — rastreio e etiqueta seguem sem package_number', async () => {
  const sp = new ShopeeChannel({} as any);
  const seen: any[] = [];
  (sp as any).details = async () => [{ order_sn: 'SN1', order_status: 'PROCESSED' }];
  (sp as any).call = async (_a: any, _m: string, path: string, params: any, body: any) => {
    seen.push([path, params, body]);
    if (path === 'logistics/get_tracking_number') { if (params.package_number) throw new Error('Shopee logistics/get_tracking_number: logistics.not_need_package_number'); return { tracking_number: 'BR123' }; }
    if (path === 'logistics/get_shipping_document_parameter') return { result_list: [{ selectable_shipping_document_type: ['NORMAL_AIR_WAYBILL'] }] };
    if (path === 'logistics/create_shipping_document') { created = true; return { result_list: [{}] }; }
    if (path === 'logistics/get_shipping_document_result') return { result_list: [{ status: created ? 'READY' : 'PROCESSING' }] };
    throw new Error('inesperado ' + path);
  };
  let created = false;
  await assert.rejects(sp.getShippingLabel(acc, 'SN1', 'PK1')); // para no download (sem app de verdade)
  const doc = seen.filter(x => String(x[0]).startsWith('logistics/') && x[0] !== 'logistics/get_tracking_number').slice(2); // as 2 primeiras são a procura da etiqueta pronta
  assert.ok(doc.length >= 3);
  for (const [, , body] of doc) assert.equal(body.order_list[0].package_number, undefined);
  assert.equal(seen.find(x => x[0] === 'logistics/create_shipping_document')[2].order_list[0].tracking_number, 'BR123');
});

test('rede: "fetch failed" vira erro com o motivo real e o download tenta de novo', async () => {
  const { httpBinary, NetworkError } = await import('../src/channels/http.ts');
  const orig = globalThis.fetch; let n = 0;
  (globalThis as any).fetch = async () => { n++; if (n < 3) { const e: any = new TypeError('fetch failed'); e.cause = { code: 'ECONNRESET', message: 'socket hang up' }; throw e; } return new Response(Buffer.from('%PDF-1.4'), { headers: { 'content-type': 'application/pdf' } }); };
  try {
    const r = await httpBinary('https://partner.shopeemobile.com/x', { retries: 2 });
    assert.equal(n, 3); assert.equal(r.data.subarray(0, 4).toString(), '%PDF');
    n = -10;
    await assert.rejects(httpBinary('https://partner.shopeemobile.com/x', { retries: 1 }), (e: any) => e instanceof NetworkError && /ECONNRESET/.test(e.message) && /partner\.shopeemobile\.com/.test(e.message));
  } finally { globalThis.fetch = orig; }
});

test('Shopee: pedido já PROCESSED com etiqueta pronta — só baixa, sem esperar rastreio nem gerar de novo', async () => {
  const sp = new ShopeeChannel({} as any);
  const seen: string[] = [];
  (sp as any).details = async () => [{ order_sn: 'SN2', order_status: 'PROCESSED' }];
  (sp as any).call = async (_a: any, _m: string, path: string, _p: any, body: any) => {
    seen.push(path);
    if (path === 'logistics/get_shipping_document_result') { if (body.order_list[0].package_number) throw new Error('not_need_package_number'); return { result_list: [{ status: 'READY' }] }; }
    if (path === 'logistics/get_tracking_number') throw new Error('ainda sem rastreio');
    throw new Error('não devia chamar ' + path);
  };
  let dl: any;
  (sp as any).downloadLabel = async (_a: any, ref: any, type: string) => { dl = { ref, type }; return Buffer.from('%PDF-1.4'); };
  const r = await sp.getShippingLabel(acc, 'SN2', 'PK2');
  assert.equal(r.data.subarray(0, 4).toString(), '%PDF');
  assert.equal(r.trackingCode, null, 'sem rastreio não trava a impressão');
  assert.deepEqual(dl, { ref: { order_sn: 'SN2' }, type: 'NORMAL_AIR_WAYBILL' });
  assert.ok(!seen.includes('logistics/create_shipping_document') && !seen.includes('logistics/ship_order'));
  assert.equal(seen.filter(x => x === 'logistics/get_tracking_number').length, 1);
});
