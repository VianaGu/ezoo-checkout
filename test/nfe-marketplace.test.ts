import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { saveEmitter, saveShopFiscal, listDocuments } from '../src/nfe/emissao.ts';
import { deliverMarketplace, marketplaceDelivery, requestMarketplaceDelivery, sendWaitingShopee, confirmarEntregas, limparRevisao, limparCancelados } from '../src/nfe/marketplace.ts';
import { HttpError } from '../src/channels/http.ts';
import { ProviderUnavailableError } from '../src/providers/types.ts';
import { processAutomaticInvoices } from '../src/nfe/automatico.ts';
import { fetchFiscalSource } from '../src/nfe/fonte.ts';
import type { Actor } from '../src/domain/errors.ts';

const key = '35261199888777000100551600000123451123443217';
const actor: Actor = { userId: 1, role: 'administrador', stationId: null };

function setup(platform: string, ambiente = 1) {
  const dir = mkdtempSync(join(tmpdir(), 'ezoo-market-test-'));
  const db = openDb(join(dir, 'test.db'));
  db.prepare("INSERT INTO users(id, username, name, role, pass_hash, created_at) VALUES (1,'teste','Teste','administrador','x','2026-01-01')").run();
  const e = saveEmitter(db, actor, { cnpj: '99888777000100', razao: 'Empresa teste', ie: '123456789012', crt: 1,
    uf: 'SP', cmun: 3512308, xmun: 'Campinas', lgr: 'Rua Teste', nro: '1', bairro: 'Centro', cep: '13010000' })!;
  db.prepare("INSERT INTO shops(id, source, platform, external_id, name) VALUES (1, 'marketplaces', ?, '1', 'Loja teste')").run(platform);
  const orderNumber = platform === 'shopee' ? 'SN123' : '9876';
  const externalId = platform === 'shopee' ? 'sp:Loja teste:SN123' : 'ml:Loja teste:42';
  db.prepare(`INSERT INTO orders(id, source, shop_id, external_id, order_number, platform, status, source_status, content_hash, synced_at)
    VALUES (1, 'marketplaces', 1, ?, ?, ?, 'pronto', 'INVOICE_PENDING', 'abc', '2026-01-01')`).run(externalId, orderNumber, platform);
  const file = join(dir, key + '-procNFe.xml');
  const xml = `<?xml version="1.0" encoding="UTF-8"?><nfeProc><NFe><infNFe Id="NFe${key}"><ide><mod>55</mod><tpAmb>${ambiente}</tpAmb><nNF>7</nNF><serie>1</serie><dhEmi>2026-12-01T09:30:00-03:00</dhEmi></ide><det><prod><CFOP>5102</CFOP></prod></det><total><ICMSTot><vProd>100.00</vProd><vNF>110.00</vNF></ICMSTot></total></infNFe><Signature></Signature></NFe><protNFe><infProt><chNFe>${key}</chNFe><tpAmb>${ambiente}</tpAmb><nProt>123</nProt><cStat>100</cStat></infProt></protNFe></nfeProc>`;
  writeFileSync(file, xml);
  db.prepare(`INSERT INTO nfe_documents(id, order_id, emitter_id, ambiente, serie, numero, chave, c_nf, status, proc_file, created_at, updated_at)
    VALUES (1, 1, ?, ?, 1, 7, ?, '12345678', 'autorizada', ?, '2026-01-01', '2026-01-01')`).run(Number(e.id), ambiente, key, file);
  return { db, dir, xml, close: () => { db.close(); rmSync(dir, { recursive: true, force: true }); } };
}
const broker = { account: () => ({ name: 'Loja teste' }) };

test('Shopee envia os dados da NF-e e confirma a chave em consulta sem repetir escrita', async () => {
  const env = setup('shopee');
  try {
    let writes = 0;
    let invoiceStatus = 'pending';
    const prov = { broker, sp: { call: async (_: unknown, method: string, path: string, params: any, body: any) => {
      if (method === 'GET') return { order_list: [{ order_sn: params.order_sn_list, order_status: 'READY_TO_SHIP',
        invoice_data: writes ? { access_key: key, status: invoiceStatus } : null }] };
      writes++;
      assert.equal(path, 'order/upload_invoice_doc');
      assert.ok(body instanceof FormData);
      assert.equal(body.get('order_sn'), 'SN123'); assert.equal(body.get('file_type'), '4');
      assert.equal(await (body.get('file') as Blob).text(), env.xml);
    } } } as any;
    const enviar = (consultar = false) => deliverMarketplace(env.db, prov, env.dir, actor, 1, consultar);
    assert.equal((await enviar()).status, 'processando');
    assert.equal((await enviar()).status, 'processando');
    invoiceStatus = 'valid';
    assert.equal((await enviar(true)).status, 'enviado');
    assert.equal((await enviar()).attempts, 1);
    assert.equal(writes, 1);
  } finally { env.close(); }
});

test('Shopee: nota recém-autorizada espera e sai sozinha; pedido organizado, outra chave e nota inválida não são enviados', async () => {
  const env = setup('shopee');
  try {
    let writes = 0; let situacao = 'READY_TO_SHIP'; let recusa = ''; let remota: any = {};
    const prov = { broker, sp: { call: async (_: unknown, method: string) => {
      if (method === 'GET') return { order_list: [{ order_sn: 'SN123', order_status: situacao, invoice_data: remota }] };
      if (recusa) throw new ProviderUnavailableError(`Shopee order/upload_invoice_doc: order.upload_invoice_error ${recusa}`);
      writes++; remota = { access_key: key }; // sem status, como a Shopee pode responder
    } } } as any;
    const recbto = (min: number) => writeFileSync(join(env.dir, key + '-procNFe.xml'), env.xml.replace('<nProt>', `<dhRecbto>${new Date(Date.now() - min * 60_000).toISOString()}</dhRecbto><nProt>`));
    const enviar = () => deliverMarketplace(env.db, prov, env.dir, actor, 1);
    await sendWaitingShopee(env.db, prov, env.dir); assert.equal(marketplaceDelivery(env.db, 1), undefined, 'sem pedido de envio, nada sai');
    recbto(1); assert.equal((await enviar()).status, 'pendente'); assert.equal(writes, 0);
    recbto(8); recusa = 'Invalid NF-e'; assert.equal((await enviar()).status, 'pendente');
    recbto(60); assert.equal((await enviar()).status, 'erro'); recusa = '';
    situacao = 'PROCESSED'; assert.match(String((await enviar()).detail), /PROCESSED/); situacao = 'READY_TO_SHIP';
    remota = { access_key: 'OUTRA' }; assert.match(String((await enviar()).detail), /outra chave/); remota = {}; assert.equal(writes, 0);
    recbto(1); assert.equal((await enviar()).status, 'pendente'); recbto(8);
    await sendWaitingShopee(env.db, prov, env.dir);
    assert.equal(marketplaceDelivery(env.db, 1)?.status, 'enviado'); assert.equal(writes, 1);
    await sendWaitingShopee(env.db, prov, env.dir); assert.equal(writes, 1);
    // nota que ainda não pode ir não é nem tentada (não ocupa a vez das que já podem)
    env.db.prepare("UPDATE nfe_marketplace_delivery SET status = 'pendente', updated_at = '2026-01-01' WHERE document_id = 1").run();
    env.db.prepare('UPDATE nfe_documents SET updated_at = ? WHERE id = 1').run(new Date(Date.now() - 4 * 60_000).toISOString());
    await sendWaitingShopee(env.db, prov, env.dir); assert.equal(marketplaceDelivery(env.db, 1)?.updated_at, '2026-01-01');
    env.db.prepare('UPDATE nfe_documents SET updated_at = ? WHERE id = 1').run(new Date(Date.now() - 6 * 60_000).toISOString());
    await sendWaitingShopee(env.db, prov, env.dir); assert.equal(marketplaceDelivery(env.db, 1)?.status, 'enviado');
  } finally { env.close(); }
});

test('Mercado Livre importa XML e confirma apenas quando aprovar a chave', async () => {
  const env = setup('mercado');
  try {
    let writes = 0;
    const prov = { broker, ml: {
      fiscalShipment: async () => ({ status: 'ready_to_ship', substatus: writes ? 'ready_to_print' : 'invoice_pending', logistic_type: 'cross_docking' }),
      get: async (_: unknown, path: string) => {
        assert.equal(path, '/shipments/42/invoice_data');
        if (!writes) throw new HttpError(404, 'sem nota');
        return { fiscal_key: key, status: 'approved' };
      },
      sendInvoice: async (_: unknown, path: string, body: unknown) => {
        assert.equal(path, '/shipments/42/invoice_data/?siteId=MLB');
        assert.equal(body, env.xml);
        writes++;
      },
    } } as any;
    assert.equal((await deliverMarketplace(env.db, prov, env.dir, actor, 1)).status, 'processando');
    assert.equal((await deliverMarketplace(env.db, prov, env.dir, actor, 1, true)).status, 'enviado');
    assert.equal(writes, 1);
  } finally { env.close(); }
});

test('Mercado Livre usa anexo do pacote para logística compatível e bloqueia homologação', async () => {
  const env = setup('mercado');
  const homolog = setup('mercado', 2);
  try {
    const prov = { broker, ml: {
      fiscalShipment: async () => ({ logistic_type: 'self_service', status: 'ready_to_ship' }),
      get: async () => ({ fiscal_documents: [] }),
      sendInvoice: async (_: unknown, path: string, data: FormData) => {
        assert.equal(path, '/packs/9876/fiscal_documents');
        assert.equal(await (data.get('fiscal_document') as Blob).text(), env.xml);
        return { ids: ['doc-9876'] };
      },
    } } as any;
    assert.equal((await deliverMarketplace(env.db, prov, env.dir, actor, 1)).remote_ref, 'doc-9876');
    await assert.rejects(deliverMarketplace(homolog.db, prov, homolog.dir, actor, 1), /produção autorizada/);
  } finally { env.close(); homolog.close(); }
});

test('solicitação de envio fica guardada enquanto a SEFAZ processa a NF-e', () => {
  const env = setup('shopee');
  try {
    requestMarketplaceDelivery(env.db, 1);
    assert.equal(marketplaceDelivery(env.db, 1), undefined);
    env.db.prepare("UPDATE nfe_documents SET status = 'processando' WHERE id = 1").run();
    requestMarketplaceDelivery(env.db, 1);
    requestMarketplaceDelivery(env.db, 1);
    assert.equal(marketplaceDelivery(env.db, 1)?.status, 'pendente');
    assert.equal(marketplaceDelivery(env.db, 1)?.attempts, 0);
  } finally { env.close(); }
});

test('prévia do Mercado Livre usa a API atual de faturamento e identifica nota existente', async () => {
  const prov = { broker, ml: {
    fiscalShipment: async () => ({ status: 'ready_to_ship', logistic_type: 'drop_off' }),
    get: async (_: unknown, path: string) => {
      if (path === '/packs/9876') return { orders: [{ id: 123 }] };
      if (path === '/shipments/42/invoice_data') return { fiscal_key: key, status: 'approved' };
      if (path === '/orders/123') return { buyer: { billing_info: { id: 'billing-123' } }, order_items: [{ item: { id: 'MLB1', seller_sku: 'SKU-1' }, quantity: 1, unit_price: 110 }] };
      assert.equal(path, '/orders/billing-info/MLB/billing-123');
      return { buyer: { billing_info: { name: 'Comprador', last_name: 'Teste', identification: { type: 'CPF', number: '52998224725' },
        address: { street_name: 'Rua A', street_number: '1', neighborhood: 'Centro', city_name: 'Campinas', state: { name: 'São Paulo' }, zip_code: '13010000' } } } };
    },
  } } as any;
  const source = await fetchFiscalSource(prov, 'mercado', 'Loja teste', '9876', '42');
  assert.equal(source.buyer?.name, 'Comprador Teste');
  assert.equal(source.buyer?.uf, 'SP');
  assert.equal(source.existingInvoice, key);
});

test('lista de notas emitidas traz pedido, loja e empresa e respeita os filtros', () => {
  const env = setup('shopee');
  try {
    const [n] = listDocuments(env.db);
    assert.equal(n.numero, 7); assert.equal(n.pedido, 'SN123'); assert.equal(n.loja, 'Loja teste'); assert.equal(n.razao, 'Empresa teste');
    assert.equal(n.marketplace?.status, 'pendente');
    assert.equal(listDocuments(env.db, { busca: '7' }).length, 1);
    assert.equal(listDocuments(env.db, { busca: 'SN123' }).length, 1);
    assert.equal(listDocuments(env.db, { ambiente: '2' }).length, 0);
    assert.equal(listDocuments(env.db, { status: 'cancelada' }).length, 0);
    assert.equal(listDocuments(env.db, { de: '2026-02-01' }).length, 0);
    assert.equal(listDocuments(env.db, { de: '2025-12-01', ate: '2026-01-01' }).length, 1);
  } finally { env.close(); }
});

test('Mercado Livre: nota com etiqueta liberada conta como aceita e sai da revisão; recusada volta; nada é reenviado', async () => {
  const env = setup('mercado');
  try {
    let substatus = 'invoice_pending'; let situacao = 'pending'; let chave = key; let falha = 0;
    const prov = { broker, ml: {
      fiscalShipment: async () => ({ status: 'ready_to_ship', substatus, logistic_type: 'xd_drop_off' }),
      get: async () => { if (falha) throw new HttpError(falha, 'x'); return { fiscal_key: chave, status: situacao }; },
      sendInvoice: async () => { throw new Error('não pode reenviar'); },
    } } as any;
    const preparar = (fila = 'bloqueada') => {
      env.db.prepare("INSERT OR REPLACE INTO nfe_marketplace_delivery(document_id,status,attempts,updated_at) VALUES (1,'processando',1,'2026-01-01')").run();
      env.db.prepare("INSERT OR REPLACE INTO nfe_auto_queue(order_id,status,attempts,last_error,updated_at) VALUES (1,?,8,'Limite de tentativas atingido.','2026-01-01')").run(fila);
      env.db.prepare('UPDATE nfe_documents SET created_at = ? WHERE id = 1').run(new Date().toISOString());
    };
    const fila = () => (env.db.prepare('SELECT status FROM nfe_auto_queue').get() as any).status;
    const conferir = () => confirmarEntregas(env.db, prov, env.dir);
    // chave não encontrada ou consulta com erro: pode nunca ter chegado, continua em revisão
    for (falha of [404, 503]) { preparar(); await conferir(); assert.equal(marketplaceDelivery(env.db, 1)?.status, 'processando'); assert.equal(fila(), 'bloqueada'); }
    falha = 0;
    // ainda na espera: a nota saiu, então não é problema, mas o envio continua sem confirmação
    preparar(); await conferir(); assert.equal(marketplaceDelivery(env.db, 1)?.status, 'processando'); assert.equal(fila(), 'emitida');
    // conferida há pouco: não consulta de novo
    substatus = 'printed'; await conferir(); assert.equal(marketplaceDelivery(env.db, 1)?.status, 'processando');
    // etiqueta liberada: aceita, mesmo sem "approved"
    preparar(); await conferir(); assert.equal(marketplaceDelivery(env.db, 1)?.status, 'enviado'); assert.equal(fila(), 'emitida');
    // recusada ou com outra chave: vai para revisão mesmo com a etiqueta liberada
    situacao = 'rejected'; preparar('emitida'); await conferir(); assert.equal(marketplaceDelivery(env.db, 1)?.status, 'erro'); assert.equal(fila(), 'bloqueada');
    situacao = 'pending'; chave = key.slice(0, -1) + '8'; preparar('emitida'); await conferir(); assert.match(String(marketplaceDelivery(env.db, 1)?.detail), /outra chave/); assert.equal(fila(), 'bloqueada');
  } finally { env.close(); }
});

test('automático no Mercado Livre: envio que falhou não conta como emitida; com a chave vista no envio, conta', async () => {
  const env = setup('mercado');
  try {
    env.db.prepare('UPDATE nfe_emitters SET ambiente = 1, active = 1').run();
    saveShopFiscal(env.db, actor, 1, { emitter_id: 1, emissao_ativa: true, emissao_automatica: true, confirmAuto: 'ATIVAR EMISSÃO AUTOMÁTICA' });
    env.db.prepare("INSERT INTO nfe_auto_queue(order_id,status,attempts,updated_at) VALUES (1,'processando',1,'2026-01-01')").run();
    let chave = ''; let envios = 0;
    const prov = { broker, ml: {
      fiscalShipment: async () => ({ status: 'ready_to_ship', substatus: 'invoice_pending', logistic_type: 'xd_drop_off' }),
      get: async () => { if (!chave) throw new HttpError(404, 'sem nota'); return { fiscal_key: chave, status: 'pending' }; },
      sendInvoice: async () => { envios++; throw new HttpError(503, 'fora do ar'); },
    } } as any;
    const rodar = async () => { env.db.prepare("UPDATE nfe_auto_queue SET updated_at = '2026-01-01'").run(); await processAutomaticInvoices(env.db, broker as any, prov, env.dir, actor); return (env.db.prepare('SELECT status FROM nfe_auto_queue').get() as any).status; };
    assert.equal(await rodar(), 'processando'); assert.equal(envios, 1);
    assert.equal(await rodar(), 'processando');
    env.db.prepare('UPDATE nfe_auto_queue SET attempts = 7').run(); assert.equal(await rodar(), 'bloqueada');
    env.db.prepare("UPDATE nfe_auto_queue SET status = 'pendente', attempts = 0").run(); chave = key; assert.equal(await rodar(), 'emitida');
    assert.equal(envios, 1); assert.equal((env.db.prepare('SELECT COUNT(*) n FROM nfe_documents').get() as any).n, 1);
  } finally { env.close(); }
});

test('revisão: pedido cancelado na loja sai; em cancelamento, ativo, sem resposta ou com nota autorizada fica', async () => {
  const env = setup('shopee');
  try {
    let consultas = 0;
    const caso = async (loja: any, nota = 'rejeitada', status = 'fora_escopo', quando = '2026-01-01') => {
      env.db.exec('DELETE FROM nfe_auto_queue');
      env.db.prepare("INSERT INTO nfe_auto_queue(order_id,status,attempts,last_error,updated_at) VALUES (1,'bloqueada',1,'motivo',?)").run(quando);
      env.db.prepare("UPDATE orders SET status = ?, source_status = 'saiu da lista da fonte'").run(status); env.db.prepare('UPDATE nfe_documents SET status = ?').run(nota);
      await limparCancelados(env.db, { getOrder: async () => { consultas++; if (loja instanceof Error) throw loja; return loja; } } as any);
      const q = env.db.prepare('SELECT q.status, q.last_error, o.status AS pedido FROM nfe_auto_queue q JOIN orders o ON o.id = q.order_id').get() as any;
      return [q.status, q.last_error, q.pedido];
    };
    const cancelado = { status: 'cancelado', sourceStatus: 'CANCELLED' };
    assert.deepEqual(await caso(cancelado), ['emitida', 'Pedido cancelado na loja. Nota não emitida.', 'cancelado']);
    const fica = ['bloqueada', 'motivo', 'fora_escopo'];
    assert.deepEqual(await caso({ status: 'cancelado', sourceStatus: 'IN_CANCEL' }), fica);
    assert.deepEqual(await caso({ status: 'expedido', sourceStatus: 'SHIPPED' }), fica);
    assert.deepEqual(await caso(new Error('fora')), fica); assert.equal(consultas, 4);
    assert.deepEqual(await caso(cancelado, 'autorizada'), fica);
    assert.deepEqual(await caso(cancelado, 'rejeitada', 'pronto'), ['bloqueada', 'motivo', 'pronto']);
    assert.deepEqual(await caso(cancelado, 'rejeitada', 'fora_escopo', new Date().toISOString()), fica); assert.equal(consultas, 4, 'no máximo a cada 5 min');
  } finally { env.close(); }
});

test('revisão: sai quando a nota foi emitida pela tela e aceita, ou feita fora com a etiqueta do ML liberada; o resto fica', () => {
  const env = setup('mercado');
  try {
    const caso = (entrega: string | null, nota: string, source: string) => {
      env.db.exec('DELETE FROM nfe_marketplace_delivery; DELETE FROM nfe_auto_queue');
      env.db.prepare("INSERT INTO nfe_auto_queue(order_id,status,attempts,last_error,updated_at) VALUES (1,'bloqueada',1,'motivo','2026-01-01')").run();
      env.db.prepare('UPDATE nfe_documents SET status = ?').run(nota); env.db.prepare('UPDATE orders SET source_status = ?').run(source);
      if (entrega) env.db.prepare("INSERT INTO nfe_marketplace_delivery(document_id,status,attempts,updated_at) VALUES (1,?,1,'t')").run(entrega);
      limparRevisao(env.db); return (env.db.prepare('SELECT status FROM nfe_auto_queue').get() as any).status;
    };
    assert.equal(caso('enviado', 'autorizada', 'ready_to_ship/printed/x'), 'emitida');
    assert.equal(caso('erro', 'autorizada', 'ready_to_ship/printed/x'), 'bloqueada');
    assert.equal(caso(null, 'rejeitada', 'ready_to_ship/printed/x'), 'bloqueada');
    env.db.exec('DELETE FROM nfe_marketplace_delivery; DELETE FROM nfe_documents');
    assert.equal(caso(null, '', 'ready_to_ship/invoice_pending/xd_drop_off'), 'bloqueada');
    assert.equal(caso(null, '', 'saiu da lista da fonte'), 'bloqueada');
    assert.equal(caso(null, '', 'ready_to_ship/printed/xd_drop_off'), 'emitida');
  } finally { env.close(); }
});
