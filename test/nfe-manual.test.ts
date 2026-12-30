import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import type { Actor } from '../src/domain/errors.ts';
import { saveEmitter, saveTaxClass, setEmitterClass, previewOrder, emitirPedido, listShopFiscal, setEmitterActive } from '../src/nfe/emissao.ts';
import { saveManualOrder, listManualOrders, manualOrderForEdit, createManualStore, listManualStores } from '../src/nfe/manual.ts';

test('pedido de venda direta fica salvo e gera prévia de NF-e sem intermediador', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'ezoo-manual-test-'));
  const db = openDb(join(dataDir, 'test.db'));
  try {
    db.prepare("INSERT INTO users(id, username, name, role, pass_hash, created_at) VALUES (1,'teste','Teste','administrador','x','2026-01-01')").run();
    const actor: Actor = { userId: 1, role: 'administrador', stationId: null };
    const emitter = saveEmitter(db, actor, {
      cnpj: '99888777000100', razao: 'EMITENTE FICTÍCIO', ie: '123456789012', crt: 1,
      uf: 'SP', cmun: 3512308, xmun: 'Campinas', lgr: 'Rua Teste', nro: '1', bairro: 'Centro', cep: '13010000',
    })!;
    saveTaxClass(db, actor, { name: 'Regra de teste', nat_op: 'Venda', cfop_dentro: 5102, cfop_fora: 6108, csosn: 102, cst_pis: '49', cst_cofins: '49', mod_frete: 0 });
    setEmitterClass(db, actor, Number(emitter.id), 1);
    db.prepare("INSERT INTO products(sku, name, ncm, origem, created_at) VALUES ('PET-1','Produto teste','23091000',0,'2026-01-01')").run();
    mkdirSync(join(dataDir, 'nfe'));
    writeFileSync(join(dataDir, 'nfe', 'ibge-SP.json'), JSON.stringify([{ id: 3512308, nome: 'Campinas' }]));

    const loja = createManualStore(db, actor, { name: 'Balcão Campinas', emitterId: Number(emitter.id) });
    const segundaLoja = createManualStore(db, actor, { name: 'Balcão 2', emitterId: Number(emitter.id) });
    assert.equal(listManualStores(db).length, 2);
    assert.throws(() => createManualStore(db, actor, { name: 'BALCÃO CAMPINAS', emitterId: Number(emitter.id) }), /Já existe/);
    assert.throws(() => createManualStore(db, { ...actor, role: 'supervisor' }, { name: 'Balcão 3', emitterId: Number(emitter.id) }), /Ação permitida/);

    const draft = {
      shopId: loja.id, requestId: 'teste-manual-1', payment: '17', freight: '6.50', discount: '1.50',
      buyer: { doc: '52998224725', name: 'Comprador teste', street: 'Rua Teste', number: '10', district: 'Centro', city: 'Campinas', uf: 'SP', cep: '13010000' },
      items: [{ sku: 'PET-1', kind: 'produto', qty: 2, unitPrice: '12.50' }],
    };
    assert.throws(() => saveManualOrder(db, { ...actor, role: 'operador' }, draft), /Ação permitida/);
    assert.throws(() => saveManualOrder(db, actor, { ...draft, shopId: undefined, emitterId: emitter.id }), /Selecione uma loja física/);
    assert.throws(() => saveManualOrder(db, actor, { ...draft, discount: '30.00' }), /desconto/);
    const saved = saveManualOrder(db, actor, draft);
    assert.deepEqual(saveManualOrder(db, actor, draft), saved);
    assert.equal(listManualOrders(db).length, 1);
    assert.equal(listManualOrders(db)[0].loja, 'Balcão Campinas');
    assert.equal(listManualOrders(db)[0].razao, emitter.razao);
    assert.equal(manualOrderForEdit(db, saved.id).shopId, loja.id);
    assert.equal(listShopFiscal(db).length, 0);
    assert.equal(db.prepare('SELECT count(*) AS n FROM packages').get()!.n, 0);

    const preview = await previewOrder(db, null, dataDir, saved.id);
    assert.equal(preview.ok, true, preview.problems.join('\n'));
    assert.equal(preview.vNF, 30);
    assert.equal(preview.nfe!.NFe.infNFe.ide.indIntermed, 0);
    assert.equal(preview.nfe!.NFe.infNFe.ide.indPres, 1);
    assert.equal(preview.nfe!.NFe.infNFe.pag.detPag.tPag, '17');
    assert.equal('infIntermed' in preview.nfe!.NFe.infNFe, false);
    assert.match(preview.nfe!.NFe.infNFe.infAdic.infCpl, /venda direta MAN-/);
    assert.equal(db.prepare('SELECT count(*) AS n FROM nfe_documents').get()!.n, 0);

    // Valor antigo gravado no banco é ignorado: nota sempre integral.
    db.prepare('UPDATE shop_fiscal SET valor_percentual_bps = 8000 WHERE shop_id = ?').run(loja.id);
    const presencial = await previewOrder(db, null, dataDir, saved.id);
    assert.ok(presencial.ok, presencial.problems.join('; '));
    assert.equal(presencial.nfe?.NFe.infNFe.total.ICMSTot.vProd, '25.00');
    assert.equal(presencial.vNF, 30);
    await assert.rejects(emitirPedido(db, null as any, null, dataDir, actor, saved.id, {
      ambiente: 2, revision: presencial.revision, totalCentavos: 2500,
    }), /Abra a prévia novamente/);

    const { revision } = manualOrderForEdit(db, saved.id);
    saveManualOrder(db, actor, { ...draft, shopId: segundaLoja.id, revision, freight: '0' }, saved.id);
    assert.equal(listManualOrders(db)[0].loja, 'Balcão 2');
    assert.throws(() => saveManualOrder(db, actor, { ...draft, revision }, saved.id), /pedido foi atualizado/);
    assert.equal((await previewOrder(db, null, dataDir, saved.id)).vNF, 23.5);
    await assert.rejects(emitirPedido(db, null as any, null, dataDir, actor, saved.id, { ambiente: 2, revision }), /Abra a prévia novamente/);

    const online = manualOrderForEdit(db, saved.id);
    saveManualOrder(db, actor, { ...draft, shopId: segundaLoja.id, revision: online.revision, presence: 2, freight: '0' }, saved.id);
    const previaOnline = await previewOrder(db, null, dataDir, saved.id);
    assert.equal(previaOnline.vNF, 23.5);

    const antiga = db.prepare("INSERT INTO shops(source, platform, external_id, name) VALUES ('manual_fiscal','physical','venda-direta','Venda direta')").run().lastInsertRowid;
    db.prepare('UPDATE orders SET shop_id = ? WHERE id = ?').run(antiga, saved.id);
    const legacy = manualOrderForEdit(db, saved.id);
    assert.equal(legacy.shopId, null);
    assert.equal(listManualOrders(db)[0].loja, null);
    assert.ok((await previewOrder(db, null, dataDir, saved.id)).ok);
    saveManualOrder(db, actor, { ...draft, shopId: 'anterior', revision: legacy.revision, presence: 2 }, saved.id);
    assert.equal(manualOrderForEdit(db, saved.id).shopId, null);
    assert.equal((await previewOrder(db, null, dataDir, saved.id)).nfe?.NFe.infNFe.ide.indPres, 2);
    setEmitterActive(db, actor, Number(emitter.id), false);
    assert.throws(() => saveManualOrder(db, actor, { ...draft, requestId: 'teste-manual-2' }), /inativa/);
  } finally {
    db.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
