import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { createHash } from 'node:crypto';
import { importarNotas, lerNotaAutorizada } from '../src/nfe/importar.ts';
import { importarPlanilha, resumoExternas, situacaoExterna } from '../src/nfe/externas.ts';
import { listShopFiscal, setNextNumber, vendaVigente, saveEmitter, listDocuments, listarParaDevolucao, previewDevolucoes, emitirDevolucoes } from '../src/nfe/emissao.ts';
import { montarDevolucao } from '../src/nfe/devolucao.ts';
import { requestMarketplaceDelivery, marketplaceDelivery, deliverMarketplace } from '../src/nfe/marketplace.ts';
import { TABS, orderCounts } from '../src/domain/orders-view.ts';
import type { Actor } from '../src/domain/errors.ts';

const key = '35261199888777000100551600000123451123443217';
const actor: Actor = { userId: 1, role: 'administrador', stationId: null };
const regra = { dev_nat_op: 'Devolucao de venda', dev_cfop_dentro: 1202, dev_cfop_fora: 2202, dev_csosn: 900, dev_cst_pis: '49', dev_cst_cofins: '07' };
const venda = () => ({ infNFe: {
  ide: { cUF: 35, cNF: '12345678', natOp: 'Venda', mod: 55, serie: '1', nNF: 7, dhEmi: '2026-12-01T09:30:00-03:00', tpNF: 1, idDest: 2, tpAmb: 2, finNFe: 1, indFinal: 1, indPres: 2, indIntermed: 1, procEmi: 0, verProc: 'Checkout' },
  emit: { CNPJCPF: '99888777000100' }, dest: { CNPJCPF: '12345678909', enderDest: { UF: 'RJ' } },
  det: [{ prod: { cProd: 'A', CFOP: 6102, qCom: 2, vUnCom: '50.00', vProd: '100.00', vFrete: '10.00' }, imposto: { ICMS: { ICMSSN102: { orig: 1, CSOSN: 102 } }, PIS: { PISNT: { CST: '07' } }, COFINS: { COFINSNT: { CST: '07' } } } }],
  total: { ICMSTot: { vProd: '100.00', vFrete: '10.00', vNF: '110.00' } }, transp: { modFrete: 0 },
  pag: { detPag: { indPag: 0, tPag: '99', vPag: '110.00' } }, infIntermed: { CNPJ: '03007331000141', idCadIntTran: 'LOJA' }, infAdic: { infCpl: 'Pedido Mercado Livre 9876' },
} });
const entrada = { numero: 8, cNF: '87654321', dhEmi: '2026-12-11T10:00:00-03:00', serie: 1, ambiente: 2, idLote: 2, refChave: key, refNumero: 7, refSerie: 1 };

test('devolução copia itens e valores da venda, referencia a chave e vira entrada sem pagamento', () => {
  const r = montarDevolucao(venda(), { ...regra, crt: 1, uf: 'SP' }, entrada);
  assert.equal(r.ok, true);
  if (!r.ok) return;
  const inf: any = r.nfe.NFe.infNFe;
  assert.equal(inf.ide.tpNF, 0); assert.equal(inf.ide.finNFe, 4); assert.equal(inf.ide.nNF, 8); assert.equal(inf.ide.natOp, 'Devolucao de venda');
  assert.deepEqual(inf.ide.NFref, [{ refNFe: key }]);
  assert.equal(inf.det[0].prod.CFOP, 2202, 'idDest 2 usa o CFOP de fora do estado');
  assert.equal(inf.det[0].prod.vProd, '100.00'); assert.equal(inf.det[0].prod.qCom, 2);
  assert.deepEqual(inf.det[0].imposto.ICMS, { ICMSSN900: { orig: 1, CSOSN: 900 } });
  assert.equal(inf.det[0].imposto.PIS.PISOutr.CST, '49');
  assert.equal(inf.total.ICMSTot.vNF, '110.00'); assert.equal(r.vNF, 110);
  assert.deepEqual(inf.pag, { detPag: { tPag: '90', vPag: '0.00' } });
  assert.match(inf.infAdic.infCpl, /Devolucao da NF-e 7 serie 1, chave 3526/);
  assert.equal(inf.infIntermed.CNPJ, '03007331000141');
});

test('devolução sem a regra do contador não é montada', () => {
  const r = montarDevolucao(venda(), { crt: 1, uf: 'SP' }, entrada);
  assert.equal(r.ok, false);
  assert.ok(r.problems.some(p => /CFOP da devolução/.test(p)));
  assert.ok(r.problems.some(p => /CSOSN da devolução/.test(p)));
});

function setup(comRegra: boolean, ambiente = 2) {
  const dir = mkdtempSync(join(tmpdir(), 'ezoo-dev-test-'));
  const db = openDb(join(dir, 'test.db'));
  db.prepare("INSERT INTO users(id, username, name, role, pass_hash, created_at) VALUES (1,'teste','Teste','administrador','x','2026-01-01')").run();
  const e = saveEmitter(db, actor, { cnpj: '99888777000100', razao: 'Empresa teste', ie: '123456789012', crt: 1,
    uf: 'SP', cmun: 3512308, xmun: 'Campinas', lgr: 'Rua Teste', nro: '1', bairro: 'Centro', cep: '13010000', ...(comRegra ? regra : {}) })!;
  db.prepare('UPDATE nfe_emitters SET ambiente = ? WHERE id = ?').run(ambiente, Number(e.id));
  db.prepare("INSERT INTO shops(id, source, platform, external_id, name) VALUES (1, 'marketplaces', 'mercado', '1', 'Loja teste')").run();
  db.prepare(`INSERT INTO orders(id, source, shop_id, external_id, order_number, platform, status, source_status, content_hash, synced_at)
    VALUES (1, 'marketplaces', 1, 'ml:Loja teste:42', '9876', 'mercado', 'pronto', 'ready_to_ship', 'abc', '2026-01-01')`).run();
  const file = join(dir, key + '.json');
  writeFileSync(file, JSON.stringify({ NFe: venda(), protNFe: { infProt: { chNFe: key, cStat: '100' } } }));
  db.prepare(`INSERT INTO nfe_documents(id, order_id, emitter_id, ambiente, serie, numero, chave, c_nf, status, valor_total, xml_file, created_at, updated_at)
    VALUES (1, 1, ?, ?, 1, 7, ?, '12345678', 'autorizada', 110, ?, '2026-12-01', '2026-12-01')`).run(Number(e.id), ambiente, key, file);
  const devolucao = (id: number, status: string, numero = 8) => db.prepare(`INSERT INTO nfe_documents(id, order_id, emitter_id, ambiente, serie, numero, chave, c_nf, status, valor_total,
    finalidade, ref_document_id, ref_chave, created_at, updated_at) VALUES (?, 1, ?, ?, 1, ?, ?, '1', ?, 110, 'devolucao', 1, ?, '2026-12-11', '2026-12-11')`)
    .run(id, Number(e.id), ambiente, numero, key.slice(0, 43) + String(id), status, key);
  return { db, devolucao, close: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('prévia bloqueia sem regra e libera com regra; devolvida não pode ser devolvida de novo', () => {
  const sem = setup(false);
  try { const [p] = previewDevolucoes(sem.db, actor, [1]); assert.equal(p.ok, false); assert.ok(p.problems.some(x => /Devolução/.test(x))); }
  finally { sem.close(); }
  const env = setup(true);
  try {
    assert.equal(previewDevolucoes(env.db, actor, [1])[0].ok, true);
    assert.throws(() => previewDevolucoes(env.db, { ...actor, role: 'supervisor' }, [1]));
    env.devolucao(2, 'autorizada');
    const [p] = previewDevolucoes(env.db, actor, [1]);
    assert.equal(p.ok, false); assert.match(p.problems.join(' '), /Já devolvida pela NF-e 8/);
    assert.equal(previewDevolucoes(env.db, actor, [2])[0].ok, false, 'devolução não se devolve');
    assert.throws(() => env.devolucao(3, 'processando', 9), /UNIQUE/, 'uma devolução viva por nota de venda');
    const lista = listDocuments(env.db);
    assert.equal(lista.find(n => n.id === 1)!.devolvidaPor, 8);
    assert.equal(lista.find(n => n.id === 2)!.finalidade, 'devolucao');
    assert.equal(lista.find(n => n.id === 2)!.refNumero, 7);
  } finally { env.close(); }
});

test('aba Devoluções: acha vários pedidos de uma vez, em qualquer data, e mostra o que já foi devolvido', () => {
  const env = setup(true);
  try {
    const p = { de: '2026-12-25', ate: '2026-12-28' };
    assert.equal(listarParaDevolucao(env.db, p).notas.length, 0, 'fora do período');
    assert.equal(listarParaDevolucao(env.db, { de: '2026-11-01', ate: '2026-12-28' }).notas.length, 1);
    for (const n of ['9876', '7', key]) assert.deepEqual(listarParaDevolucao(env.db, { ...p, numeros: [n, ' ', 'NAO-EXISTE', n] }).naoAchados, ['NAO-EXISTE'], n);
    const ver = () => listarParaDevolucao(env.db, { numeros: ['9876'] }).notas;
    assert.equal(ver()[0].devolucao, null);
    env.devolucao(2, 'rejeitada'); assert.equal(ver()[0].devolucao!.status, 'rejeitada');
    env.devolucao(3, 'autorizada', 9); const r = ver(); assert.equal(r.length, 1); assert.deepEqual([r[0].id, r[0].devolucao!.numero], [1, 9]);
    assert.throws(() => listarParaDevolucao(env.db, { numeros: Array.from({ length: 301 }, (_, i) => 'x' + i) }), /300/);
  } finally { env.close(); }
});

test('devolução não ocupa o lugar da nota de venda nem vai para o marketplace', async () => {
  const env = setup(true, 1);
  try {
    env.devolucao(2, 'processando');
    requestMarketplaceDelivery(env.db, 2);
    assert.equal(marketplaceDelivery(env.db, 2), undefined);
    env.db.prepare("UPDATE nfe_documents SET status = 'autorizada' WHERE id = 2").run();
    await assert.rejects(deliverMarketplace(env.db, {} as any, '', actor, 2), /NF-e de produção autorizada/);
    // pedido com venda já enviada ao marketplace e devolução autorizada: não volta para "NF-e pendentes"
    env.db.prepare("INSERT INTO nfe_marketplace_delivery(document_id, status, updated_at) VALUES (1, 'enviado', '2026-12-01')").run();
    env.db.prepare("INSERT INTO packages(order_id, volume_no, volume_total, check_status, print_status) VALUES (1, 1, 1, 'pendente', 'nenhum')").run();
    const n = (env.db.prepare(`SELECT count(*) n FROM packages p JOIN orders o ON o.id = p.order_id WHERE ${TABS.nfe_pendentes.where}`).get() as any).n;
    assert.equal(n, 0);
  } finally { env.close(); }
});

test('emissão em lote exige a mesma quantidade da prévia e DEVOLVER em produção', async () => {
  const env = setup(true, 1);
  try {
    await assert.rejects(emitirDevolucoes(env.db, {} as any, '', actor, [1], { quantidade: 2, producao: 'DEVOLVER' }), /lista mudou/);
    await assert.rejects(emitirDevolucoes(env.db, {} as any, '', actor, [1], { quantidade: 1, producao: 'sim' }), /DEVOLVER/);
  } finally { env.close(); }
});

// ---------- importação do XML de outro sistema (dados fictícios)
const cpfFicticio = '12345678909';
function xmlVenda(o: { numero?: number; serie?: number; cnpj?: string; ide?: Record<string, string>; vICMS?: string; semProt?: boolean; adultera?: boolean; cStat?: string } = {}) {
  const cnpj = o.cnpj ?? '99888777000100', serie = o.serie ?? 35, numero = o.numero ?? 501;
  const chave = `352612${cnpj}55${String(serie).padStart(3, '0')}${String(numero).padStart(9, '0')}1123456780`;
  const ide = { cUF: '35', cNF: '12345678', natOp: 'Venda de mercadorias', mod: '55', serie: String(serie), nNF: String(numero), dhEmi: '2026-10-05T08:58:55-03:00', dhSaiEnt: '2026-10-05T08:58:55-03:00',
    tpNF: '1', idDest: '2', cMunFG: '3512308', tpImp: '1', tpEmis: '1', cDV: '0', tpAmb: '1', finNFe: '1', indFinal: '1', indPres: '2', indIntermed: '1', procEmi: '0', verProc: 'Outro ERP', ...o.ide };
  const tags = (x: Record<string, string>) => Object.entries(x).map(([k, v]) => `<${k}>${v}</${k}>`).join('');
  const item = (n: number) => `<det nItem="${n}"><prod><cProd>A${n}</cProd><cEAN>SEM GTIN</cEAN><xProd>Ração &amp; areia ${n}</xProd><NCM>11062000</NCM><CFOP>6108</CFOP><uCom>UN</uCom><qCom>2</qCom><vUnCom>25.00</vUnCom><vProd>50.00</vProd><cEANTrib>SEM GTIN</cEANTrib><uTrib>UN</uTrib><qTrib>2</qTrib><vUnTrib>25.00</vUnTrib><indTot>1</indTot><xPed>UP8TESTE</xPed></prod><imposto><vTotTrib>1.13</vTotTrib><ICMS><ICMSSN102><orig>1</orig><CSOSN>102</CSOSN></ICMSSN102></ICMS><IPI><cEnq>999</cEnq><IPITrib><CST>99</CST><vBC>0.00</vBC><pIPI>0.00</pIPI><vIPI>0.00</vIPI></IPITrib></IPI><PIS><PISOutr><CST>99</CST><vBC>0.00</vBC><pPIS>0.00</pPIS><vPIS>0.00</vPIS></PISOutr></PIS><COFINS><COFINSOutr><CST>99</CST><vBC>0.00</vBC><pCOFINS>0.00</pCOFINS><vCOFINS>0.00</vCOFINS></COFINSOutr></COFINS></imposto><infAdProd>g_1</infAdProd></det>`;
  const end = '<xLgr>Rua Teste</xLgr><nro>1</nro><xBairro>Centro</xBairro>';
  const inf = `<infNFe xmlns="http://www.portalfiscal.inf.br/nfe" Id="NFe${chave}" versao="4.00"><ide>${tags(ide)}</ide><emit><CNPJ>${cnpj}</CNPJ><xNome>Empresa teste</xNome><enderEmit>${end}<cMun>3512308</cMun><xMun>Campinas</xMun><UF>SP</UF><CEP>13010000</CEP><cPais>1058</cPais><xPais>Brasil</xPais></enderEmit><IE>123456789012</IE><CRT>1</CRT></emit><dest><CPF>${cpfFicticio}</CPF><xNome>Comprador Ficticio</xNome><enderDest>${end}<cMun>3304557</cMun><xMun>Rio de Janeiro</xMun><UF>RJ</UF><CEP>20000000</CEP><cPais>1058</cPais><xPais>Brasil</xPais></enderDest><indIEDest>9</indIEDest></dest><autXML><CNPJ>99888777000100</CNPJ></autXML>${item(1)}${item(2)}<total><ICMSTot><vBC>0.00</vBC><vICMS>${o.vICMS ?? '0.00'}</vICMS><vICMSDeson>0.00</vICMSDeson><vFCP>0.00</vFCP><vBCST>0.00</vBCST><vST>0.00</vST><vFCPST>0.00</vFCPST><vFCPSTRet>0.00</vFCPSTRet><vProd>100.00</vProd><vFrete>0.00</vFrete><vSeg>0.00</vSeg><vDesc>0.00</vDesc><vII>0.00</vII><vIPI>0.00</vIPI><vIPIDevol>0.00</vIPIDevol><vPIS>0.00</vPIS><vCOFINS>0.00</vCOFINS><vOutro>0.00</vOutro><vNF>100.00</vNF><vTotTrib>2.26</vTotTrib></ICMSTot></total><transp><modFrete>2</modFrete><transporta></transporta><vol><qVol>1</qVol></vol></transp><pag><detPag><indPag>0</indPag><tPag>99</tPag><xPag>Cartao</xPag><vPag>100.00</vPag></detPag></pag><infIntermed><CNPJ>35635824000112</CNPJ><idCadIntTran>Loja X</idCadIntTran></infIntermed><infAdic><infCpl>Obs</infCpl></infAdic><infRespTec><CNPJ>99888777000100</CNPJ><xContato>Outro ERP</xContato><email>a@b.com</email><fone>9000000071</fone></infRespTec></infNFe>`;
  // `inf` já está na forma canônica: a soma é calculada sem passar pelo código testado
  const soma = createHash('sha1').update(inf).digest('base64');
  const corpo = o.adultera ? inf.replace('<vNF>100.00', '<vNF>900.00') : inf;
  return { chave, xml: `<?xml version="1.0" encoding="UTF-8"?><nfeProc versao="4.00" xmlns="http://www.portalfiscal.inf.br/nfe"><NFe xmlns="http://www.portalfiscal.inf.br/nfe">${corpo.replace('<transporta></transporta>', '<transporta/>')}</NFe>${o.semProt ? '' : `<protNFe versao="4.00"><infProt><tpAmb>1</tpAmb><verAplic>X</verAplic><chNFe>${chave}</chNFe><dhRecbto>2026-10-05T08:59:05-03:00</dhRecbto><nProt>135260000000001</nProt><digVal>${soma}</digVal><cStat>${o.cStat ?? '100'}</cStat><xMotivo>Autorizado o uso da NF-e</xMotivo></infProt></protNFe>`}</nfeProc>` };
}

test('importar XML: entra só para devolução, sem aparecer em Pedidos, Notas emitidas nem mexer na numeração', () => {
  const env = setup(true, 1); const dir = mkdtempSync(join(tmpdir(), 'ezoo-imp-'));
  try {
    const n = xmlVenda();
    const imp = (...xs: string[]) => importarNotas(env.db, dir, { ...actor, role: 'supervisor' }, xs.map((xml, i) => ({ nome: `${i}.xml`, xml })));
    const [r] = imp(n.xml) as any[];
    assert.deepEqual([r.ok, r.jaExistia, r.numero, r.valor, r.erro], [true, false, 501, 100, undefined]);
    assert.equal((imp(n.xml)[0] as any).jaExistia, true);
    const { notas } = listarParaDevolucao(env.db, { numeros: [n.chave] });
    assert.equal(notas.length, 1); assert.equal(notas[0].importada, true); assert.equal(notas[0].loja, 'Shopee Loja X'); assert.equal(notas[0].pedido, 'UP8TESTE');
    assert.equal(notas[0].emitidaEm, '2026-10-05T11:58:55.000Z', 'filtra pela data da nota');
    assert.equal(previewDevolucoes(env.db, actor, [notas[0].id])[0].ok, true);
    assert.ok(!listDocuments(env.db).some(d => d.id === notas[0].id));
    assert.ok(!listShopFiscal(env.db).some((s: any) => s.platform === 'importada'));
    assert.ok(!JSON.stringify(orderCounts(env.db, {})).includes('importada'));
    const e = env.db.prepare('SELECT id FROM nfe_emitters').get() as any;
    assert.equal(setNextNumber(env.db, actor, e.id, 1, 20).ok, true, 'o número 501 de outra série não empurra a numeração');
    assert.throws(() => importarNotas(env.db, dir, { ...actor, role: 'operador' }, [{ nome: 'a', xml: n.xml }]));
  } finally { env.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('importar XML: recusa o que não pode ser devolvido e segue com os outros arquivos', () => {
  const env = setup(true, 1); const dir = mkdtempSync(join(tmpdir(), 'ezoo-imp-'));
  try {
    const casos: [string, RegExp][] = [
      ['não é xml', /XML/], ['<html><body/></html>', /Não é o XML/], ['<!DOCTYPE x><nfeProc/>', /não aceito/],
      ['<procEventoNFe xmlns="http://www.portalfiscal.inf.br/nfe"/>', /evento/],
      [xmlVenda({ semProt: true }).xml, /protocolo/], [xmlVenda({ adultera: true }).xml, /alterado/], [xmlVenda({ cStat: '110' }).xml, /não está autorizada/],
      [xmlVenda({ cnpj: '11222333000181' }).xml, /não está cadastrada/], [xmlVenda({ ide: { tpAmb: '2' } }).xml, /homologação/],
      [xmlVenda({ ide: { finNFe: '4', tpNF: '0' } }).xml, /Só nota de venda/], [xmlVenda({ serie: 1, numero: 900 }).xml, /ainda não foi usado/], [xmlVenda({ serie: 1, numero: 7 }).xml, /já tem outra nota/],
    ];
    const res = importarNotas(env.db, dir, actor, [...casos.map(([xml]) => ({ nome: 'x', xml })), { nome: 'boa', xml: xmlVenda({ numero: 502 }).xml }]) as any[];
    casos.forEach(([, re], i) => { assert.equal(res[i].ok, false); assert.match(res[i].erro, re); });
    assert.equal(res.at(-1).ok, true);
    assert.equal((env.db.prepare("SELECT count(*) n FROM orders WHERE source = 'nfe_importada'").get() as any).n, 1);
  } finally { env.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('importar XML: cancelamento homologado tira a nota importada da lista e não mexe em nota do Checkout', () => {
  const env = setup(true, 1); const dir = mkdtempSync(join(tmpdir(), 'ezoo-imp-'));
  const canc = (ch: string, cStat = '135') => `<procEventoNFe versao="1.00" xmlns="http://www.portalfiscal.inf.br/nfe"><evento versao="1.00"><infEvento Id="ID1"><chNFe>${ch}</chNFe><tpEvento>110111</tpEvento></infEvento></evento><retEvento versao="1.00"><infEvento><cStat>${cStat}</cStat><chNFe>${ch}</chNFe><tpEvento>110111</tpEvento></infEvento></retEvento></procEventoNFe>`;
  try {
    const n = xmlVenda(); const imp = (...xs: string[]) => importarNotas(env.db, dir, actor, xs.map(xml => ({ nome: 'x', xml }))) as any[];
    assert.match(imp(n.xml, canc(n.chave, '573'))[1].erro, /não homologado/);
    assert.equal(listarParaDevolucao(env.db, { numeros: [n.chave] }).notas.length, 1);
    assert.equal(imp(canc(n.chave))[0].cancelada, true);
    assert.equal(listarParaDevolucao(env.db, { numeros: [n.chave] }).notas.length, 0);
    assert.match(imp(canc(key))[0].erro, /não foi importada/);
    assert.equal((env.db.prepare('SELECT status FROM nfe_documents WHERE id = 1').get() as any).status, 'autorizada');
  } finally { env.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('planilha de notas: marca venda já devolvida, cancelada e ambígua, em qualquer ordem, sem criar nota', () => {
  const env = setup(true, 1); const dir = mkdtempSync(join(tmpdir(), 'ezoo-imp-'));
  try {
    const v = xmlVenda(); const cnpj = v.chave.slice(6, 20); const serie = Number(v.chave.slice(22, 25)); const nn = Number(v.chave.slice(25, 34));
    const lin = (numero: number, o: any = {}) => { const chave = o.chave ?? v.chave.slice(0, 25) + String(numero).padStart(9, '0') + v.chave.slice(34);
      return { chave, cnpj, serie: String(serie), numero: String(numero), tipo: 'normal', estado: 'Emitido', pedido: 'PLAT1', pedidoUp: 'UP1', loja: 'Loja', valor: '100.0', data: '2026-10-05 10:00:00', ...o }; };
    const docs = () => (env.db.prepare('SELECT count(*) n FROM nfe_documents').get() as any).n; const antes = docs();
    assert.throws(() => importarPlanilha(env.db, { ...actor, role: 'operador' } as any, [lin(nn)]));
    const r = importarPlanilha(env.db, actor, [lin(nn, { chave: v.chave }), lin(nn + 1, { cnpj: '1' }), lin(nn + 2, { estado: 'Rejeitado' })]);
    assert.equal(r.gravadas, 1); assert.equal(Object.values(r.recusadas).reduce((a, b) => a + b, 0), 2); assert.equal(docs(), antes);
    assert.equal(situacaoExterna(env.db, v.chave)!.situacao, 'livre');
    assert.equal(resumoExternas(env.db, [v.chave]).semXml, 1);
    assert.equal(listarParaDevolucao(env.db, { numeros: ['PLAT1'] }).semXml.length, 1);
    importarNotas(env.db, dir, actor, [{ nome: 'x', xml: v.xml }]);
    const achada = listarParaDevolucao(env.db, { numeros: ['PLAT1'] }); assert.equal(achada.notas[0].pedido, 'PLAT1'); assert.equal(achada.notas[0].bloqueio, null); assert.equal(achada.semXml.length, 0);
    importarPlanilha(env.db, actor, [lin(nn + 5, { tipo: 'return', valor: '-100.0' })]); // devolução em outra planilha
    importarPlanilha(env.db, actor, [lin(nn, { chave: v.chave })]); // repetir não muda
    assert.equal(situacaoExterna(env.db, v.chave)!.situacao, 'devolvida');
    const pv = previewDevolucoes(env.db, actor, [achada.notas[0].id])[0]; assert.equal(pv.ok, false); assert.match(pv.problems.join(' '), new RegExp(`Já devolvida em outro sistema pela NF-e ${nn + 5}`));
    importarPlanilha(env.db, actor, [lin(nn + 6)]); assert.equal(situacaoExterna(env.db, v.chave)!.situacao, 'conferir'); // 2 vendas iguais, 1 devolução
    importarPlanilha(env.db, actor, [lin(nn + 5, { tipo: 'return', valor: '-100.0', estado: 'Cancelado' })]); assert.equal(situacaoExterna(env.db, v.chave)!.situacao, 'livre');
    importarPlanilha(env.db, actor, [lin(nn, { chave: v.chave, estado: 'Cancelado' })]); assert.equal(situacaoExterna(env.db, v.chave)!.situacao, 'cancelada');
  } finally { env.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('devolução de nota importada gera XML aceito pelo leiaute oficial da NF-e', async () => {
  const n = xmlVenda(); const { infNFe } = lerNotaAutorizada(n.xml);
  const monta = (inf: any, r: any = regra) => montarDevolucao({ infNFe: inf }, { ...r, crt: 1, uf: 'SP' }, { ...entrada, ambiente: 1, refChave: n.chave, refNumero: 501, refSerie: 35 });
  const { NFEAutorizacaoService } = await import('@treeunfe/nfe') as any; const { XmlBuilder, ValidarXml } = await import('@treeunfe/shared') as any;
  const b64 = 'QUJD'; const alg = (t: string, a: string) => `<${t} Algorithm="${a}"/>`; const W = 'http://www.w3.org/2000/09/xmldsig#', C = 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315';
  for (const dev_csosn of [900, 102]) {
    const r = monta(infNFe, { ...regra, dev_csosn }); assert.equal(r.ok, true); if (!r.ok) return;
    const inf: any = r.nfe.NFe.infNFe;
    assert.equal(inf.emit.CNPJCPF, '99888777000100'); assert.equal(inf.det.length, 2); assert.equal(inf.infRespTec, undefined); assert.equal(r.vNF, 100);
    const xb = new XmlBuilder({}); // assinatura de mentira, só para o leiaute
    xb.assinarXML = (x: string) => x.replace('</NFe>', `<Signature xmlns="${W}"><SignedInfo>${alg('CanonicalizationMethod', C)}${alg('SignatureMethod', W + 'rsa-sha1')}<Reference URI="#${x.match(/Id="([^"]+)"/)![1]}"><Transforms>${alg('Transform', W + 'enveloped-signature')}${alg('Transform', C)}</Transforms>${alg('DigestMethod', W + 'sha1')}<DigestValue>${'A'.repeat(27)}=</DigestValue></Reference></SignedInfo><SignatureValue>${b64}</SignatureValue><KeyInfo><X509Data><X509Certificate>${b64}</X509Certificate></X509Data></KeyInfo></Signature></NFe>`);
    const { Utility } = await import('@treeunfe/shared') as any;
    const s = new NFEAutorizacaoService({ getConfig: () => ({ ambiente: 1 }) }, new Utility({ getConfig: () => ({}) }), xb, {}, {}, {});
    const xml = s.gerarXmlNFeAutorizacao(structuredClone(r.nfe));
    assert.match(xml, /<emit><CNPJ>99888777000100<\/CNPJ>/); assert.match(xml, new RegExp(`<refNFe>${n.chave}</refNFe>`));
    const v = await new ValidarXml('validateSchemaJsBased').Exec(xml, 'NFEAutorizacao').catch((e: any) => e);
    assert.equal(v.success, true, v.message);
  }
  const comIcms = monta(lerNotaAutorizada(xmlVenda({ vICMS: '18.00' }).xml).infNFe);
  assert.equal(comIcms.ok, false); assert.match(comIcms.problems.join(), /imposto destacado/);
});

test('situação da venda na SEFAZ: só segue com resposta clara de autorizada', () => {
  assert.equal(vendaVigente({ cStat: '100', protNFe: {} }), 'vigente');
  assert.equal(vendaVigente({ cStat: '101', protNFe: { infProt: { cStat: '100' } } }), 'cancelada');
  assert.equal(vendaVigente({ cStat: '100', procEventoNFe: { evento: { infEvento: { tpEvento: '110111' } } } }), 'cancelada');
  for (const r of [null, {}, { cStat: '108' }]) assert.equal(vendaVigente(r), 'indefinida');
});
