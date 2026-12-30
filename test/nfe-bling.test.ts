import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { completarComprador, ligarLoja } from '../src/nfe/bling.ts';
import { openDb } from '../src/db.ts';
import { previewOrder, saveEmitter, pendingFiscalItems } from '../src/nfe/emissao.ts';
import { fetchFiscalSource, tiktokSourceFromOrder, type FiscalSource } from '../src/nfe/fonte.ts';

const SN = '261223TESTE01'; const LOJA = 900000001; const G = { conta: 'alfa', loja: LOJA };
const realFetch = globalThis.fetch;
let dir = ''; let chamadas: string[] = [];
const futuro = () => Math.floor(Date.now() / 1000) + 3600;
const conta = (extra = {}) => ({ alfa: { client_id: 'id', client_secret: 'seg', access_token: 'T1', refresh_token: 'R1', refresh_obtido_em: 1, expira_em: futuro(), empresa: { nome: 'E' }, ...extra }, outra: { access_token: 'X' } });
const gravar = (c: unknown) => writeFileSync(join(dir, 'contas.json'), JSON.stringify(c));
const ler = () => JSON.parse(readFileSync(join(dir, 'contas.json'), 'utf8'));
const pedido = (over: any = {}) => ({ id: 9, numeroLoja: SN, loja: { id: LOJA }, notaFiscal: { id: 0 },
  contato: { nome: 'Maria Teste', numeroDocumento: '529.982.247-25' },
  transporte: { etiqueta: { nome: 'Outra Pessoa', endereco: 'Rua A', numero: '10', municipio: 'Campinas', uf: 'SP', cep: '13010-000', bairro: 'Centro' } }, ...over });
/** Bling de mentira: `lista` é o que a busca devolve. */
function bling(det: any = pedido(), lista: any[] = [det], status = 200) {
  globalThis.fetch = (async (url: any, init: any) => {
    const u = String(url); chamadas.push(u);
    const r = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s });
    if (u.endsWith('/oauth/token')) return r({ access_token: 'T2', refresh_token: 'R2', expires_in: 21600 });
    if (status !== 200) return r({}, status);
    if (init.headers.Authorization !== `Bearer ${ler().alfa.access_token}`) return r({}, 401);
    return r({ data: u.includes('?') ? lista : det });
  }) as any;
}
const FALTA = 'endereço mascarado';
const fonte = (over: Partial<FiscalSource> = {}): FiscalSource => ({ platform: 'shopee', orderRef: SN, items: [{ commercialSku: 'S', name: 'N', qty: 1, unitPrice: 50 }],
  freight: 3, discount: 0, paidTotal: 53, buyer: null, problems: [FALTA], buyerProblems: [FALTA], existingInvoice: null, ...over });

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ezoo-bling-')); process.env.BLING_DIR = dir; chamadas = []; gravar(conta()); });
afterEach(() => { globalThis.fetch = realFetch; delete process.env.BLING_DIR; rmSync(dir, { recursive: true, force: true }); });

test('comprador mascarado é completado pelo Bling, sem mexer em itens e valores', async () => {
  bling();
  const { source, aviso } = await completarComprador(fonte(), G, 10000);
  assert.equal(source.buyer?.name, 'Maria Teste'); // não o nome da etiqueta
  assert.equal(source.buyer?.doc, '52998224725'); assert.equal(source.buyer?.cep, '13010000');
  assert.deepEqual(source.problems, []); assert.match(aviso!, /Bling/);
  assert.deepEqual([source.items, source.freight, source.paidTotal], [fonte().items, 3, 53]);
});

test('CPF com sobra de dígitos (comprador incompleto, não nulo) também usa o Bling', async () => {
  bling();
  const buyer = { docType: 'CPF' as const, doc: '25', name: 'M', street: 'R', number: '1', district: 'C', city: 'X', uf: 'SP', cep: '13010000' };
  assert.equal((await completarComprador(fonte({ buyer, problems: [], buyerProblems: [] }), G, null)).source.buyer?.doc, '52998224725');
});

const COMPLETO = { docType: 'CPF' as const, doc: '11144477735', name: 'Do Marketplace', street: 'Rua M', number: '1', district: 'C', city: 'Campinas', uf: 'SP', cep: '13010000' };
const cheia = () => fonte({ buyer: COMPLETO, problems: [], buyerProblems: [] });

test('Bling é o padrão mesmo com o comprador completo no marketplace, e avisa se o CPF difere', async () => {
  bling();
  const r = await completarComprador(cheia(), G, 10000);
  assert.equal(r.source.buyer?.name, 'Maria Teste'); assert.match(r.aviso!, /vindos do Bling.*diferente/);
  const igual = await completarComprador(fonte({ ...cheia(), buyer: { ...COMPLETO, doc: '52998224725' } }), G, 10000);
  assert.doesNotMatch(igual.aviso!, /diferente/);
});

test('sem resposta útil do Bling, o comprador completo do marketplace continua valendo', async () => {
  const preparar = [() => bling(pedido(), []), () => bling(pedido(), [], 403), () => bling(pedido({ contato: { nome: 'M*', numeroDocumento: '' } }))];
  for (const p of preparar) {
    p(); const r = await completarComprador(cheia(), G, 10000);
    assert.deepEqual(r.source, cheia()); assert.match(r.aviso!, /vindos do marketplace/);
  }
  chamadas = []; bling(pedido(), []); const cinco = await completarComprador(cheia(), G, 500);
  assert.deepEqual(cinco.source, cheia()); assert.ok(chamadas.length > 0);
  bling(pedido({ notaFiscal: { id: 55 } }));
  assert.match((await completarComprador(cheia(), G, 10000)).source.existingInvoice!, /Bling/);
});

test('pedido de outro número, de outra loja ou repetido nunca é aceito', async () => {
  for (const lista of [[pedido({ numeroLoja: 'OUTRO' })], [pedido({ loja: { id: 1 } })], [pedido(), pedido({ id: 10 })], []]) {
    bling(pedido(), lista);
    const { source } = await completarComprador(fonte(), G, 10000);
    assert.equal(source.buyer, null); assert.ok(source.problems.includes(FALTA));
  }
});

test('Bling com asterisco ou sem documento mantém a nota bloqueada', async () => {
  for (const contato of [{ nome: 'M*', numeroDocumento: '52998224725' }, { nome: 'Maria', numeroDocumento: '' }]) {
    bling(pedido({ contato }));
    const { source } = await completarComprador(fonte(), G, 10000);
    assert.equal(source.buyer, null); assert.ok(source.problems.includes(FALTA));
  }
  bling(pedido({ transporte: { etiqueta: { ...pedido().transporte.etiqueta, complemento: 'Ap **' } } }));
  assert.equal((await completarComprador(fonte(), G, 10000)).source.buyer, null);
});

test('cancelado não consulta; nota existente não bloqueia a busca de dados mascarados; percentual baixo usa Bling', async () => {
  bling();
  const cancelado = await completarComprador(fonte({ problems: ['cancelado', FALTA] }), G, 10000);
  assert.deepEqual(cancelado.source.problems, ['cancelado', FALTA]);
  assert.equal((await completarComprador(fonte({ existingInvoice: 'NF 1' }), G, 10000)).source.existingInvoice, 'NF 1');
  const cinco = await completarComprador(fonte(), G, 500);
  assert.equal(cinco.source.buyer?.name, 'Maria Teste');
  assert.equal((await completarComprador(fonte(), null, 10000)).source.buyer, null);
});

test('nota no Bling: só a que existe de verdade bloqueia, e o comprador vem do Bling em todos os casos', async () => {
  const com = async (status: number, situacao?: number, over: Partial<FiscalSource> = {}) => {
    bling(pedido({ notaFiscal: { id: 55 } })); const f = globalThis.fetch;
    globalThis.fetch = (async (u: any, i: any) => String(u).endsWith('/nfe/55') ? new Response(JSON.stringify({ data: { situacao, numero: '12', serie: 1 } }), { status }) : f(u, i)) as any;
    const { source } = await completarComprador(fonte(over), G, 10000);
    assert.equal(source.buyer?.name, 'Maria Teste'); return source;
  };
  for (const [status, situacao] of [[404], [200, 2], [200, 4]]) { const s = await com(status, situacao); assert.equal(s.existingInvoice, null); assert.deepEqual(s.problems, []); }
  assert.match((await com(200, 5)).existingInvoice!, /NF-e 12 série 1 já emitida no Bling/);
  assert.match((await com(200, 1)).existingInvoice!, /rascunho/);
  assert.match((await com(403)).problems.join(), /Não consegui conferir/);
  // a nota que o marketplace informa nunca é apagada pela conferência do Bling
  assert.equal((await com(404, undefined, { existingInvoice: 'NF 1' })).existingInvoice, 'NF 1');
});

test('token vencido ou recusado é renovado uma vez e preserva o resto do arquivo', async () => {
  for (const extra of [{ expira_em: 1 }, {}]) {
    gravar(conta(extra)); bling(); chamadas = [];
    if (!('expira_em' in extra)) { const f = globalThis.fetch; let n = 0; globalThis.fetch = (async (u: any, i: any) => n++ ? f(u, i) : new Response('{}', { status: 401 })) as any; }
    const [a, b] = await Promise.all([completarComprador(fonte(), G, 10000), completarComprador(fonte(), G, 10000)]);
    assert.ok(a.source.buyer && b.source.buyer);
    assert.equal(chamadas.filter(u => u.endsWith('/oauth/token')).length, 1);
    const c = ler();
    assert.deepEqual([c.alfa.access_token, c.alfa.refresh_token, c.alfa.client_id, c.alfa.empresa.nome, c.outra.access_token], ['T2', 'R2', 'id', 'E', 'X']);
    assert.ok(c.alfa.refresh_obtido_em > 1);
    assert.deepEqual(readdirSync(dir), ['contas.json']);
  }
});

test('cada loja usa o token da sua própria conta, inclusive ao renovar as duas juntas', async () => {
    const c = conta(); const venc = { ...c.alfa, expira_em: 1 };
    gravar({ alfa: { ...venc, access_token: 'GA', refresh_token: 'RG' }, b: { ...venc, access_token: 'BA', refresh_token: 'RB' } });
    const usados: string[] = [];
    globalThis.fetch = (async (url: any, init: any) => {
      const r = (b: unknown) => new Response(JSON.stringify(b));
      if (String(url).endsWith('/oauth/token')) { const rt = new URLSearchParams(init.body).get('refresh_token')!; return r({ access_token: 'novo-' + rt, refresh_token: rt + '2', expires_in: 21600 }); }
      usados.push(init.headers.Authorization); return r({ data: String(url).includes('?') ? [pedido()] : pedido() });
    }) as any;
    const [a, b] = await Promise.all([completarComprador(fonte(), G, 10000), completarComprador(fonte(), { conta: 'b', loja: LOJA }, 10000)]);
    assert.ok(a.source.buyer && b.source.buyer);
    assert.deepEqual([...new Set(usados)].sort(), ['Bearer novo-RB', 'Bearer novo-RG']);
    assert.deepEqual([ler().alfa.refresh_token, ler().b.refresh_token], ['RG2', 'RB2']);
    gravar(conta());
    const sem = await completarComprador(fonte(), { conta: 'b', loja: LOJA }, 10000);
    assert.equal(sem.source.buyer, null); assert.match(sem.source.problems.join(), /Não consegui consultar/);
});

test('Bling fora do ar ou sem conector: bloqueio original continua e nada estoura', async () => {
  bling(pedido(), [], 403);
  const fora = await completarComprador(fonte(), G, 10000);
  assert.ok(fora.source.problems.includes(FALTA)); assert.match(fora.source.problems.join(), /HTTP 403/);
  rmSync(join(dir, 'contas.json'));
  assert.deepEqual((await completarComprador(fonte(), G, 10000)).source.problems, [FALTA]);
});

test('Shopee e TikTok separam o que é só falta de dados do comprador', async () => {
  const prov = { broker: { account: () => ({}) }, sp: { call: async () => ({ order_list: [{ order_sn: SN, order_status: 'CANCELLED', total_amount: 10, item_list: [], recipient_address: { name: 'M****a' } }] }) } } as any;
  const s = await fetchFiscalSource(prov, 'shopee', 'alfa', SN);
  assert.equal(s.problems.length, 3); assert.equal(s.buyerProblems!.length, 2);
  const t = tiktokSourceFromOrder({ id: '1', status: 'CANCELLED', line_items: [], recipient_address: {} });
  assert.equal(t.problems.length - t.buyerProblems!.length, 1);
});

test('Shopee: cupom e moedas da Shopee não abatem a nota; só o cupom da loja', async () => {
  let escrow: any, chamadas = 0;
  const pedido = (total: number) => ({ broker: { account: () => ({}) }, sp: { call: async (_a: any, _m: string, path: string) => {
    if (path === 'payment/get_escrow_detail') { chamadas++; if (escrow instanceof Error) throw escrow; return { order_income: escrow }; }
    return { order_list: [{ order_sn: SN, order_status: 'READY_TO_SHIP', total_amount: total, item_list: [{ model_sku: 'S', item_name: 'N', model_discounted_price: 60, model_quantity_purchased: 1 }] }] };
  } } }) as any;
  const ler = (total: number) => fetchFiscalSource(pedido(total), 'shopee', 'beta', SN);
  escrow = { voucher_from_seller: 0, voucher_from_shopee: 60 };
  let s = await ler(0); assert.deepEqual([s.discount, s.freight, s.paidTotal], [0, 0, 0]); assert.match(s.avisos!.join(), /só o cupom da loja/);
  escrow = { voucher_from_seller: 5, voucher_from_shopee: 10, buyer_paid_shipping_fee: 8 };
  s = await ler(53); assert.deepEqual([s.discount, s.freight], [5, 8]);
  escrow = { voucher_from_seller: 5 };
  s = await ler(55); assert.equal(s.discount, 5); assert.deepEqual(s.avisos, []);
  for (const falha of [new Error('sem permissão'), {}, undefined]) { escrow = falha; s = await ler(40); assert.equal(s.discount, 20); assert.match(s.avisos!.join(), /Não consegui consultar/); }
  // pedido pago integral ou com frete: nem consulta
  chamadas = 0; s = await ler(70); assert.deepEqual([s.freight, s.discount, chamadas], [10, 0, 0]);
});

test('prévia da nota: usa o Bling com percentual integral ou reduzido', async () => {
  const db = openDb(join(dir, 'test.db'));
  try {
    db.prepare("INSERT INTO users(id, username, name, role, pass_hash, created_at) VALUES (1,'teste','Teste','administrador','x','2026-01-01')").run();
    const e = saveEmitter(db, { userId: 1, role: 'administrador', stationId: null } as any, { cnpj: '99888777000100', razao: 'Empresa teste', ie: '123456789012', crt: 1,
      uf: 'SP', cmun: 3512308, xmun: 'Campinas', lgr: 'Rua Teste', nro: '1', bairro: 'Centro', cep: '13010000' })!;
    db.prepare("INSERT INTO shops(id, source, platform, external_id, name) VALUES (1, 'marketplaces', 'shopee', '1', 'alfa')").run();
    db.prepare('INSERT INTO bling_lojas(shop_id, conta, loja_id) VALUES (1, ?, ?)').run('alfa', LOJA);
    db.prepare("INSERT INTO shop_fiscal(shop_id, emitter_id, intermed_cnpj, intermed_id, emissao_ativa, valor_percentual_bps) VALUES (1, ?, '35635824000112', 'alfa', 1, 10000)").run(Number(e.id));
    db.prepare(`INSERT INTO orders(id, source, shop_id, external_id, order_number, platform, status, source_status, content_hash, synced_at)
      VALUES (1, 'marketplaces', 1, ?, ?, 'shopee', 'pronto', 'READY_TO_SHIP', 'abc', '2026-01-01')`).run('sp:alfa:' + SN, SN);
    const prov = { broker: { account: () => ({ name: 'alfa' }) }, sp: { call: async () => ({ order_list: [{ order_sn: SN, order_status: 'READY_TO_SHIP', total_amount: 50,
      item_list: [{ model_sku: 'S', item_name: 'N', model_discounted_price: 50, model_quantity_purchased: 1 }], recipient_address: { name: 'M****a', full_address: '****', city: '****', state: '****', zipcode: '****' } }] }) } } as any;
    bling();
    const cem = await previewOrder(db, prov, dir, 1);
    assert.equal(cem.source.buyer?.name, 'Maria Teste');
    assert.ok(cem.warnings.some(w => /vindos do Bling/.test(w))); assert.ok(!cem.problems.some(p => /mascarado|CPF/.test(p)));
    db.prepare('UPDATE shop_fiscal SET valor_percentual_bps = 500').run();
    const cinco = await previewOrder(db, prov, dir, 1);
    assert.equal(cinco.source.buyer?.name, 'Maria Teste'); assert.ok(!cinco.problems.some(p => /100%/.test(p)));
    // Kit: a nota sai pelos itens de dentro, com NCM de cada um, e a soma fecha com o valor do kit
    db.exec(`INSERT INTO products(id, sku, name, ncm, origem, created_at) VALUES (1,'A','Palito','23099090',0,'x'),(2,'B','Frango','23099010',0,'x'),(3,'C','Carne',NULL,NULL,'x');
      INSERT INTO kits(id, sku, name, created_at) VALUES (1,'KIT','Kit 10','x'); INSERT INTO kit_versions(id, kit_id, version, active, created_at) VALUES (1,1,1,1,'x');
      INSERT INTO kit_components(kit_version_id, product_id, qty) VALUES (1,1,4),(1,2,3),(1,3,3);
      INSERT INTO sku_mappings(platform, commercial_sku, kit_id, verified, created_at) VALUES ('shopee','S',1,1,'x');
      INSERT INTO order_lines(order_id, external_line_id, commercial_sku, name, qty) VALUES (1,'l','S','N',1)`);
    assert.ok((await previewOrder(db, prov, dir, 1)).problems.some(p => /Item C \(C\): NCM/.test(p)));
    assert.deepEqual((pendingFiscalItems(db) as any[]).map(x => [x.kind, x.sku]), [['produto', 'C']]);
    db.exec("UPDATE products SET ncm = '23099030', origem = 0 WHERE id = 3");
    for (const [bps, total] of [[10000, 50], [270, 1.35]]) {
      db.prepare('UPDATE shop_fiscal SET valor_percentual_bps = ?').run(bps);
      const k = await previewOrder(db, prov, dir, 1);
      assert.ok(!k.problems.some(p => /Item|Kit/.test(p)), k.problems.join());
      assert.deepEqual(k.source.items.map(i => [i.commercialSku, i.qty, i.kit]), [['A', 4, 'KIT'], ['B', 3, 'KIT'], ['C', 3, 'KIT']]);
      assert.deepEqual(k.fiscal.map(x => x.ncm), ['23099090', '23099010', '23099030']); assert.equal(k.vNF, total);
    }
    db.exec('UPDATE kit_versions SET active = 0');
    assert.ok((await previewOrder(db, prov, dir, 1)).problems.some(p => /Kit KIT: sem itens cadastrados/.test(p)));
  } finally { db.close(); }
});

test('migração 024 leva as ligações que estavam no código, só para as lojas certas', () => {
  const db = openDb(join(dir, 'mig.db'));
  try {
    const add = db.prepare('INSERT INTO shops(source, platform, external_id, name) VALUES (?,?,?,?)');
    [['marketplaces', 'shopee', '1', 'alfa'], ['marketplaces', 'shopee', '2', 'beta'], ['marketplaces', 'tiktok', '3', 'Omega Pet'], ['marketplaces', 'mercado', '4', 'beta'], ['mock', 'shopee', '5', 'alfa']].forEach(r => add.run(...r));
    db.exec(readFileSync(new URL('../src/migrations/024_bling_lojas.sql', import.meta.url), 'utf8'));
    assert.deepEqual((db.prepare('SELECT shop_id, conta, loja_id FROM bling_lojas ORDER BY shop_id').all() as any[]).map(r => [r.shop_id, r.conta, r.loja_id]),
      [[1, 'alfa', 900000001], [2, 'beta', 900000005], [3, 'alfa', 900000003]]);
  } finally { db.close(); }
});

test('Mercado Livre: Bling é o padrão, mantém a IE do mesmo CNPJ e a falha do Bling não bloqueia', async () => {
  const cnpj = '11222333000181';
  const ml = (over: Partial<FiscalSource> = {}) => fonte({ platform: 'mercado', buyer: { ...COMPLETO, docType: 'CNPJ', doc: cnpj, ie: '123456', district: '' }, problems: [], buyerProblems: [], ...over });
  bling(pedido({ contato: { nome: 'Empresa', numeroDocumento: cnpj } }));
  const r = (await completarComprador(ml(), G, 10000)).source.buyer!;
  assert.deepEqual([r.name, r.docType, r.ie], ['Empresa', 'CNPJ', '123456']);
  bling(); assert.equal((await completarComprador(ml(), G, 10000)).source.buyer!.ie, undefined); // outro documento: a IE não vai junto
  bling(pedido(), []); const sem = await completarComprador(ml(), G, 10000);
  assert.deepEqual(sem.source, ml()); assert.match(sem.aviso!, /vindos do marketplace/);
  bling(); assert.equal((await completarComprador(ml({ buyer: null, problems: [FALTA], buyerProblems: [FALTA] }), G, 10000)).source.buyer!.name, 'Maria Teste');
  bling(); assert.equal((await completarComprador(ml({ problems: ['O pedido foi cancelado no Mercado Livre.'] }), G, 10000)).source.problems.length, 1);
});

test('ligar loja: descobre o canal pelos pedidos e não altera nada quando a conta está errada', async () => {
  const db = openDb(join(dir, 'liga.db'));
  try {
    db.exec("INSERT INTO shops(id, source, platform, external_id, name) VALUES (1,'marketplaces','shopee','1','nova'),(2,'marketplaces','amazon','2','amz'),(3,'marketplaces','shopee','3','vazia')");
    db.prepare("INSERT INTO orders(source, shop_id, external_id, order_number, platform, status, content_hash, synced_at) VALUES ('marketplaces',1,'x',?,'shopee','pronto','h','t')").run(SN);
    const atual = () => db.prepare('SELECT conta, loja_id FROM bling_lojas WHERE shop_id = 1').get() as any;
    bling(pedido(), []); await assert.rejects(ligarLoja(db, 1, 'alfa'), /Nenhum dos últimos/);
    bling(pedido(), [pedido({ numeroLoja: 'OUTRO' })]); await assert.rejects(ligarLoja(db, 1, 'alfa'), /Nenhum dos últimos/);
    bling(pedido(), [pedido(), pedido({ loja: { id: 7 } })]); await assert.rejects(ligarLoja(db, 1, 'alfa'), /mais de uma loja/);
    assert.equal(atual(), undefined);
    bling(); assert.equal((await ligarLoja(db, 1, 'alfa')).conferidos, 1); assert.deepEqual({ ...atual() }, { conta: 'alfa', loja_id: LOJA });
    await assert.rejects(ligarLoja(db, 1, 'nao-existe'), /não encontrada/); await assert.rejects(ligarLoja(db, 2, 'alfa'), /Só lojas/); await assert.rejects(ligarLoja(db, 3, 'alfa'), /ainda não tem pedidos/);
    await ligarLoja(db, 1, ''); assert.equal(atual(), undefined);
  } finally { db.close(); }
});

test('tela Conexões: conecta pelo código, confere a empresa e nunca mostra segredo', async () => {
  const { createApp, buildState } = await import('../src/server.ts');
  const { hashPassword, login } = await import('../src/domain/auth.ts');
  const { TokenBroker } = await import('../src/channels/broker.ts');
  const b = new TokenBroker(mkdtempSync(join(tmpdir(), 'ezoo-bling-br-'))); const state = buildState(b, 'marketplaces', () => ':memory:');
  const add = (u: string, role: string) => { state.db.prepare("INSERT INTO users(username, name, role, pass_hash, active, created_at) VALUES (?,'B',?,?,1,'t')").run(u, role, hashPassword('senha-de-teste-1')); return (login(state.db, u, 'senha-de-teste-1', null, 1) as any).token; };
  const adm = add('adm-bling', 'administrador'), op = add('op-bling', 'operador');
  const app = createApp(state); await new Promise<void>(r => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(app.address() as any).port}`; let cnpj = '11.111.111/0001-11'; let recusa = false; let escopo = false;
  globalThis.fetch = (async (u: any, i: any) => {
    const url = String(u); if (url.startsWith(base)) return realFetch(u, i);
    if (url.endsWith('/oauth/token')) return recusa ? Response.json({}, { status: 400 }) : Response.json({ access_token: 'ACESSO-X', refresh_token: 'RENOVA-X', expires_in: 21600 });
    if (url.endsWith('/dados-basicos')) return escopo ? Response.json({}, { status: 403 }) : Response.json({ data: { id: '1', nome: 'Delta', cnpj } });
    return Response.json({ data: [] });
  }) as any;
  const post = async (p: string, body: any, tk = adm) => { const r = await fetch(`${base}/api/connections/bling/${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: `ezoo_sess=${tk}` }, body: JSON.stringify(body) }); return { st: r.status, j: await r.json() as any }; };
  const APP = { client_id: 'CLIENTE-1234567', client_secret: 'SEGREDO-1234567' }; const code = 'codigo-0123456789';
  try {
    for (const p of ['link', 'codigo', 'testar', 'loja']) assert.equal((await post(p, { nome: 'delta', ...APP }, op)).st, 403, p);
    assert.equal((await post('link', { nome: 'delta' })).st, 400);
    assert.equal((await post('codigo', { nome: 'delta', code })).st, 400);
    const l = await post('link', { nome: 'Delta', ...APP }); assert.equal(l.st, 200); assert.match(l.j.link, /^https:\/\/www\.bling\.com\.br\/.*client_id=CLIENTE/); assert.ok(!l.j.link.includes('SEGREDO'));
    recusa = true; assert.equal((await post('codigo', { nome: 'delta', code })).st, 400); recusa = false;
    escopo = true; assert.match((await post('codigo', { nome: 'delta', code })).j.message, /nada foi salvo/); escopo = false;
    assert.equal((await post('codigo', { nome: 'delta', code: `https://x.dev/?code=${code}&state=errado` })).st, 400);
    assert.equal(ler().delta, undefined);
    assert.equal((await post('codigo', { nome: 'delta', code })).st, 200);
    assert.deepEqual([ler().delta.client_id, ler().delta.refresh_token, ler().alfa.refresh_token], ['CLIENTE-1234567', 'RENOVA-X', 'R1']);
    // reconectar logado em outra empresa, ou a mesma empresa com outro nome: nada muda
    await post('link', { nome: 'delta' }); cnpj = '22.222.222/0001-22'; assert.equal((await post('codigo', { nome: 'delta', code })).st, 409);
    cnpj = '11.111.111/0001-11'; await post('link', { nome: 'outra2', ...APP }); assert.equal((await post('codigo', { nome: 'outra2', code })).st, 409); assert.equal(ler().outra2, undefined);
    assert.equal((await post('testar', { nome: 'delta' })).st, 200);
    // loja desconectada some da escolha do Bling e da tela fiscal; com emitente, continua na fiscal
    state.db.exec("INSERT INTO shops(id, source, platform, external_id, name) VALUES (91,'marketplaces','shopee','91','Saiu'),(92,'marketplaces','shopee','92','fica')");
    b.db.prepare("INSERT INTO channel_accounts(channel, name, external_id, updated_at, disconnected_at) VALUES ('shopee','saiu','91','t','t'),('shopee','fica','92','t',NULL)").run();
    const ver = async (p: string) => (await fetch(base + p, { headers: { Cookie: `ezoo_sess=${adm}` } })).json() as any;
    assert.deepEqual((await ver('/api/connections')).bling.lojas.map((l: any) => l.id), [92]);
    assert.deepEqual((await ver('/api/fiscal')).shops.map((l: any) => l.shop_id), [92]);
    const tela = await (await fetch(base + '/api/connections', { headers: { Cookie: `ezoo_sess=${adm}` } })).text();
    assert.match(tela, /Delta/); assert.ok(!/SEGREDO|CLIENTE-1|ACESSO-X|RENOVA-X|"R1"|"T1"/.test(tela));
  } finally { globalThis.fetch = realFetch; await new Promise(r => { app.closeAllConnections(); app.close(r); }); }
});

test('salvar de novo uma empresa emitente já cadastrada atualiza os dados', () => {
  const db = openDb(join(dir, 'emit.db'));
  try {
    db.prepare("INSERT INTO users(id, username, name, role, pass_hash, created_at) VALUES (1,'t','T','administrador','x','t')").run();
    const actor = { userId: 1, role: 'administrador', stationId: null } as any;
    const b = { cnpj: '99888777000100', razao: 'Antes', ie: '123456789012', crt: 1, uf: 'SP', cmun: 3512308, xmun: 'Campinas', lgr: 'Rua', nro: '1', bairro: 'Centro', cep: '13010000', serie: 7 };
    const id = Number((saveEmitter(db, actor, b) as any).id); const { serie, ...sem } = b;
    const depois = saveEmitter(db, actor, { ...sem, razao: 'Depois' }) as any;
    assert.deepEqual([Number(depois.id), depois.razao, depois.cnpj, depois.serie], [id, 'Depois', b.cnpj, 7]);
  } finally { db.close(); }
});
