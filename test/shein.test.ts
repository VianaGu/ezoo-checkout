// Shein: assinatura e chave conferidas com os exemplos oficiais, conexão, pedidos (consultas de 48 h) e etiqueta. Tudo com a Shein simulada.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TokenBroker } from '../src/channels/broker.ts';
import { sheinSign, sheinDecrypt, sheinAuthLink, sheinAppFromForm, sheinTempToken } from '../src/channels/shein-api.ts';
import { parseBigIntText } from '../src/channels/http.ts';
import { SheinChannel, sheinTime } from '../src/providers/shein.ts';
import { MarketplacesProvider } from '../src/providers/marketplaces.ts';
import { labelBlockReason } from '../src/domain/old-orders.ts';

const SECRET = 'SEGREDOAPP0123456789ABCDEF';
const APP = { appid: 'APPID12345', app_secret: SECRET };
const cifra = (s: string) => { const c = createCipheriv('aes-128-cbc', Buffer.from(SECRET).subarray(0, 16), Buffer.from('space-station-de')); return Buffer.concat([c.update(s), c.final()]).toString('base64'); };
const novoBroker = () => new TokenBroker(mkdtempSync(join(tmpdir(), 'shein-')));
function canal(resp: (path: string, body: any) => any) {
  const b = novoBroker(); b.saveSheinAccount('alfa', APP, { openKeyId: 'OK1', secretKey: 'SK1', supplierId: '77' });
  const sh = new SheinChannel(b); const calls: { path: string; body: any; h: any }[] = [];
  sh.send = async (u, i) => { const path = new URL(u).pathname, body = JSON.parse(String(i.body)); calls.push({ path, body, h: i.headers }); return { code: '0', info: resp(path, body) }; };
  return { b, sh, calls, acc: b.account('shein', 'alfa')! };
}
const item = (goodsId: string, x: any = {}) => ({ goodsId, skuCode: 'I1', sellerSku: 'AREIA-4KG', goodsTitle: 'Areia', skuAttribute: [{ language: 'US', attrName: 'White' }, { language: 'PT', attrName: 'Branco' }], ...x });
const pedido = (x: any = {}) => ({ orderNo: 'GSU1', orderStatus: 2, stockMode: 3, orderType: 1, printOrderStatus: 1, orderPlaceType: 1, optionalLogisticsList: [1],
  requestPrintTime: '2026-12-20T11:00:42.000+0800', requestHandoverTime: '2026-12-24T11:00:42.000+0800',
  orderGoodsInfoList: [item('7230236437987695254'), item('7230236437987695255')],
  packageWaybillList: [{ packageNo: 'GU1', waybillNo: 'BR1', productInventoryList: [{ productId: '7230236437987695254' }, { productId: '7230236437987695255' }] }], ...x });

test('shein: assinatura e abertura da chave iguais aos exemplos oficiais', () => {
  assert.equal(sheinSign('B96C15416C9240DF96BAA0BC9B367C6D', '6BEC9C4B668B4B14B17EEF106BB98AE5', '/open-api/order/purchase-order-info', '1740709414000', 'test1'),
    'test1ZDZjYTJjNzg5ZjUzMDdkZTU2N2Y3NzcxN2ZjZjA5OGIxMTRhZWI0MTU1MzQxNjZlNjFkMGQxOTJiYTk1YWNjYQ==');
  assert.equal(sheinDecrypt('Um6W8uVjabRyt5zJI3hw/38ke8dvUq1o6Vkk1f/Gzjt+sWGeUpYBIFTk7/xVHhJy', '698E4F20DFBA4B85B2291C2BCB7381C5'), 'E547DCB619824189AD3A532546AE37F9');
});

test('shein: ids de item maiores que 2^53 não se misturam', () => {
  const r = parseBigIntText('{"a":[7230236437987695254,7230236437987695255,7230236437987695256],"b":21871704,"c":1.5,"d":"7"}');
  assert.deepEqual(r, { a: ['7230236437987695254', '7230236437987695255', '7230236437987695256'], b: 21871704, c: 1.5, d: '7' });
});

test('shein: link, chaves digitadas, código colado e horários', () => {
  const l = sheinAuthLink(APP, 'http://localhost:3000/api/connections/shein/callback', 'ST');
  assert.match(l, /^https:\/\/openapi-sem\.sheincorp\.com\/#\/empower\?appid=APPID12345&redirectUrl=/);
  assert.equal(Buffer.from(decodeURIComponent(l.match(/redirectUrl=([^&]+)/)![1]), 'base64').toString(), 'http://localhost:3000/api/connections/shein/callback');
  assert.throws(() => sheinAppFromForm({ appid: 'x', app_secret: SECRET }), /App ID/);
  assert.throws(() => sheinAppFromForm({ appid: 'APPID12345', app_secret: 'curto' }), /secret/);
  assert.deepEqual(sheinTempToken('https://x.com/cb?appid=A&tempToken=4a1b2c3d-1111-2222-3333&state=S1'), { tempToken: '4a1b2c3d-1111-2222-3333', state: 'S1' });
  assert.throws(() => sheinTempToken('https://x.com/cb?state=S1'), /código de autorização/);
  assert.equal(sheinTime('2026-12-18T10:59:58.000+0800'), '2026-12-18T02:59:58.000Z');
  assert.equal(sheinTime('2026-12-18 10:59:58'), '2026-12-18T02:59:58.000Z'); assert.equal(sheinTime(''), null);
});

test('shein: conta, chave permanente e nada de segredo na tela', async () => {
  const b = novoBroker();
  b.saveSheinAccount('alfa', APP, { openKeyId: 'OK1', secretKey: 'CHAVELOJA', supplierId: '77' });
  assert.equal((await b.getToken('shein', 'alfa')).access_token, 'CHAVELOJA');
  const pub = b.publicAccounts();
  assert.ok(!/CHAVELOJA|SEGREDOAPP|OK1/.test(JSON.stringify(pub)));
  assert.equal(pub[0].appKey, 'APPID12345'); assert.equal(pub[0].labelsEnabled, false); assert.equal(pub[0].tokenValidUntil, null);
  // mesma loja e mesmo app com outro nome: a chave antiga morreu, então quem recebe a nova é a conta que já existe
  const r = b.saveSheinAccount('outra', APP, { openKeyId: 'OK1', secretKey: 'NOVA', supplierId: '77' });
  assert.equal(r.renovada, 'alfa'); assert.equal(b.account('shein', 'alfa')!.access_token, 'NOVA'); assert.equal(b.account('shein', 'outra'), null);
  // mesma loja em outro app: entra pausada
  const d = b.saveSheinAccount('alfa2', { ...APP, appid: 'APPID99999' }, { openKeyId: 'OK2', secretKey: 'S2', supplierId: '77' });
  assert.equal(d.duplicada, 'alfa'); assert.equal(d.acc.sync_enabled, 0);
  assert.throws(() => b.saveSheinAccount('alfa', APP, { openKeyId: 'OK9', secretKey: 'S', supplierId: '88' }), /outra loja/);
});

test('shein: pedido vira linhas por SKU, volumes, prazo e situação', () => {
  const { sh, acc } = canal(() => ({}));
  const o = sh.toSource(acc, pedido());
  assert.equal(o.externalId, 'sh:alfa:GSU1'); assert.deepEqual(o.shop, { externalId: 'shein:alfa', name: 'alfa', platform: 'shein' });
  assert.deepEqual(o.lines.map(l => [l.commercialSku, l.qty, l.variant]), [['AREIA-4KG', 2, 'Branco']]);
  assert.deepEqual(o.packages, [{ volumeNo: 1, trackingCode: 'BR1', labelRef: 'GU1', lines: [{ externalLineId: 'I1', qty: 2 }] }]);
  assert.equal(o.status, 'pronto'); assert.equal(o.fulfillExternal, false); assert.equal(o.deadlineAt, '2026-12-20T03:00:42.000Z');
  assert.equal(sh.toSource(acc, pedido({ orderStatus: 7 })).deadlineAt, '2026-12-24T03:00:42.000Z');
  for (const [s, e] of [[1, 'pronto'], [3, 'fora_escopo'], [4, 'expedido'], [6, 'cancelado'], [7, 'pronto'], [99, 'fora_escopo']] as const) assert.equal(sh.toSource(acc, pedido({ orderStatus: s })).status, e);
  assert.equal(sh.toSource(acc, pedido({ stockMode: 1 })).fulfillExternal, true); assert.equal(sh.toSource(acc, pedido({ orderType: 5 })).fulfillExternal, true);
  // reembolsado e item trocado não vão para a caixa; sem sellerSku usa o SKU da Shein
  const p = sh.toSource(acc, pedido({ orderGoodsInfoList: [item('1', { newGoodsStatus: 6 }), item('2', { goodsExchangeTag: 2 }), item('3', { sellerSku: '' })], packageWaybillList: [] }));
  assert.deepEqual(p.lines.map(l => [l.commercialSku, l.qty]), [['I1', 1]]); assert.equal(p.packages.length, 1); assert.equal(p.packages[0].labelRef, null);
  assert.equal(sh.toSource(acc, pedido({ orderGoodsInfoList: [item('1', { newGoodsStatus: 6 })] })).status, 'cancelado');
  // item ainda fora de pacote não some da conferência
  const q = sh.toSource(acc, pedido({ orderGoodsInfoList: [item('7230236437987695254'), item('9', { skuCode: 'I2', sellerSku: 'B' })] }));
  assert.deepEqual(q.packages[0].lines, [{ externalLineId: 'I1', qty: 1 }, { externalLineId: 'I2', qty: 1 }]);
});

test('shein: sincronização cobre 30 dias em consultas de até 48 h, pagina e pede detalhes de 30 em 30', async () => {
  const { sh, calls, acc } = canal((path, body) => {
    if (path.endsWith('order-list')) {
      if (body.orderStatus !== 2) return { orderList: [] };
      const n = body.page === 1 ? 30 : 5; // cada consulta: 35 pedidos em 2 páginas (os mesmos números: sem repetir)
      return { orderList: Array.from({ length: n }, (_, i) => ({ orderNo: `P${(body.page - 1) * 30 + i}` })) };
    }
    return body.orderNoList.map((n: string) => pedido({ orderNo: n }));
  });
  const list = await sh.listOrders(acc);
  assert.equal(list.length, 35);
  const l = calls.filter(c => c.path.endsWith('order-list')).map(c => c.body);
  const ms = (s: string) => Date.parse(s.replace(' ', 'T') + '+08:00');
  assert.ok(l.every(x => ms(x.endTime) - ms(x.startTime) <= 48 * 3600_000 && x.pageSize === 30 && x.queryType === 1));
  assert.ok(Math.max(...l.map(x => ms(x.endTime))) > Date.now() - 5000 && Math.min(...l.map(x => ms(x.startTime))) < Date.now() - 30 * 86400_000 + 5000);
  assert.deepEqual([...new Set(l.map(x => x.orderStatus))].sort(), [1, 2, 7]);
  assert.deepEqual(calls.filter(c => c.path.endsWith('order-detail')).map(c => c.body.orderNoList.length), [30, 5]);
  const h = calls[0].h; assert.equal(h['x-lt-signature'], sheinSign('OK1', 'SK1', calls[0].path, h['x-lt-timestamp'], h['x-lt-signature'].slice(0, 5)));
});

test('shein: erro no meio da lista derruba a conta inteira (não some pedido) e explica o IP', async () => {
  const { b, sh, acc } = canal(() => ({}));
  sh.send = async () => ({ code: 'openapi00002', msg: 'ip' });
  await assert.rejects(sh.listOrders(acc), /IP deste servidor/);
  const prov = new MarketplacesProvider(b); prov.sh = sh;
  await assert.rejects(prov.listOrders(), /shein\/alfa/);
});

test('shein: etiqueta — baixa o PDF, usa o pacote atual e explica por que não saiu', async () => {
  let o: any = pedido();
  const { sh, calls, acc } = canal(path => path.endsWith('order-detail') ? [o] : [{ orderNo: 'GSU1', packageNo: 'GU1', filePdfUrl: 'https://x.com/a.pdf' }]);
  sh.fetchBinary = async () => ({ contentType: 'application/pdf', data: Buffer.from('%PDF-1.4') });
  const r = await sh.getShippingLabel(acc, 'GSU1', null); // pacote criado depois da sincronização
  assert.equal(r.trackingCode, 'BR1'); assert.equal(r.arranged, true);
  assert.deepEqual(calls.at(-1)!.body, { orderNo: 'GSU1', packageNo: ['GU1'] });
  const recusa = async (x: any, re: RegExp, opts = {}) => { o = pedido(x); const n = calls.filter(c => c.path.endsWith('print-express-info')).length; await assert.rejects(sh.getShippingLabel(acc, 'GSU1', 'GU1', opts), re); assert.equal(calls.filter(c => c.path.endsWith('print-express-info')).length, n, 'não chama a impressão'); };
  await recusa({ printOrderStatus: 2, unProcessReason: [3] }, /NF-e/);
  await recusa({ printOrderStatus: 2, unProcessReason: [13] }, /CT-e/);
  await recusa({ orderStatus: 4 }, /antes da coleta/);
  await recusa({ optionalLogisticsList: [2] }, /pelo vendedor/);
  await recusa({ orderPlaceType: 2 }, /painel da Shein/);
  await recusa({}, /ainda sem etiqueta/, { noArrange: true });
  await recusa({ packageWaybillList: [{ packageNo: 'A' }, { packageNo: 'B' }] }, /mudaram/);
  o = pedido({ orderStatus: 7 }); assert.equal((await sh.getShippingLabel(acc, 'GSU1', 'GU1', { noArrange: true })).arranged, false);
  sh.fetchBinary = async () => ({ contentType: 'text/html', data: Buffer.from('<html>') });
  await assert.rejects(sh.getShippingLabel(acc, 'GSU1', 'GU1'), /PDF/);
});

test('shein: pedidos antigos — busca, número e quando a etiqueta pode sair', async () => {
  const { b, sh, calls, acc } = canal((path, body) => path.endsWith('order-list') ? { orderList: [{ orderNo: 'GSU1' }] } : body.orderNoList.map((n: string) => pedido({ orderNo: n, orderStatus: 5, orderTime: '2026-12-01T00:00:00.000+0800' })));
  const prov = new MarketplacesProvider(b); prov.sh = sh;
  const r = await prov.searchOld({ from: new Date(Date.now() - 86400_000), to: new Date(), cap: 100 });
  assert.deepEqual(r.errors, []); assert.equal(r.orders[0].statusText, 'Entregue'); assert.equal(calls[0].body.orderStatus, undefined);
  assert.equal((await prov.searchOld({ from: new Date(), to: new Date(), cap: 1, number: 'gsu1abcd2345' })).orders[0].orderNumber, 'GSU1ABCD2345');
  assert.equal((await prov.getOrder('sh:alfa:GSU1'))!.status, 'expedido');
  assert.match(labelBlockReason(sh.toSource(acc, pedido({ orderStatus: 5 })))!, /não entrega mais/);
  assert.match(labelBlockReason(sh.toSource(acc, pedido()))!, /sem etiqueta/); assert.equal(labelBlockReason(sh.toSource(acc, pedido({ orderStatus: 7 }))), null);
  assert.equal(prov.labelsEnabled('sh:alfa:GSU1'), false);
});

test('shein: tela — link, volta da Shein, uso único, nova tentativa e teste da conexão', async () => {
  const { createApp, buildState } = await import('../src/server.ts');
  const { hashPassword, login } = await import('../src/domain/auth.ts');
  const b = novoBroker(); const state = buildState(b, 'marketplaces', () => ':memory:');
  const add = (u: string, role: string) => { state.db.prepare("INSERT INTO users(username, name, role, pass_hash, active, created_at) VALUES (?,'S',?,?,1,'t')").run(u, role, hashPassword('senha-de-teste-1')); return (login(state.db, u, 'senha-de-teste-1', null, 1) as any).token; };
  const adm = add('adm-shein', 'administrador'), op = add('op-shein', 'operador');
  const app = createApp(state); await new Promise<void>(r => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(app.address() as any).port}`;
  const real = globalThis.fetch; let recusa = false; let ip = false;
  (globalThis as any).fetch = async (u: any, i: any) => {
    const url = new URL(String(u)); if (url.origin === base) return real(u, i);
    if (url.pathname.endsWith('/get-by-token')) return Response.json(recusa ? { code: '1', msg: 'tempToken invalido' } : { code: '0', info: { openKeyId: 'OK1', secretKey: cifra('CHAVEDALOJA'), supplierId: 77 } });
    if (url.pathname.endsWith('/query-store-info')) return Response.json(ip ? { code: 'openapi00002', msg: 'ip' } : { code: '0', info: { storeInfo: { storeName: 'Alfa Pet' } } });
    throw new Error('chamada inesperada ' + url.pathname);
  };
  const post = async (p: string, body: any, tk = adm) => { const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: `ezoo_sess=${tk}` }, body: JSON.stringify(body) }); return { st: r.status, j: await r.json() as any }; };
  const volta = async (state: string, t = 'temp-token-0123456789') => (await fetch(`${base}/api/connections/shein/callback?appid=A&tempToken=${t}&state=${state}`)).text();
  const link = async (body: any) => { const r = await post('/api/connections/shein/link', body); assert.equal(r.st, 200, JSON.stringify(r.j)); return r.j.link.match(/state=(\w+)/)[1]; };
  try {
    assert.equal((await post('/api/connections/shein/link', { nome: 'alfa', ...APP }, op)).st, 403);
    assert.equal((await post('/api/connections/shein/link', { nome: 'alfa' })).st, 400, 'loja nova sem chaves');
    const st = await link({ nome: 'Alfa', ...APP });
    assert.match(await volta('state-errado'), /já foi usada ou venceu/); assert.equal(b.account('shein', 'alfa'), null);
    recusa = true; assert.match(await volta(st), /tempToken invalido/);
    recusa = false; assert.match(await volta(st), /Conta conectada/); // tentou de novo sem digitar as chaves
    assert.equal(b.account('shein', 'alfa')!.access_token, 'CHAVEDALOJA');
    assert.match(await volta(st), /já foi usada ou venceu/);
    const id = b.account('shein', 'alfa')!.id;
    assert.match((await post(`/api/connections/test/${id}`, {})).j.info, /Alfa Pet/);
    ip = true; const t = await post(`/api/connections/test/${id}`, {}); assert.equal(t.st, 502); assert.match(t.j.message, /IP deste servidor/); ip = false;
    // colando o endereço da volta, com o app que a loja já usa
    const s2 = await link({ nome: 'alfa' });
    const c = await post('/api/connections/shein/codigo', { nome: 'alfa', code: `${base}/x?tempToken=temp-token-0123456789&state=${s2}` });
    assert.equal(c.st, 200, JSON.stringify(c.j)); assert.deepEqual(c.j, { conta: 'alfa', loja: 'Alfa Pet', aviso: null });
    const tela = await (await fetch(base + '/api/connections', { headers: { Cookie: `ezoo_sess=${adm}` } })).text();
    assert.ok(!/CHAVEDALOJA|SEGREDOAPP/.test(tela));
  } finally { globalThis.fetch = real; await new Promise(r => { app.closeAllConnections(); app.close(r); }); }
});
