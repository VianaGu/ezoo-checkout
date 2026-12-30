// TikTok Shop: o Checkout é o dono do token (como ML/Shopee) — assume do conector, renova, sincroniza pedidos e devolve.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHmac } from 'node:crypto';
import { TokenBroker, CONNECTOR_PATHS } from '../src/channels/broker.ts';
import { tiktokSign, parseTokens, authorizationLink } from '../src/channels/tiktok-api.ts';
import { sanitizeUrl } from '../src/channels/http.ts';
import { TikTokChannel } from '../src/providers/tiktok.ts';

const SECRET = 'segredo-do-app-1234567890';
function setup(contas: any = { gama: { access_token: 'A0', refresh_token: 'R0', access_expira_em: 1, seller_name: 'Gama Pet' } }, lojas: any = { gama: { conta: 'gama', shop_id: '749', shop_cipher: 'CIPH', nome_tiktok: 'Gama Pet', regiao: 'BR' } }) {
  const dir = mkdtempSync(join(tmpdir(), 'tiktok-'));
  const tk = join(dir, 'tiktok-mcp'); mkdirSync(tk);
  const paths = { ...CONNECTOR_PATHS, tiktok: { ...CONNECTOR_PATHS.tiktok, dir: tk } } as any;
  writeFileSync(join(tk, 'config.json'), JSON.stringify({ app_key: 'KEY1', app_secret: SECRET, service_id: '7717' }));
  writeFileSync(join(tk, 'lojas.json'), JSON.stringify({ contas, lojas }));
  writeFileSync(join(tk, 'tiktok_client.py'), '# cliente');
  const b = new TokenBroker(join(dir, 'data'));
  writeFileSync(b.brokerFile(), JSON.stringify({ url: 'http://127.0.0.1:3000', key: 'k' }));
  return { b, paths, tk };
}

test('tiktok: assinatura igual ao algoritmo oficial (sem sign/access_token, chaves em ordem)', () => {
  const p = { timestamp: '1700000000', app_key: 'KEY1', shop_cipher: 'C', access_token: 'X', sign: 'Y' };
  const esperado = createHmac('sha256', SECRET).update(`${SECRET}/order/202309/ordersapp_keyKEY1shop_cipherCtimestamp1700000000{"a":1}${SECRET}`).digest('hex');
  assert.equal(tiktokSign(SECRET, '/order/202309/orders', p, '{"a":1}'), esperado);
});

test('tiktok: logs não mostram app_secret nem código de autorização', () => {
  const u = sanitizeUrl('https://auth.tiktok-shops.com/api/v2/token/get?app_key=K&app_secret=S3&auth_code=AC&grant_type=authorized_code');
  assert.ok(!u.includes('S3') && !u.includes('AC')); assert.ok(u.includes('app_key=K'));
});

test('tiktok: assumir copia app, tokens e lojas, marca o conector e faz backup', () => {
  const { b, paths, tk } = setup();
  b.upsertAccount('tiktok', 'gama', { externalId: 'Gama Pet' }); // linha antiga do "espelho", sem token
  const r = b.assumeTikTok(paths);
  assert.deepEqual(r.imported, ['tiktok:gama']);
  assert.ok(b.tiktokOwned());
  const [a] = b.accounts('tiktok');
  assert.equal(a.refresh_token, 'R0'); assert.equal(a.access_token, 'A0'); assert.equal(a.labels_enabled, 0);
  assert.deepEqual(b.tiktokShops('gama').map(s => [s.id, s.cipher]), [['749', 'CIPH']]);
  const cfg = JSON.parse(readFileSync(join(tk, 'config.json'), 'utf8'));
  assert.equal(cfg.token_pelo_checkout, b.brokerFile());
  assert.ok(readFileSync(join(r.backup, 'lojas.json'), 'utf8').includes('R0'));
  assert.throws(() => b.assumeTikTok(paths), /já é o responsável/);
});

test('tiktok: o cofre renova o token (refresh rotativo) e grava antes de devolver', async () => {
  const { b, paths } = setup();
  b.assumeTikTok(paths);
  const calls: string[] = [];
  const now = Math.floor(Date.now() / 1000);
  b.httpPost = async (url) => { calls.push(url); return { code: 0, data: { access_token: 'A1', refresh_token: 'R1', access_token_expire_in: now + 7 * 86400, refresh_token_expire_in: now + 60 * 86400 } }; };
  const t = await b.getToken('tiktok', 'gama');
  assert.equal(t.access_token, 'A1'); assert.equal(t.refresh_token, 'R1');
  assert.ok(t.expires_at > now + 6 * 86400);
  assert.match(calls[0], /\/api\/v2\/token\/refresh\?.*grant_type=refresh_token/);
  assert.ok(calls[0].includes('refresh_token=R0'));
  assert.equal((await b.getToken('tiktok', 'gama')).access_token, 'A1'); // ainda válido: não renova de novo
  assert.equal(calls.length, 1);
});

test('tiktok: sem assumir, o cofre não renova (o conector continua dono)', async () => {
  const { b } = setup();
  b.upsertApp('tiktok', { via: 'tiktok_client' });
  b.upsertAccount('tiktok', 'gama', { externalId: 'x', accessToken: 'A', refreshToken: 'R', expiresAt: 1 });
  await assert.rejects(b.getToken('tiktok', 'gama'), /Assumir tokens TikTok/);
});

test('tiktok: pedidos viram SourceOrder (uma line_item por unidade, agrupadas por SKU)', async () => {
  const { b, paths } = setup();
  b.assumeTikTok(paths);
  b.db.prepare("UPDATE channel_accounts SET expires_at = ? WHERE channel = 'tiktok'").run(Math.floor(Date.now() / 1000) + 86400);
  const ch = new TikTokChannel(b);
  const urls: string[] = [];
  ch.fetchJson = async (url, init) => {
    urls.push(url);
    assert.equal((init.headers as any)['x-tts-access-token'], 'A0');
    const body = JSON.parse(String(init.body ?? '{}'));
    if (body.order_status !== 'AWAITING_SHIPMENT') return { code: 0, data: { orders: [] } };
    return { code: 0, data: { orders: [{
      id: '5770001', status: 'AWAITING_SHIPMENT', fulfillment_type: 'FULFILLMENT_BY_SELLER', rts_sla_time: 1800000000,
      line_items: [
        { id: 'L1', sku_id: 'S1', seller_sku: 'PRD-01', product_name: 'Ração', sku_name: '1kg', package_id: 'P1' },
        { id: 'L2', sku_id: 'S1', seller_sku: 'PRD-01', product_name: 'Ração', sku_name: '1kg', package_id: 'P1' },
        { id: 'L3', sku_id: 'S2', seller_sku: 'PRD-02', product_name: 'Petisco', package_id: 'P1' },
        { id: 'L4', sku_id: 'S3', seller_sku: 'PRD-03', product_name: 'Cancelado', display_status: 'CANCELLED' },
      ] }] } };
  };
  const [acc] = b.accounts('tiktok');
  const orders = await ch.listOrders(acc);
  assert.equal(orders.length, 1);
  const o = orders[0];
  assert.equal(o.externalId, 'tt:gama:749:5770001'); assert.equal(o.status, 'pronto'); assert.equal(o.shop.platform, 'tiktok');
  assert.deepEqual(o.lines.map(l => [l.commercialSku, l.qty]), [['PRD-01', 2], ['PRD-02', 1]]);
  assert.deepEqual(o.packages, [{ volumeNo: 1, trackingCode: null, labelRef: 'P1', lines: [{ externalLineId: 'S1', qty: 2 }, { externalLineId: 'S2', qty: 1 }] }]);
  assert.ok(urls.every(u => u.includes('shop_cipher=CIPH') && /sign=[0-9a-f]{64}/.test(u) && !u.includes('access_token')));
});

test('tiktok: devolver escreve tokens atuais no conector e tira a marca', () => {
  const { b, paths, tk } = setup();
  b.assumeTikTok(paths);
  b.db.prepare("UPDATE channel_accounts SET access_token = 'A9', refresh_token = 'R9' WHERE channel = 'tiktok'").run();
  assert.deepEqual(b.releaseTikTok(paths), ['tiktok:gama']);
  const d = JSON.parse(readFileSync(join(tk, 'lojas.json'), 'utf8'));
  assert.equal(d.contas.gama.refresh_token, 'R9'); assert.equal(d.lojas.gama.shop_cipher, 'CIPH');
  assert.equal(JSON.parse(readFileSync(join(tk, 'config.json'), 'utf8')).token_pelo_checkout, undefined);
  assert.ok(!b.tiktokOwned());
});

test('tiktok: tokens da resposta e link de autorização', () => {
  const t = parseTokens({ code: 0, data: { access_token: 'a', refresh_token: 'r', access_token_expire_in: 2000000000, seller_name: 'S' } });
  assert.equal(t.expiresAt, 2000000000 - 300); assert.equal(t.sellerName, 'S');
  assert.throws(() => parseTokens({ code: 36004004, message: 'invalid' }), /36004004/);
  assert.match(authorizationLink({ app_key: 'k', app_secret: 's', service_id: '7717' }, 'st')!, /service_id=7717&state=st/);
});

test('lojas: desconectar tira da sincronização e da lista sem apagar o token; reconectar volta', () => {
  const { b } = setup();
  b.upsertAccount('shopee', 'delta', { externalId: '1', accessToken: 'A', refreshToken: 'R', expiresAt: 9 });
  const acc = b.account('shopee', 'delta')!;
  b.setFlags(acc.id, { labelsEnabled: true });
  b.setDisconnected(acc.id, true);
  let a = b.account('shopee', 'delta')!;
  assert.ok(a.disconnected_at); assert.equal(a.sync_enabled, 0); assert.equal(a.labels_enabled, 0);
  assert.equal(a.refresh_token, 'R');
  b.setFlags(acc.id, { syncEnabled: true }); // ligar sincronização não "ressuscita" loja desconectada
  assert.equal(b.account('shopee', 'delta')!.sync_enabled, 0);
  const pub = b.publicAccounts().find(x => x.id === acc.id)!;
  assert.ok(pub.disconnectedAt); assert.equal(pub.syncEnabled, false);
  b.setDisconnected(acc.id, false);
  a = b.account('shopee', 'delta')!;
  assert.equal(a.disconnected_at, null); assert.equal(a.sync_enabled, 1);
});

test('tiktok: etiqueta organiza a coleta e baixa o PDF A6 (igual à Shopee)', async () => {
  const { b, paths } = setup();
  b.assumeTikTok(paths);
  b.db.prepare("UPDATE channel_accounts SET expires_at = ? WHERE channel = 'tiktok'").run(Math.floor(Date.now() / 1000) + 86400);
  const ch = new TikTokChannel(b); ch.sleep = async () => {};
  let status = 'AWAITING_SHIPMENT'; const calls: string[] = []; let shipBody: any = null;
  const now = Math.floor(Date.now() / 1000);
  ch.fetchJson = async (url, init) => {
    const path = new URL(url).pathname; calls.push(`${init.method} ${path}`);
    if (path === '/order/202309/orders') return { code: 0, data: { orders: [{ id: '577', status, packages: [{ id: 'PK1' }] }] } };
    if (path === '/fulfillment/202309/packages/PK1') return { code: 0, data: { shipping_type: 'TIKTOK', package_status: 'TO_FULFILL' } };
    if (path.endsWith('/handover_time_slots')) return { code: 0, data: { can_pickup: true, pickup_slots: [{ avaliable: false, start_time: now, end_time: now + 3600 }, { avaliable: true, start_time: now + 3600, end_time: now + 7200 }] } };
    if (path.endsWith('/ship')) { shipBody = JSON.parse(String(init.body)); status = 'AWAITING_COLLECTION'; return { code: 0, data: {} }; }
    if (path.endsWith('/shipping_documents')) { assert.match(url, /document_type=SHIPPING_LABEL/); assert.match(url, /document_size=A6/); return { code: 0, data: { doc_url: 'https://lbl/x.pdf', tracking_number: 'BR123' } }; }
    throw new Error('inesperado ' + path);
  };
  ch.fetchBinary = async () => ({ contentType: 'application/pdf', data: Buffer.from('%PDF-1.4 etiqueta') });
  const [acc] = b.accounts('tiktok');
  const r = await ch.getShippingLabel(acc, '749:577', 'PK1');
  assert.equal(r.arranged, true); assert.equal(r.trackingCode, 'BR123'); assert.equal(r.format, 'pdf');
  assert.deepEqual(shipBody, { handover_method: 'PICKUP', pickup_slot: { start_time: now + 3600, end_time: now + 7200 } });
  // Segunda impressão: já organizado, não chama ship de novo
  calls.length = 0;
  ch.fetchJson = async (url, init) => { const path = new URL(url).pathname; calls.push(path);
    if (path === '/order/202309/orders') return { code: 0, data: { orders: [{ id: '577', status: 'AWAITING_COLLECTION', packages: [{ id: 'PK1' }] }] } };
    if (path === '/fulfillment/202309/packages/PK1') return { code: 0, data: { shipping_type: 'TIKTOK', package_status: 'PROCESSING' } };
    if (path.endsWith('/shipping_documents')) return { code: 0, data: { doc_url: 'https://lbl/x.pdf', tracking_number: 'BR123' } };
    throw new Error('inesperado ' + path); };
  const r2 = await ch.getShippingLabel(acc, '749:577', 'PK1');
  assert.equal(r2.arranged, false); assert.ok(!calls.some(c => c.endsWith('/ship')));
});

test('TikTok NF-e: fonte fiscal do pedido (comprador pelo CPF, endereço por linhas, valores como na Shopee)', async () => {
  const { tiktokSourceFromOrder } = await import('../src/nfe/fonte.ts');
  const li = (sku: string) => ({ display_status: 'AWAITING_SHIPMENT', seller_sku: sku, product_name: 'Areia 10kg', sku_name: 'Padrão', original_price: '75.8', seller_discount: '37.91', sale_price: '37.89', package_id: 'P1' });
  const o = { id: '9001', status: 'AWAITING_SHIPMENT', fulfillment_type: 'FULFILLMENT_BY_SELLER', need_upload_invoice: 'NEED_INVOICE',
    cpf: '123.456.789-09', cpf_name: 'FULANA DE TAL', payment: { total_amount: '77.78' },
    recipient_address: { address_line1: 'Centro', address_line2: 'Rua A', address_line3: '10', address_line4: 'casa', postal_code: '01001000',
      district_info: [{ address_level: 'L1', iso_code: 'SP' }, { address_level: 'L2', address_name: 'São Paulo' }] },
    line_items: [li('SKU-A'), li('SKU-A'), { ...li('SKU-X'), display_status: 'CANCELLED' }] };
  const s = tiktokSourceFromOrder(o);
  assert.deepEqual(s.items, [{ commercialSku: 'SKU-A', name: 'Areia 10kg', qty: 2, unitPrice: 37.89 }]);
  assert.equal(s.freight, 2); assert.equal(s.paidTotal, 77.78);
  assert.equal(s.buyer?.doc, '12345678909'); assert.equal(s.buyer?.name, 'FULANA DE TAL'); assert.equal(s.buyer?.number, '10'); assert.equal(s.buyer?.uf, 'SP');
  assert.deepEqual(s.problems, []); assert.equal(s.existingInvoice, null);
  assert.match(String(tiktokSourceFromOrder({ ...o, need_upload_invoice: 'INVOICE_UPLOADED' }).existingInvoice), /já enviada/);
  assert.ok(tiktokSourceFromOrder({ ...o, cpf: '' }).problems.length);
});

test('TikTok NF-e: envio do XML só quando a TikTok pede (NEED_INVOICE) e erros da TikTok viram recusa', async () => {
  const { sendTikTok } = await import('../src/nfe/marketplace.ts');
  const calls: any[] = []; let status = 'NEED_INVOICE'; let errors: any[] = [];
  const prov: any = { tt: {
    rawByExternalId: async () => ({ acc: { name: 'gama' }, shop: { id: 'S', cipher: 'C' }, order: { id: '9001', need_upload_invoice: status, packages: [{ id: 'PK1' }] } }),
    call: async (_a: any, m: string, p: string, o: any) => { calls.push({ m, p, body: o.body }); return { errors }; },
  } };
  const d: any = { external_id: 'tt:gama:S:9001', order_number: '9001', chave: '3'.repeat(44) };
  const r = await sendTikTok(prov, d, '<nfeProc/>', false);
  assert.equal(r.status, 'processando');
  assert.equal(calls[0].p, '/fulfillment/202502/invoice/upload');
  assert.deepEqual({ ...calls[0].body.invoices[0], file: undefined }, { file: undefined, file_type: 'XML', order_ids: ['9001'], package_id: 'PK1' });
  assert.equal(Buffer.from(calls[0].body.invoices[0].file, 'base64').toString(), '<nfeProc/>');
  status = 'INVOICE_UPLOADED'; assert.equal((await sendTikTok(prov, d, '<nfeProc/>', false)).status, 'enviado');
  status = 'NEED_INVOICE'; assert.equal((await sendTikTok(prov, d, '<nfeProc/>', true)).status, 'processando'); assert.equal(calls.length, 1, 'consulta não reenvia');
  errors = [{ code: 1, message: 'chave inválida' }];
  await assert.rejects(() => sendTikTok(prov, d, '<nfeProc/>', false), /recusou a nota: chave inválida/);
});

// ---------------------------------------------------------------- um app (chave de API) por loja
const APP_B = { app_key: 'KEYB', app_secret: 'segredo-do-app-B-1234567890', service_id: '88' };
const novo = (n: string) => ({ accessToken: 'A' + n, refreshToken: 'R' + n, expiresAt: Math.floor(Date.now() / 1000) + 86400, refreshExpiresAt: 0, openId: 'o', sellerName: 'Loja ' + n, region: 'BR' });

test('tiktok: cada loja assina e renova com o próprio app; as antigas seguem no principal', async () => {
  const { b, paths } = setup();
  b.assumeTikTok(paths);
  b.saveTikTokAccount('gama', novo('M'));
  b.saveTikTokAccount('alfa', novo('G'), APP_B);
  b.setTikTokShops('alfa', [{ id: '9', name: 'Alfa', region: 'BR', cipher: 'CG' }]);
  assert.equal(b.tiktokShops('gama')[0].id, '749', 'conectar outra loja não apaga as lojas das demais');
  const ch = new TikTokChannel(b);
  const visto: Record<string, string> = {};
  ch.fetchJson = async (url, init) => {
    const u = new URL(url); const p = Object.fromEntries(u.searchParams); const key = p.app_key;
    const secret = key === 'KEYB' ? APP_B.app_secret : SECRET;
    assert.equal(p.sign, tiktokSign(secret, u.pathname, p), 'assinado com o segredo do mesmo app');
    visto[(init.headers as any)['x-tts-access-token']] = key;
    return { code: 0, data: {} };
  };
  for (const a of b.accounts('tiktok')) await ch.call(a, 'GET', '/authorization/202309/shops');
  assert.deepEqual(visto, { AM: 'KEY1', AG: 'KEYB' });

  const renov: string[] = [];
  b.httpPost = async url => { const q = new URL(url).searchParams; renov.push(`${q.get('refresh_token')}:${q.get('app_key')}:${q.get('app_secret')}`); return { code: 0, data: { access_token: 'X', refresh_token: 'Y' } }; };
  await b.getToken('tiktok', 'alfa', true); await b.getToken('tiktok', 'gama', true);
  assert.deepEqual(renov, [`RG:KEYB:${APP_B.app_secret}`, `RM:KEY1:${SECRET}`]);
});

test('tiktok: app novo só entra em uso quando a autorização dá certo', () => {
  const { b, paths } = setup();
  b.assumeTikTok(paths);
  b.setPendingTikTokApp('gama', APP_B);
  assert.equal(b.tiktokApp('gama')!.app_key, 'KEY1', 'token atual continua com o app que o gerou');
  const { app, own } = b.tiktokAppToAuthorize('gama');
  assert.equal(app!.app_key, 'KEYB');
  b.saveTikTokAccount('gama', novo('B'), own);
  assert.equal(b.tiktokApp('gama')!.app_key, 'KEYB');
  b.setPendingTikTokApp('gama', null); // voltar ao principal
  assert.equal(b.tiktokAppToAuthorize('gama').app!.app_key, 'KEY1');
  assert.equal(b.tiktokApp('gama')!.app_key, 'KEYB');
});

test('tiktok: segredo do app não vai para a tela; devolver e assumir preservam o app de cada loja', () => {
  const { b, paths, tk } = setup();
  b.assumeTikTok(paths);
  b.saveTikTokAccount('alfa', novo('G'), APP_B);
  const pub = b.publicAccounts();
  assert.ok(!JSON.stringify(pub).includes('segredo'));
  assert.deepEqual(pub.map((a: any) => [a.name, a.ownApp, a.appKey]), [['alfa', true, 'KEYB'], ['gama', false, 'KEY1']]);
  b.releaseTikTok(paths);
  assert.ok(!JSON.stringify(b.app('tiktok')).includes('segredo'), 'cofre fica sem segredos depois de devolver');
  const d = JSON.parse(readFileSync(join(tk, 'lojas.json'), 'utf8'));
  assert.equal(d.contas.alfa.app.app_key, 'KEYB'); assert.equal(d.contas.gama.app, undefined);
  b.assumeTikTok(paths);
  assert.equal(b.tiktokApp('alfa')!.app_secret, APP_B.app_secret); assert.equal(b.tiktokApp('gama')!.app_key, 'KEY1');
});

test('tiktok: validação das chaves digitadas', async () => {
  const { tiktokAppFromForm } = await import('../src/channels/tiktok-api.ts');
  const f = { app_key: ' 6abc123 ', app_secret: 'x'.repeat(40), link: 'https://services.tiktokshop.com/open/authorize?service_id=75' };
  const a = tiktokAppFromForm(f);
  assert.equal(a.app_key, '6abc123');
  assert.match(authorizationLink(a, 'S')!, /service_id=75&state=S/);
  assert.match(authorizationLink(tiktokAppFromForm({ ...f, link: '7512345' }), 'S')!, /service_id=7512345/);
  assert.throws(() => tiktokAppFromForm({ ...f, app_secret: 'curto' }), /secret/);
  assert.throws(() => tiktokAppFromForm({ ...f, link: 'https://tiktokshop.com.golpe.io/x' }), /TikTok Shop/);
  assert.throws(() => tiktokAppFromForm({ ...f, link: '' }), /link de autorização/);
});

test('tiktok: tela — cadastrar o app da loja, autorizar e não duplicar loja já conectada', async () => {
  const { createApp, buildState } = await import('../src/server.ts');
  const { hashPassword, login } = await import('../src/domain/auth.ts');
  const { b, paths } = setup();
  b.assumeTikTok(paths);
  const state = buildState(b, 'marketplaces', () => ':memory:');
  state.db.prepare("INSERT INTO users(username, name, role, pass_hash, active, created_at) VALUES ('ttk','T','administrador',?,1,'t')").run(hashPassword('senha-de-teste-1'));
  const s: any = login(state.db, 'ttk', 'senha-de-teste-1', null, 1);
  const app = createApp(state); await new Promise<void>(r => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(app.address() as any).port}`;
  const real = globalThis.fetch; const trocas: string[] = []; let loja = { id: '555', name: 'Alfa', region: 'BR', cipher: 'CG' }; let recusa = false;
  (globalThis as any).fetch = async (u: any, i: any) => {
    const url = new URL(String(u)); if (url.origin === base) return real(u, i);
    if (url.pathname === '/api/v2/token/get') { trocas.push(url.searchParams.get('app_key')!); return Response.json(recusa ? { code: 36004003, message: 'code invalido' } : { code: 0, data: { access_token: 'AX', refresh_token: 'RX', seller_name: 'V' } }); }
    if (url.pathname === '/authorization/202309/shops') return Response.json({ code: 0, data: { shops: [loja] } });
    throw new Error('chamada inesperada ' + url.pathname);
  };
  const post = async (p: string, body: any) => { const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: `ezoo_sess=${s.token}` }, body: JSON.stringify(body) }); return { st: r.status, j: await r.json() as any }; };
  const chaves = { app: 'proprio', app_key: 'KEYB12', app_secret: APP_B.app_secret, link: '7512345' };
  try {
    assert.equal((await post('/api/connections/tiktok/link', { nome: 'alfa', app: 'proprio' })).st, 400, 'loja nova sem chaves');
    const l = await post('/api/connections/tiktok/link', { nome: 'Alfa', ...chaves });
    assert.equal(l.st, 200); assert.equal(l.j.nome, 'alfa'); assert.match(l.j.link, /service_id=7512345/);
    const c1 = await post('/api/connections/tiktok/codigo', { nome: 'alfa', code: 'codigo-0123456789' });
    assert.equal(c1.st, 200, JSON.stringify(c1.j)); assert.equal(c1.j.appProprio, true); assert.equal(c1.j.aviso, null);
    assert.equal(b.tiktokApp('alfa')!.app_key, 'KEYB12');
    // reautorizar sem digitar as chaves usa as que a loja já tem
    assert.equal((await post('/api/connections/tiktok/link', { nome: 'alfa', app: 'proprio' })).st, 200);
    // autorização recusada não troca o app nem o token da loja que funcionava
    recusa = true;
    await post('/api/connections/tiktok/link', { nome: 'gama', ...chaves });
    assert.equal((await post('/api/connections/tiktok/codigo', { nome: 'gama', code: 'codigo-0123456789' })).st, 400);
    assert.equal(b.tiktokApp('gama')!.app_key, 'KEY1'); assert.equal(b.account('tiktok', 'gama')!.refresh_token, 'R0');
    // a loja da gama conectada com outro nome entra pausada
    recusa = false; loja = { id: '749', name: 'Gama Pet', region: 'BR', cipher: 'C2' };
    await post('/api/connections/tiktok/link', { nome: 'gama2', ...chaves });
    const d = await post('/api/connections/tiktok/codigo', { nome: 'gama2', code: 'codigo-0123456789' });
    assert.match(d.j.aviso, /gama/); assert.equal(b.account('tiktok', 'gama2')!.sync_enabled, 0); assert.equal(b.account('tiktok', 'gama')!.sync_enabled, 1);
    assert.deepEqual(trocas, ['KEYB12', 'KEYB12', 'KEYB12']);
    // conector: só recebe app quando a loja tem o próprio
    const tok = async (conta: string) => (await fetch(`${base}/api/broker/token?canal=tiktok&conta=${conta}`, { headers: { 'x-broker-key': 'k' } })).json() as any;
    assert.deepEqual((await tok('alfa')).app, { app_key: 'KEYB12', app_secret: APP_B.app_secret });
    b.db.prepare("UPDATE channel_accounts SET expires_at = 9999999999 WHERE name = 'gama'").run();
    assert.equal((await tok('gama')).app, undefined);
    // Pedidos: a loja conectada entra no filtro antes do primeiro pedido; a pausada não
    const filtro = async () => ((await (await fetch(`${base}/api/orders/counts`, { headers: { Cookie: `ezoo_sess=${s.token}` } })).json() as any).shops as any[]).filter(x => x.platform === 'tiktok').map(x => x.name);
    const nomes = await filtro();
    assert.ok(nomes.includes(b.tiktokShops('alfa')[0].name)); assert.equal(new Set(nomes.map(x => x.toLowerCase())).size, nomes.length, 'sem repetir');
    b.db.prepare("UPDATE channel_accounts SET sync_enabled = 0 WHERE name = 'alfa'").run();
    assert.ok(!(await filtro()).includes(b.tiktokShops('alfa')[0].name));
    b.db.prepare("UPDATE channel_accounts SET sync_enabled = 1 WHERE name = 'alfa'").run();
    // Notas fiscais: a loja conectada pode ser associada antes do primeiro pedido, sem duplicar ao abrir de novo nem quando o pedido chega
    const fiscais = async () => ((await (await fetch(`${base}/api/fiscal`, { headers: { Cookie: `ezoo_sess=${s.token}` } })).json() as any).shops as any[]).filter(x => x.platform === 'tiktok').map(x => x.name);
    const g = b.tiktokShops('alfa')[0]; await fiscais();
    assert.equal((await fiscais()).filter(n => n === g.name).length, 1);
    const { upsertOrder } = await import('../src/domain/sync.ts');
    upsertOrder(state.db, 'marketplaces', new TikTokChannel(b).toSource(b.account('tiktok', 'alfa')!, g, { id: '1', status: 'AWAITING_SHIPMENT', line_items: [{ id: 'a', sku_id: 'S', seller_sku: 'X' }] }));
    assert.equal((await fiscais()).filter(n => n === g.name).length, 1);
  } finally { globalThis.fetch = real; await new Promise(r => { app.closeAllConnections(); app.close(r); }); }
});

test('tiktok: HTTP 401 com código no corpo — token vencido renova; app sem permissão explica em português', async () => {
  const { HttpError } = await import('../src/channels/http.ts');
  const { b, paths } = setup({ gama: { access_token: 'A0', refresh_token: 'R0', access_expira_em: 9999999999, seller_name: 'M' } });
  b.assumeTikTok(paths);
  let renovou = 0; b.httpPost = async () => { renovou++; return { code: 0, data: { access_token: 'A1', refresh_token: 'R1', access_token_expire_in: 9999999999 } }; };
  const ch = new TikTokChannel(b); const acc = b.account('tiktok', 'gama')!;
  ch.fetchJson = async (_u: any, i: any) => { if (i.headers['x-tts-access-token'] === 'A0') throw new HttpError(401, 'HTTP 401', { code: 105002, message: 'expired' }); return { code: 0, data: { ok: 1 } }; };
  assert.deepEqual(await ch.call(acc, 'GET', '/x'), { ok: 1 }); assert.equal(renovou, 1);
  ch.fetchJson = async () => { throw new HttpError(401, 'HTTP 401', { code: 105005, message: 'Access denied' }); };
  await assert.rejects(ch.call(acc, 'GET', '/x'), /não tem permissão/); assert.equal(renovou, 1);
});

test('tiktok: autorização de outro app e conta sem loja viram mensagem, não "zero pedidos"', async () => {
  const { HttpError } = await import('../src/channels/http.ts');
  const { b, paths } = setup({ gama: { access_token: 'A0', refresh_token: 'R0', access_expira_em: 9999999999, seller_name: 'M' } });
  b.assumeTikTok(paths); b.setTikTokShops('gama', []);
  const ch = new TikTokChannel(b); const acc = b.account('tiktok', 'gama')!;
  ch.fetchJson = async () => { throw new HttpError(401, 'HTTP 401', { code: 36009005, message: 'The access token does not match the app_key' }); };
  await assert.rejects(ch.listOrders(acc), /é de outro app/);
  ch.fetchJson = async () => ({ code: 0, data: { shops: [] } });
  await assert.rejects(ch.listOrders(acc), /não trouxe nenhuma loja/);
});
