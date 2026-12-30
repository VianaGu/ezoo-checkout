import { test } from 'node:test';
import { processAutomaticInvoices, falhaPassageira } from '../src/nfe/automatico.ts';
import assert from 'node:assert/strict';
import { chaveAcesso, novoCNF, saveEmitter, saveShopFiscal, listShopFiscal, emitterDetail, garantirOpenssl, naoConsta } from '../src/nfe/emissao.ts';
import { openDb } from '../src/db.ts';
import { aplicarValorDaLoja } from '../src/nfe/valor-loja.ts';
import { buildNFe, ratear, validaCPF, validaCNPJ, dhEmiSP, type Emitter } from '../src/nfe/montar.ts';
import { ufFromName, type FiscalSource } from '../src/nfe/fonte.ts';

test('chave de acesso: confere com uma chave real autorizada pela SEFAZ-SP', () => {
  // NF 12345 série 160, já autorizada (dígito verificador conhecido = 9)
  const ch = chaveAcesso({ uf: 'SP', dhEmi: '2026-11-30T10:00:00-03:00', cnpj: '99888777000100', serie: 160, numero: 12345, cNF: '12344321' });
  assert.equal(ch, '35261199888777000100551600000123451123443217');
  assert.equal(ch.length, 44);
});

test('cNF nunca igual ao número da nota', () => {
  for (let i = 0; i < 200; i++) { const c = novoCNF(12345678); assert.equal(c.length, 8); assert.notEqual(c, '12345678'); }
});

test('rateio de frete fecha exatamente o total', () => {
  const r = ratear(10, [33.33, 33.33, 33.34]);
  assert.equal(Math.round(r.reduce((a, b) => a + b, 0) * 100), 1000);
  assert.deepEqual(ratear(0, [1, 2]), [0, 0]);
});

test('validação de CPF/CNPJ e UF', () => {
  assert.ok(validaCNPJ('99888777000100'));
  assert.ok(!validaCNPJ('99888777000101'));
  assert.ok(validaCPF('52998224725'));
  assert.ok(!validaCPF('11111111111'));
  assert.equal(ufFromName('São Paulo'), 'SP');
  assert.equal(ufFromName('rj'), 'RJ');
  assert.match(dhEmiSP(new Date('2026-11-30T15:00:00Z')), /^2026-11-30T12:00:00-03:00$/);
});

const emit: Emitter = {
  id: 1, cnpj: '99888777000100', razao: 'EMPRESA TESTE LTDA', fantasia: null, ie: '123456789012', crt: 1,
  uf: 'SP', cmun: 3550308, xmun: 'São Paulo', lgr: 'Rua A', nro: '10', cpl: null, bairro: 'Centro', cep: '01001000', fone: null,
  serie: 1, ambiente: 2, nat_op: 'Venda de mercadoria', cfop_dentro: 5102, cfop_fora: 6108, csosn: 102, cst_icms: null,
  cst_pis: '49', cst_cofins: '49', mod_frete: 0, t_pag: '99', inf_cpl: null,
};
const src = (over: Partial<FiscalSource> = {}): FiscalSource => ({
  platform: 'mercado', orderRef: '2000000000000001',
  items: [{ commercialSku: 'A-1', name: 'Tapete Higiênico', qty: 2, unitPrice: 19.95 }, { commercialSku: 'B-2', name: 'Areia', qty: 1, unitPrice: 30 }],
  freight: 10, discount: 0, paidTotal: 79.9,
  buyer: { docType: 'CPF', doc: '52998224725', name: 'Comprador Teste', street: 'Rua B', number: '20', district: 'Bairro', city: 'Rio de Janeiro', uf: 'RJ', cep: '20000000' },
  problems: [], ...over,
});
const fiscalOk = [
  { kind: 'produto' as const, sku: 'TAP-1', ncm: '48189090', cest: null, origem: 0, gtin: '7891234567895' },
  { kind: 'kit' as const, sku: 'KIT-AREIA', ncm: '25081000', cest: null, origem: 0, gtin: null },
];
const base = { buyerCMun: 3304557, intermed: { cnpj: '03007331000141', id: 'epsilon' }, numero: 7, cNF: '12345678', dhEmi: '2026-11-30T10:00:00-03:00', idLote: 1 };

test('NF-e: valor vem do pedido (itens + frete), CFOP interestadual e intermediador', () => {
  const r = buildNFe({ emitter: emit, source: src(), fiscal: fiscalOk, ...base });
  assert.equal(r.ok, true, r.problems.join('; '));
  if (!r.ok) return;
  const inf: any = r.nfe.NFe.infNFe;
  assert.equal(inf.total.ICMSTot.vProd, '69.90');
  assert.equal(inf.total.ICMSTot.vFrete, '10.00');
  assert.equal(inf.total.ICMSTot.vNF, '79.90');
  assert.equal(inf.pag.detPag.vPag, '79.90');
  assert.equal(inf.ide.idDest, 2);
  assert.equal(inf.det[0].prod.CFOP, 6108);
  assert.equal(inf.det[0].prod.cEAN, '7891234567895');
  assert.equal(inf.det[1].prod.cEAN, 'SEM GTIN');
  assert.deepEqual(inf.det[0].imposto.ICMS, { ICMSSN102: { orig: 0, CSOSN: 102 } });
  assert.equal(inf.infIntermed.CNPJ, '03007331000141');
  assert.equal(inf.ide.tpAmb, 2);
  const somaFrete = inf.det.reduce((a: number, d: any) => a + Number(d.prod.vFrete ?? 0), 0);
  assert.equal(somaFrete.toFixed(2), '10.00');
  assert.ok(!('vNF' in (src() as any)), 'não existe campo para mudar o valor da nota');
});

test('NF-e bloqueada: sem NCM, sem vínculo, pedido já com nota, regime normal', () => {
  const r1 = buildNFe({ emitter: emit, source: src(), fiscal: [{ ...fiscalOk[0], ncm: null }, { kind: null, sku: null, ncm: null, cest: null, origem: null, gtin: null }], ...base });
  assert.equal(r1.ok, false);
  assert.ok(r1.problems.some(p => /NCM/.test(p)));
  assert.ok(r1.problems.some(p => /vínculo/.test(p)));
  const r2 = buildNFe({ emitter: emit, source: src({ existingInvoice: 'NF 1 série 1' }), fiscal: fiscalOk, ...base });
  assert.ok(!r2.ok && r2.problems.some(p => /já tem nota/.test(p)));
  const r3 = buildNFe({ emitter: { ...emit, crt: 3 }, source: src(), fiscal: fiscalOk, ...base });
  assert.ok(!r3.ok && r3.problems.some(p => /Regime normal/.test(p)));
  const r4 = buildNFe({ emitter: { ...emit, cfop_dentro: null }, source: src({ buyer: null }), fiscal: fiscalOk, ...base });
  assert.ok(!r4.ok && r4.problems.some(p => /CFOP/.test(p)) && r4.problems.some(p => /comprador/.test(p)));
});

test('NF-e: desconto da Shopee entra como vDesc e fecha no total pago', () => {
  const r = buildNFe({ emitter: emit, source: src({ platform: 'shopee', freight: 0, discount: 5, paidTotal: 64.9 }), fiscal: fiscalOk, ...base, buyerCMun: 3304557 });
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal((r.nfe.NFe.infNFe as any).total.ICMSTot.vDesc, '5.00');
  assert.equal((r.nfe.NFe.infNFe as any).total.ICMSTot.vNF, '64.90');
  assert.equal(r.warnings.length, 0);
});

test('IBGE: cidade com distrito entre parênteses e acentos', async () => {
  const { cityCode } = await import('../src/nfe/ibge.ts');
  const { mkdtempSync } = await import('node:fs'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'ibge-'));
  const fake = async () => [{ id: 2905206, nome: 'Campo Formoso' }, { id: 2927408, nome: 'Salvador' }, { id: 2910800, nome: 'Feira de Santana' }];
  assert.equal((await cityCode(dir, 'BA', 'Campo Formoso (Presidente Dutra)', fake))?.code, 2905206);
  assert.equal((await cityCode(dir, 'BA', 'FEIRA DE SANTANA', fake))?.code, 2910800);
  assert.equal(await cityCode(dir, 'BA', 'Cidade Inexistente', fake), null);
});

test('Consulta Cadastro: lê IE, endereço com IBGE e regime; prefere a IE habilitada', async () => {
  const { parseRetConsCad, consCadEnvelope } = await import('../src/nfe/cadastro.ts');
  const xml = `<soap:Envelope xmlns:soap="http://www.w3.org/2003/05/soap-envelope"><soap:Body><nfeResultMsg xmlns="http://www.portalfiscal.inf.br/nfe/wsdl/CadConsultaCadastro4">
    <retConsCad versao="2.00" xmlns="http://www.portalfiscal.inf.br/nfe"><infCons><verAplic>SP_NFE</verAplic><cStat>111</cStat><xMotivo>Consulta cadastro com uma ocorrência</xMotivo><UF>SP</UF><CNPJ>11222333000181</CNPJ>
    <infCad><IE>111111111110</IE><CNPJ>11222333000181</CNPJ><UF>SP</UF><cSit>0</cSit><xNome>VELHA</xNome></infCad>
    <infCad><IE>123456789012</IE><CNPJ>11222333000181</CNPJ><UF>SP</UF><cSit>1</cSit><indCredNFe>1</indCredNFe><xNome>EMPRESA FICTICIA &amp; CIA LTDA</xNome><xFant>FICTICIA</xFant><xRegApur>SIMPLES NACIONAL</xRegApur><CNAE>4789004</CNAE>
    <ender><xLgr>RUA TESTE</xLgr><nro>100</nro><xBairro>CENTRO</xBairro><cMun>3550308</cMun><xMun>SAO PAULO</xMun><CEP>01001000</CEP></ender></infCad></infCons></retConsCad></nfeResultMsg></soap:Body></soap:Envelope>`;
  const r = parseRetConsCad(xml, 'SP', '11222333000181');
  assert.equal(r.cStat, '111');
  assert.equal(r.cadastro?.ie, '123456789012');
  assert.equal(r.cadastro?.razao, 'EMPRESA FICTICIA & CIA LTDA');
  assert.equal(r.cadastro?.regime, 'SIMPLES NACIONAL');
  assert.equal(r.cadastro?.cmun, 3550308);
  assert.equal(r.cadastro?.cep, '01001000');
  assert.equal(parseRetConsCad('<retConsCad><cStat>259</cStat><xMotivo>Rejeição: CNPJ não cadastrado</xMotivo></retConsCad>', 'SP', 'x').cadastro, null);
  const env = consCadEnvelope('SP', '11222333000181');
  assert.match(env, /<infCons><xServ>CONS-CAD<\/xServ><UF>SP<\/UF><CNPJ>11222333000181<\/CNPJ><\/infCons>/);
});

test('NF-e sai com o valor integral da venda; frete conforme a loja', () => {
  const source = src({ items: [
    { commercialSku: 'A-1', name: 'Item A', qty: 3, unitPrice: 0.35 },
    { commercialSku: 'B-2', name: 'Item B', qty: 1, unitPrice: 1 },
  ] });
  const integral = aplicarValorDaLoja(source, true);
  const nota = buildNFe({ emitter: emit, source: integral, fiscal: fiscalOk, ...base });
  assert.ok(nota.ok, nota.problems.join('; '));
  const inf = nota.nfe.NFe.infNFe;
  assert.equal(inf.total.ICMSTot.vProd, '2.05');
  assert.equal(inf.total.ICMSTot.vFrete, '10.00');
  assert.equal(inf.det[0].prod.vUnCom, '0.35');
  assert.equal(aplicarValorDaLoja(source, false).freight, 0);
  const shopee = src({ platform: 'shopee', freight: 0, discount: 5 });
  assert.equal(aplicarValorDaLoja(shopee, true).discount, 5);
  const venda = src({ platform: 'physical', directSale: { presence: 1, payment: '17' } });
  assert.equal(aplicarValorDaLoja(venda, false), venda);
});

test('nota com total zero é bloqueada (cupom ou moedas cobriram o pedido)', () => {
  const zero = src({ platform: 'shopee', items: [{ commercialSku: 'A-1', name: 'Item A', qty: 1, unitPrice: 60 }], freight: 0, discount: 60, paidTotal: 0 });
  for (const s of [zero, aplicarValorDaLoja(zero, true, 500)]) {
    const r = buildNFe({ emitter: emit, source: s, fiscal: [fiscalOk[0]], ...base });
    assert.equal(r.ok, false); assert.ok(r.problems.some(p => /Nota sem valor/.test(p)));
  }
  const parcial = buildNFe({ emitter: emit, source: { ...zero, discount: 59.99, paidTotal: 0.01 }, fiscal: [fiscalOk[0]], ...base });
  assert.ok(parcial.ok, parcial.problems.join('; '));
});

// Percentual por loja: removido em 09/12 e recolocado pelo dono em 10/12/2026.
test('configuração fiscal de lojas aceita percentual em Shopee/TikTok e volta ao integral', () => {
  const db = openDb(':memory:');
  try {
    const actor = { userId: 1, role: 'administrador', stationId: null };
    const e = saveEmitter(db, actor, emit)!;
    const insert = db.prepare("INSERT INTO shops(source,platform,external_id,name) VALUES ('test', ?, ?, ?)");
    insert.run('shopee', '1', 'Shopee');
    insert.run('amazon', '2', 'Amazon');
    insert.run('tiktok', '3', 'TikTok');
    saveShopFiscal(db, actor, 1, { emitter_id: e.id, valor_percentual_bps: 8750 });
    assert.equal(db.prepare('SELECT valor_percentual_bps v FROM shop_fiscal WHERE shop_id = 1').get()!.v, 8750);
    assert.throws(() => saveShopFiscal(db, actor, 2, { emitter_id: e.id, valor_percentual_bps: 8750 }), /percentual/);
    saveShopFiscal(db, actor, 3, { emitter_id: e.id, valor_percentual_bps: 8750 });
    assert.equal(db.prepare('SELECT valor_percentual_bps v FROM shop_fiscal WHERE shop_id = 3').get()!.v, 8750);
    assert.throws(() => saveShopFiscal(db, actor, 3, { emitter_id: e.id, valor_percentual_bps: 10001 }), /percentual/);
    assert.throws(() => saveShopFiscal(db, actor, 3, { emitter_id: e.id, valor_percentual_bps: 8750, emissao_ativa: true, emissao_automatica: true, confirmAuto: 'ATIVAR EMISSÃO AUTOMÁTICA' }), /100%/);
    assert.throws(() => saveShopFiscal(db, actor, 1, { emitter_id: e.id, valor_percentual_bps: 0 }), /percentual/);
    saveShopFiscal(db, actor, 1, { emitter_id: e.id, valor_percentual_bps: null });
    assert.equal(db.prepare('SELECT valor_percentual_bps v FROM shop_fiscal WHERE shop_id = 1').get()!.v, null);
  } finally { db.close(); }
});

// Bug 15/12/2026: a aba Loja Associada (emitterDetail) não trazia emissao_automatica — mostrava "Desligada" e o Editar
// abria com a caixa desmarcada, desligando a automação ao salvar de novo.
test('aba Loja Associada mostra a emissão automática ligada', () => {
  const db = openDb(':memory:');
  try {
    const actor = { userId: 1, role: 'administrador', stationId: null };
    const e = saveEmitter(db, actor, emit)!;
    db.prepare('UPDATE nfe_emitters SET ambiente = 1, active = 1 WHERE id = ?').run(e.id);
    db.prepare("INSERT INTO shops(source,platform,external_id,name) VALUES ('test','shopee','1','alfa')").run();
    saveShopFiscal(db, actor, 1, { emitter_id: e.id, emissao_ativa: true, emissao_automatica: true, confirmAuto: 'ATIVAR EMISSÃO AUTOMÁTICA', valor_percentual_bps: 500 });
    const loja = (emitterDetail(db, e.id) as any).lojas[0];
    assert.equal(loja.emissao_automatica, 1);
    assert.ok(loja.emissao_automatica_desde);
  } finally { db.close(); }
});

test('emissão automática no TikTok aceita percentual configurado e só pega pedidos novos a expedir', async () => {
  const db = openDb(':memory:');
  try {
    const actor = { userId: 1, role: 'administrador', stationId: null };
    db.prepare("INSERT INTO users(id, username, name, role, pass_hash, created_at) VALUES (1,'t','T','administrador','x','t')").run();
    const e = saveEmitter(db, actor, emit)!;
    db.prepare('UPDATE nfe_emitters SET ambiente = 1, active = 1 WHERE id = ?').run(e.id);
    db.prepare("INSERT INTO shops(id,source,platform,external_id,name) VALUES (1,'marketplaces','tiktok','1','Loja')").run();
    const liga = (bps: number | null) => saveShopFiscal(db, actor, 1, { emitter_id: e.id, emissao_ativa: true, emissao_automatica: true, confirmAuto: 'ATIVAR EMISSÃO AUTOMÁTICA', valor_percentual_bps: bps });
    liga(500);
    assert.equal(db.prepare('SELECT valor_percentual_bps v FROM shop_fiscal WHERE shop_id=1').get()!.v, 500);
    db.prepare("UPDATE shop_fiscal SET emissao_automatica_desde = '2026-12-28T00:00:00.000Z'").run();
    const cols = db.prepare('PRAGMA table_info(orders)').all() as any[];
    const pedido = (id: number, o: any = {}) => {
      const v: any = { id, source: 'marketplaces', platform: 'tiktok', shop_id: 1, external_id: 'tt:c:1:' + id, order_number: String(id), status: 'pronto', source_status: 'AWAITING_SHIPMENT', first_seen_at: '2026-12-28T10:00:00.000Z', ...o };
      for (const c of cols) if (c.notnull && c.dflt_value == null && !(c.name in v)) v[c.name] = /INT/i.test(c.type) ? 0 : 't';
      db.prepare(`INSERT INTO orders(${Object.keys(v)}) VALUES (${Object.keys(v).map(() => '?')})`).run(...Object.values(v) as any[]);
    };
    pedido(1); pedido(2, { first_seen_at: '2026-12-27T10:00:00.000Z' }); pedido(3, { status: 'expedido', source_status: 'IN_TRANSIT' }); pedido(4, { fulfill_external: 1 }); pedido(5, { status: 'cancelado', source_status: 'CANCELLED' });
    const fila = () => (db.prepare('SELECT order_id, status, last_error FROM nfe_auto_queue ORDER BY order_id').all() as any[]);
    await processAutomaticInvoices(db, {} as any, {} as any, '.');
    assert.deepEqual(fila().map(q => q.order_id), [1]);
    // Com percentual reduzido, pedidos elegíveis TikTok também entram na fila.
    pedido(6);
    db.prepare("UPDATE nfe_auto_queue SET updated_at = '2026-01-01T00:00:00.000Z'").run();
    await processAutomaticInvoices(db, {} as any, {} as any, '.');
    assert.deepEqual(fila().map(q => [q.order_id, q.status]), [[1, 'bloqueada'], [6, 'pendente']]);
    assert.doesNotMatch(fila().find(q => q.order_id === 6)!.last_error, /condições/);
    assert.equal((db.prepare('SELECT count(*) n FROM nfe_documents').get() as any).n, 0);
  } finally { db.close(); }
});

test('emissão automática na Shopee pega "pronto para envio" e não emite depois de organizado', async () => {
  const db = openDb(':memory:');
  try {
    const actor = { userId: 1, role: 'administrador', stationId: null };
    db.prepare("INSERT INTO users(id, username, name, role, pass_hash, created_at) VALUES (1,'t','T','administrador','x','t')").run();
    const e = saveEmitter(db, actor, emit)!;
    db.prepare('UPDATE nfe_emitters SET ambiente = 1, active = 1 WHERE id = ?').run(e.id);
    db.prepare("INSERT INTO shops(id,source,platform,external_id,name) VALUES (1,'marketplaces','shopee','1','Loja')").run();
    saveShopFiscal(db, actor, 1, { emitter_id: e.id, emissao_ativa: true, emissao_automatica: true, confirmAuto: 'ATIVAR EMISSÃO AUTOMÁTICA' });
    db.prepare("UPDATE shop_fiscal SET emissao_automatica_desde = '2026-12-28T00:00:00.000Z'").run();
    const cols = db.prepare('PRAGMA table_info(orders)').all() as any[];
    const pedido = (id: number, source_status: string, o: any = {}) => {
      const v: any = { id, source: 'marketplaces', platform: 'shopee', shop_id: 1, external_id: 'sp:Loja:' + id, order_number: String(id), status: 'pronto', source_status, first_seen_at: '2026-12-28T10:00:00.000Z', ...o };
      for (const c of cols) if (c.notnull && c.dflt_value == null && !(c.name in v)) v[c.name] = /INT/i.test(c.type) ? 0 : 't';
      db.prepare(`INSERT INTO orders(${Object.keys(v)}) VALUES (${Object.keys(v).map(() => '?')})`).run(...Object.values(v) as any[]);
    };
    pedido(1, 'READY_TO_SHIP'); pedido(2, 'INVOICE_PENDING', { status: 'fora_escopo' }); pedido(3, 'PROCESSED');
    pedido(4, 'READY_TO_SHIP', { first_seen_at: '2026-12-27T10:00:00.000Z' }); pedido(5, 'READY_TO_SHIP', { fulfill_external: 1 }); pedido(6, 'CANCELLED', { status: 'cancelado' });
    const fila = () => db.prepare('SELECT order_id, status, last_error FROM nfe_auto_queue ORDER BY order_id').all() as any[];
    await processAutomaticInvoices(db, {} as any, {} as any, '.');
    assert.deepEqual(fila().map(q => q.order_id), [1, 2]);
    // organizado enquanto esperava na fila: trava com o motivo, sem nota
    db.prepare("UPDATE orders SET source_status = 'PROCESSED' WHERE id = 1").run();
    db.prepare("UPDATE nfe_auto_queue SET updated_at = '2026-01-01T00:00:00.000Z' WHERE order_id = 1").run();
    await processAutomaticInvoices(db, {} as any, {} as any, '.');
    assert.equal(fila()[0].status, 'bloqueada'); assert.match(fila()[0].last_error, /já foi organizado/);
    // organizado na Shopee, mas o Checkout ainda não sincronizou: vale a situação lida na hora
    db.prepare("UPDATE orders SET source_status = 'READY_TO_SHIP' WHERE id = 1").run();
    db.prepare("UPDATE nfe_auto_queue SET status = 'pendente', updated_at = '2026-01-01T00:00:00.000Z' WHERE order_id = 1").run();
    const prov: any = { broker: { account: () => ({ name: 'Loja' }) }, sp: { call: async () => ({ order_list: [{ order_sn: '1', order_status: 'PROCESSED', item_list: [], total_amount: 0 }] }) } };
    await processAutomaticInvoices(db, {} as any, prov, '.');
    assert.match(fila()[0].last_error, /já foi organizado/);
    // saiu da lista porque foi cancelado: o motivo é o cancelamento, não "já organizado"
    db.prepare("UPDATE orders SET source_status = 'saiu da lista da fonte', status = 'fora_escopo' WHERE id = 1").run();
    db.prepare("UPDATE nfe_auto_queue SET status = 'pendente', updated_at = '2026-01-01T00:00:00.000Z' WHERE order_id = 1").run();
    prov.sp.call = async () => ({ order_list: [{ order_sn: '1', order_status: 'CANCELLED', item_list: [], total_amount: 0 }] });
    await processAutomaticInvoices(db, {} as any, prov, '.');
    assert.match(fila()[0].last_error, /cancelado na Shopee/);
    assert.equal((db.prepare('SELECT count(*) n FROM nfe_documents').get() as any).n, 0);
  } finally { db.close(); }
  assert.ok(falhaPassageira(undefined, 'Não consegui consultar o Bling (HTTP 429).'));
  assert.ok(!falhaPassageira(400, 'Este pedido já tem nota no marketplace: NF 1.'));
});

test('openssl é achado no Git mesmo fora do PATH (servidor aberto pelo atalho)', () => {
  const git = 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe';
  const env: any = { PATH: 'C:\\Windows\\System32', ProgramFiles: 'C:\\Program Files' };
  assert.equal(garantirOpenssl(env, (f: string) => f === git, () => true), git);
  const env2: any = { PATH: '', ProgramFiles: 'C:\\Program Files' }; const ming = 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe';
  assert.equal(garantirOpenssl(env2, (f: string) => f === git || f === ming, (f: string) => f === ming), ming, 'prefere o openssl com provider legacy');
  assert.equal(env.OPENSSL_BIN, git);
  if (process.platform === 'win32') assert.throws(() => garantirOpenssl({ PATH: '' }, () => false, () => false), /openssl/);
});
test('consulta: resposta 217 (não consta na SEFAZ) lançada pela biblioteca é reconhecida', () => {
  assert.ok(naoConsta('NFE_ConsultaProtocolo: Rejeição: NF-e não consta na base de dados da SEFAZ'));
  assert.ok(!naoConsta('NFE_ConsultaProtocolo: Rejeição: Certificado revogado'));
});

test('NF-e: valor de kit que não divide exato usa mais casas no unitário e fecha com o total do item', () => {
  const r = buildNFe({ emitter: emit, source: src({ items: [{ commercialSku: 'A-1', name: 'A', qty: 3, unitPrice: 0.4 / 3 }, { commercialSku: 'B-2', name: 'B', qty: 4, unitPrice: 0.95 / 4 }], freight: 0, paidTotal: 1.35 }), fiscal: fiscalOk, ...base });
  assert.equal(r.ok, true, r.problems.join('; ')); if (!r.ok) return;
  const det: any[] = r.nfe.NFe.infNFe.det as any;
  assert.deepEqual(det.map(d => [d.prod.vUnCom, d.prod.vProd]), [['0.1333333333', '0.40'], ['0.2375000000', '0.95']]);
  assert.equal((r.nfe.NFe.infNFe as any).total.ICMSTot.vNF, '1.35');
});
