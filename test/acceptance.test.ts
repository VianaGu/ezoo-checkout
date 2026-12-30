// Testes de aceitação (seção 11 do briefing) contra banco em memória e fonte simulada.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { seed } from '../src/seed.ts';
import { MockOrderProvider } from '../src/providers/mock.ts';
import { runSync } from '../src/domain/sync.ts';
import { startCheckout, scanCode, finalizeCheckout, abortCheckout, requestException, resolveException } from '../src/domain/checkout.ts';
import { retryPrintJob, reprintPackage } from '../src/domain/printing.ts';
import { login, actorFromToken } from '../src/domain/auth.ts';
import { AppError } from '../src/domain/errors.ts';
import type { Actor } from '../src/domain/errors.ts';

const dataDir = mkdtempSync(join(tmpdir(), 'ezoo-test-'));
const OPTS = { idleMinutes: 15, dataDir };

async function setup() {
  const db = openDb(':memory:');
  seed(db);
  const provider = new MockOrderProvider(db);
  const r = await runSync(db, provider);
  assert.equal(r.ok, true);
  const uid = (u: string) => (db.prepare('SELECT id FROM users WHERE username = ?').get(u) as any).id;
  const sid = (n: string) => (db.prepare('SELECT id FROM stations WHERE name = ?').get(n) as any).id;
  const op1: Actor = { userId: uid('operador'), role: 'operador', stationId: sid('Bancada 01') };
  const op2: Actor = { userId: uid('operador2'), role: 'operador', stationId: sid('Bancada 02') };
  const sup: Actor = { userId: uid('supervisor'), role: 'supervisor', stationId: sid('Bancada 01') };
  return { db, provider, op1, op2, sup };
}
const scan = (db: DB, a: Actor, sessionId: number, code: string, ev = randomUUID()) => scanCode(db, a, sessionId, { code, clientEventId: ev }, OPTS);
async function rejects(p: Promise<unknown> | (() => unknown), code: string) {
  try { typeof p === 'function' ? await p() : await p; } catch (e) { assert.ok(e instanceof AppError, String(e)); assert.equal((e as AppError).code, code); return e as AppError; }
  assert.fail(`esperava erro ${code}`);
}
const C = { salmao: '7890000000035', frango: '7890000000042', areia: '7890000000011', caolocao: '7890000000028', caixa8: '17890000000025',
  azul: '7890000000059', rosa: '7890000000066', bolinha: '7890000000073', ambiguo: '7890000000990', neutro: '7890000000097' };

test('pedido unitário: uma leitura correta incrementa exatamente uma unidade e libera finalização', async () => {
  const { db, provider, op1 } = await setup();
  const s = startCheckout(db, op1, { code: 'PED-1001' }, OPTS);
  assert.equal(s.totalExpected, 1);
  const r = scan(db, op1, s.session.id, C.salmao);
  assert.equal(r.result, 'ok'); assert.equal(r.totalChecked, 1); assert.equal(r.complete, true);
  const f = await finalizeCheckout(db, provider, op1, s.session.id, OPTS);
  assert.equal(f.session.status, 'concluida'); assert.equal(f.package.checkStatus, 'conferido');
  assert.equal(f.printJob?.status, 'enviado');
});

test('múltiplas unidades: cada leitura soma 1; leitura extra é excesso', async () => {
  const { db, op1 } = await setup();
  const s = startCheckout(db, op1, { code: 'TRK1005' }, OPTS); // 1 coleira azul + 3 bolinhas
  for (let i = 1; i <= 3; i++) assert.equal(scan(db, op1, s.session.id, C.bolinha).lines.find(l => l.sku === 'BOLINHA-CORDA').checked, i);
  assert.equal(scan(db, op1, s.session.id, C.bolinha).result, 'excesso');
});

test('dois fardos: um único fardo não permite finalizar', async () => {
  const { db, provider, op1 } = await setup();
  const s = startCheckout(db, op1, { code: 'PED-1002' }, OPTS);
  assert.equal(s.totalExpected, 2);
  scan(db, op1, s.session.id, C.areia);
  await rejects(finalizeCheckout(db, provider, op1, s.session.id, OPTS), 'CONFERENCIA_INCOMPLETA');
  scan(db, op1, s.session.id, C.areia);
  assert.equal((await finalizeCheckout(db, provider, op1, s.session.id, OPTS)).session.status, 'concluida');
});

test('kit de 8 pacotes: 7 leituras bloqueiam, 8 liberam, a 9ª é rejeitada', async () => {
  const { db, provider, op1 } = await setup();
  const s = startCheckout(db, op1, { code: 'PED-1003' }, OPTS);
  assert.equal(s.totalExpected, 8, 'confere 8 pacotes, não 56 unidades');
  for (let i = 0; i < 7; i++) assert.equal(scan(db, op1, s.session.id, C.caolocao).result, 'ok');
  await rejects(finalizeCheckout(db, provider, op1, s.session.id, OPTS), 'CONFERENCIA_INCOMPLETA');
  assert.equal(scan(db, op1, s.session.id, C.caolocao).complete, true);
  assert.equal(scan(db, op1, s.session.id, C.caolocao).result, 'excesso');
  assert.equal((await finalizeCheckout(db, provider, op1, s.session.id, OPTS)).session.status, 'concluida');
});

test('dois kits de 8 pacotes exigem 16 pacotes; caixa fechada (DUN-14) vale 8', async () => {
  const { db, op1 } = await setup();
  const s = startCheckout(db, op1, { code: 'PED-1004' }, OPTS);
  assert.equal(s.totalExpected, 16);
  assert.equal(scan(db, op1, s.session.id, C.caixa8).totalChecked, 8);
  assert.equal(scan(db, op1, s.session.id, C.caolocao).totalChecked, 9);
  assert.equal(scan(db, op1, s.session.id, C.caixa8).result, 'excesso', 'caixa de 8 não cabe nos 7 restantes');
});

test('SKU errado, variante errada, código desconhecido e código ambíguo são bloqueados', async () => {
  const { db, op1 } = await setup();
  const s = startCheckout(db, op1, { code: 'PED-1005' }, OPTS);
  assert.equal(scan(db, op1, s.session.id, C.salmao).result, 'item_errado');
  assert.equal(scan(db, op1, s.session.id, C.rosa).result, 'item_errado', 'coleira rosa no lugar da azul');
  assert.equal(scan(db, op1, s.session.id, '0000000000000').result, 'desconhecido');
  assert.equal(scan(db, op1, s.session.id, C.ambiguo).result, 'ambiguo');
  const v = scan(db, op1, s.session.id, 'TRK1001');
  assert.equal(v.result, 'codigo_de_pedido');
  assert.equal(v.totalChecked, 0, 'nenhum erro incrementa contagem');
  assert.equal(v.session.errorCount, 5);
});

test('código compartilhado entre variantes bloqueia mesmo quando uma delas está no pedido', async () => {
  const { db, op1 } = await setup();
  const s = startCheckout(db, op1, { code: 'PED-1010' }, OPTS);
  assert.equal(scan(db, op1, s.session.id, C.ambiguo).result, 'ambiguo');
  assert.equal(scan(db, op1, s.session.id, C.neutro).result, 'ok');
});

test('SKU sem vínculo verificado bloqueia o início', async () => {
  const { db, op1 } = await setup();
  await rejects(() => startCheckout(db, op1, { code: 'PED-1007' }, OPTS), 'SKU_SEM_VINCULO');
});

test('pedido cancelado e fulfillment externo não iniciam conferência', async () => {
  const { db, op1 } = await setup();
  await rejects(() => startCheckout(db, op1, { code: 'PED-1008' }, OPTS), 'PEDIDO_CANCELADO');
  await rejects(() => startCheckout(db, op1, { code: 'PED-1009' }, OPTS), 'FORA_ESCOPO');
});

test('cancelamento durante a conferência impede conclusão normal e vai para supervisão', async () => {
  const { db, provider, op1 } = await setup();
  const s = startCheckout(db, op1, { code: 'PED-1001' }, OPTS);
  scan(db, op1, s.session.id, C.salmao);
  provider.cancel('EXT-1001');
  await rejects(finalizeCheckout(db, provider, op1, s.session.id, OPTS), 'PEDIDO_CANCELADO');
  const pkg = db.prepare("SELECT p.check_status, p.print_status FROM packages p JOIN orders o ON o.id=p.order_id WHERE o.external_id='EXT-1001'").get() as any;
  assert.equal(pkg.check_status, 'excecao'); assert.equal(pkg.print_status, 'nenhum');
  assert.equal((db.prepare("SELECT COUNT(*) n FROM print_jobs").get() as any).n, 0);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM checkout_exceptions WHERE status='aberta'").get() as any).n, 1);
});

test('alteração do pedido na fonte durante a conferência impede conclusão', async () => {
  const { db, provider, op1 } = await setup();
  const s = startCheckout(db, op1, { code: 'PED-1002' }, OPTS);
  scan(db, op1, s.session.id, C.areia); scan(db, op1, s.session.id, C.areia);
  provider.changeQty('EXT-1002', 'L1', 3);
  await rejects(finalizeCheckout(db, provider, op1, s.session.id, OPTS), 'PEDIDO_ALTERADO');
});

test('fonte fora do ar: finalização bloqueada, sessão continua ativa', async () => {
  const { db, provider, op1 } = await setup();
  const s = startCheckout(db, op1, { code: 'PED-1001' }, OPTS);
  scan(db, op1, s.session.id, C.salmao);
  provider.setOffline(true);
  await rejects(finalizeCheckout(db, provider, op1, s.session.id, OPTS), 'FONTE_INDISPONIVEL');
  provider.setOffline(false);
  assert.equal((await finalizeCheckout(db, provider, op1, s.session.id, OPTS)).session.status, 'concluida');
});

test('duas estações disputando o mesmo volume: apenas uma obtém a sessão', async () => {
  const { db, op1, op2 } = await setup();
  const s = startCheckout(db, op1, { code: 'PED-1002' }, OPTS);
  await rejects(() => startCheckout(db, op2, { code: 'PED-1002' }, OPTS), 'EM_CONFERENCIA_OUTRA_ESTACAO');
  await rejects(() => scan(db, op2, s.session.id, C.areia), 'SESSAO_DE_OUTRO');
  assert.equal(startCheckout(db, op1, { code: 'PED-1002' }, OPTS).resumed, true, 'mesma estação retoma');
  // Banco também garante: índice único de sessão ativa
  assert.throws(() => db.prepare("INSERT INTO checkout_sessions(package_id,user_id,station_id,status,started_at,last_activity_at,order_hash) VALUES (?,?,?,'ativa','x','x','x')").run(
    (db.prepare('SELECT package_id FROM checkout_sessions WHERE id=?').get(s.session.id) as any).package_id, op2.userId, op2.stationId), /UNIQUE/);
});

test('retry do mesmo evento de leitura não conta duas vezes', async () => {
  const { db, op1 } = await setup();
  const s = startCheckout(db, op1, { code: 'PED-1002' }, OPTS);
  const ev = randomUUID();
  scan(db, op1, s.session.id, C.areia, ev);
  const again = scan(db, op1, s.session.id, C.areia, ev);
  assert.equal(again.duplicate, true); assert.equal(again.totalChecked, 1);
  assert.equal(scan(db, op1, s.session.id, C.areia).totalChecked, 2, 'nova leitura legítima do mesmo EAN conta');
});

test('duplo clique em finalizar não duplica conclusão nem trabalho de impressão', async () => {
  const { db, provider, op1 } = await setup();
  const s = startCheckout(db, op1, { code: 'PED-1001' }, OPTS);
  scan(db, op1, s.session.id, C.salmao);
  const [a, b] = await Promise.all([finalizeCheckout(db, provider, op1, s.session.id, OPTS), finalizeCheckout(db, provider, op1, s.session.id, OPTS)]);
  assert.equal(a.session.status, 'concluida'); assert.equal(b.session.status, 'concluida');
  assert.equal((db.prepare('SELECT COUNT(*) n FROM print_jobs').get() as any).n, 1);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM audit_events WHERE action='checkout.concluida'").get() as any).n, 1);
  const c = await finalizeCheckout(db, provider, op1, s.session.id, OPTS);
  assert.equal(c.alreadyFinalized, true);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM print_jobs').get() as any).n, 1);
});

test('falha da impressora: retry auditado sem repetir a conferência; reimpressão exige motivo', async () => {
  const { db, provider, op1 } = await setup();
  const bad: Actor = { ...op1, stationId: (db.prepare("SELECT id FROM stations WHERE name='Bancada Teste Falha'").get() as any).id };
  const s = startCheckout(db, bad, { code: 'PED-1001' }, OPTS);
  scan(db, bad, s.session.id, C.salmao);
  const f = await finalizeCheckout(db, provider, bad, s.session.id, OPTS);
  assert.equal(f.session.status, 'concluida', 'falha de impressão não desfaz conferência');
  assert.equal(f.printJob?.status, 'falhou');
  db.prepare("UPDATE stations SET printer_driver='simulado' WHERE id=?").run(bad.stationId); // técnico arrumou a impressora
  const r = await retryPrintJob(db, bad, f.printJob!.id, dataDir);
  assert.equal(r.status, 'enviado');
  assert.equal((db.prepare('SELECT COUNT(*) n FROM print_attempts WHERE job_id=?').get(f.printJob!.id) as any).n, 2);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM checkout_sessions WHERE package_id=?").get(f.package.id) as any).n, 1, 'conferência não repetida');
  await rejects(reprintPackage(db, op1, f.package.id, '', dataDir), 'JUSTIFICATIVA');
  assert.equal((await reprintPackage(db, op1, f.package.id, 'etiqueta rasgou', dataDir)).status, 'enviado');
  await rejects(() => startCheckout(db, op1, { code: 'PED-1001' }, OPTS), 'JA_CONFERIDO');
});

test('pedido com vários volumes e mesmo número em lojas diferentes não confunde etiquetas', async () => {
  const { db, provider, op1 } = await setup();
  const e = await rejects(() => startCheckout(db, op1, { code: 'PED-1006' }, OPTS), 'CODIGO_AMBIGUO');
  const opts = (e.extra as any).options;
  assert.equal(opts.length, 3, '2 volumes da loja ML + 1 volume da loja Shopee');
  assert.equal(new Set(opts.map((o: any) => o.shop)).size, 2);
  // Volume 2 pelo rastreio: só itens do kit gato; areia é item errado neste volume
  const v2 = startCheckout(db, op1, { code: 'TRK1006B' }, OPTS);
  assert.deepEqual(v2.lines.map(l => l.sku).sort(), ['RACAO-GATO-1KG-FRANGO', 'RACAO-GATO-1KG-SALMAO']);
  assert.equal(scan(db, op1, v2.session.id, C.areia).result, 'item_errado');
  scan(db, op1, v2.session.id, C.salmao); scan(db, op1, v2.session.id, C.frango);
  const f = await finalizeCheckout(db, provider, op1, v2.session.id, OPTS);
  const lbl = db.prepare('SELECT p.volume_no, p.tracking_code FROM print_jobs j JOIN packages p ON p.id=j.package_id WHERE j.id=?').get(f.printJob!.id) as any;
  assert.equal(lbl.volume_no, 2); assert.equal(lbl.tracking_code, 'TRK1006B');
  const v1 = db.prepare("SELECT check_status FROM packages WHERE tracking_code='TRK1006A'").get() as any;
  assert.equal(v1.check_status, 'pendente', 'volume 1 continua pendente');
});

test('sessão expirada produz bloqueio seguro e recomeça do zero', async () => {
  const { db, op1 } = await setup();
  const s = startCheckout(db, op1, { code: 'PED-1002' }, OPTS);
  scan(db, op1, s.session.id, C.areia);
  db.prepare("UPDATE checkout_sessions SET last_activity_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(s.session.id);
  await rejects(() => scan(db, op1, s.session.id, C.areia), 'SESSAO_EXPIRADA');
  assert.equal((db.prepare('SELECT status FROM checkout_sessions WHERE id=?').get(s.session.id) as any).status, 'expirada');
  const again = startCheckout(db, op1, { code: 'PED-1002' }, OPTS);
  assert.notEqual(again.session.id, s.session.id); assert.equal(again.totalChecked, 0);
});

test('login expirado/inválido não autentica', async () => {
  const { db } = await setup();
  await rejects(() => login(db, 'operador', 'errada', null, 1), 'LOGIN_INVALIDO');
  const { token } = login(db, 'operador', 'demo-operador-1', null, 1);
  assert.ok(actorFromToken(db, token));
  db.prepare("UPDATE auth_sessions SET expires_at='2000-01-01T00:00:00.000Z'").run();
  assert.equal(actorFromToken(db, token), null);
});

test('usuário sem permissão não aprova exceção; exceção nunca vira conferência normal', async () => {
  const { db, op1, sup } = await setup();
  const s = startCheckout(db, op1, { code: 'PED-1002' }, OPTS);
  scan(db, op1, s.session.id, C.areia);
  const { exceptionId } = requestException(db, op1, s.session.id, 'falta_estoque', 'Só tem 1 fardo no estoque');
  await rejects(() => resolveException(db, op1, exceptionId, 'reconferir', 'tentando aprovar'), 'SEM_PERMISSAO');
  await rejects(() => resolveException(db, sup, exceptionId, 'reconferir', ''), 'JUSTIFICATIVA');
  resolveException(db, sup, exceptionId, 'reconferir', 'Estoque reposto');
  const p = db.prepare("SELECT check_status FROM packages WHERE tracking_code='TRK1002'").get() as any;
  assert.equal(p.check_status, 'pendente', 'volta para nova conferência, não para conferido');
  const again = startCheckout(db, op1, { code: 'PED-1002' }, OPTS);
  assert.equal(again.totalChecked, 0);
});

test('operador não aborta sessão de outro; supervisor pode', async () => {
  const { db, op1, op2, sup } = await setup();
  const s = startCheckout(db, op1, { code: 'PED-1002' }, OPTS);
  await rejects(() => abortCheckout(db, op2, s.session.id, 'x'), 'SEM_PERMISSAO');
  abortCheckout(db, sup, s.session.id, 'operador saiu');
  assert.equal(startCheckout(db, op2, { code: 'PED-1002' }, OPTS).session.status, 'ativa');
});

test('carga: 300 pedidos sincronizados e conferidos sem erro', async () => {
  const { db, provider, op1 } = await setup();
  const { seedOrders } = await import('../src/seed.ts');
  seedOrders(db, 300);
  const r = await runSync(db, provider); assert.equal(r.ok, true);
  const t0 = Date.now();
  for (let i = 0; i < 300; i++) {
    const s = startCheckout(db, op1, { code: `TRK${5000 + i}` }, OPTS);
    for (let k = 0; k < s.totalExpected; k++) scan(db, op1, s.session.id, C.frango);
    await finalizeCheckout(db, provider, op1, s.session.id, OPTS);
  }
  const ms = Date.now() - t0;
  assert.equal((db.prepare("SELECT COUNT(*) n FROM checkout_sessions WHERE status='concluida'").get() as any).n, 300);
  assert.ok(ms < 30000, `300 conferências em ${ms} ms`);
});

test('imprimir pela lista de pedidos: antes da conferência, sem duplicar ao finalizar; 2ª vez exige motivo; bloqueios', async () => {
  const { printFromList, confirmBrowserPrint } = await import('../src/domain/printing.ts');
  const { db, provider, op1 } = await setup();
  db.prepare("UPDATE stations SET printer_driver = 'navegador' WHERE id = ?").run(op1.stationId);
  const pk = (t: string) => (db.prepare('SELECT id FROM packages WHERE tracking_code = ?').get(t) as any).id;
  const r = await printFromList(db, op1, pk('TRK1001'), dataDir, provider);
  assert.equal(r.status, 'na_fila', 'navegador: aguarda a bancada mandar imprimir');
  confirmBrowserPrint(db, op1, r.jobId);
  assert.equal((db.prepare('SELECT print_status FROM packages WHERE id = ?').get(pk('TRK1001')) as any).print_status, 'enviado');
  await rejects(printFromList(db, op1, pk('TRK1001'), dataDir, provider), 'JA_IMPRESSO');
  const again = await printFromList(db, op1, pk('TRK1001'), dataDir, provider, 'etiqueta borrou');
  assert.equal((db.prepare('SELECT is_reprint FROM print_jobs WHERE id = ?').get(again.jobId) as any).is_reprint, 1);
  // conferir depois não imprime de novo
  const s = startCheckout(db, op1, { code: 'TRK1001' }, OPTS);
  scan(db, op1, s.session.id, C.salmao);
  const f = await finalizeCheckout(db, provider, op1, s.session.id, OPTS);
  assert.equal(f.printJob, null);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM print_jobs WHERE package_id = ?').get(pk('TRK1001')) as any).n, 2);
  await rejects(printFromList(db, op1, pk('TRK1008'), dataDir, provider), 'PEDIDO_CANCELADO');
  await rejects(printFromList(db, op1, pk('TRK1009'), dataDir, provider), 'FORA_ESCOPO');
});

test('lote de etiquetas: um documento com n/N, painel de itens com SKU físico e código de barras', async () => {
  const { printPackagesBatch } = await import('../src/domain/printing.ts');
  const { loadPages, renderLabelDocument } = await import('../src/domain/label-template.ts');
  const { code128Values } = await import('../src/domain/barcode.ts');
  const { db, provider, op1 } = await setup();
  const pk = (t: string) => (db.prepare('SELECT id FROM packages WHERE tracking_code = ?').get(t) as any).id;
  const r = await printPackagesBatch(db, op1, [pk('TRK1005'), pk('TRK1003'), pk('TRK1008')], dataDir, provider);
  assert.equal(r.jobs.length, 2); assert.equal(r.errors.length, 1, 'cancelado fica fora do lote');
  assert.equal(r.errors[0].code, 'PEDIDO_CANCELADO');
  const ids = (db.prepare('SELECT id FROM print_jobs WHERE batch_id = ? ORDER BY batch_seq').all(r.batchId) as any[]).map(x => x.id);
  const pages = loadPages(db, ids);
  assert.deepEqual(pages.map(p => `${p.seq}/${p.total}`), ['1/2', '2/2']);
  assert.deepEqual(pages[0].items.map(i => [i.sku, i.qty]), [['COLEIRA-P-AZUL', 1], ['BOLINHA-CORDA', 3]], 'SKU físico do armazém');
  assert.equal(pages[1].items[0].sku, 'CAOLOCAO-PCT7', 'kit sai explodido nos componentes');
  const html = renderLabelDocument(pages, { orientation: 'retrato' });
  assert.match(html, /1\/2/); assert.match(html, /class="vsheet"/, 'padrão: modelo em pé'); assert.match(html, /class="vitems"/); assert.match(html, /COLEIRA-P-AZUL/); assert.match(html, /<svg/); assert.match(html, /size: 100mm 150mm/);
  assert.match(renderLabelDocument(pages, { layout: 'combinada' }), /CONTEÚDO DO VOLUME/);
  assert.match(html, new RegExp(r.code!));
  // Code 128: checksum conhecido ("PJJ123C" -> 54) e modo C para dígitos pares
  assert.equal(code128Values('PJJ123C').at(-2), (104 + 48 + 42 * 2 + 42 * 3 + 17 * 4 + 18 * 5 + 19 * 6 + 35 * 7) % 103, 'checksum = (start + soma posição×valor) mod 103');
  assert.equal(code128Values('123456')[0], 105);
});

test('leitura: código sem diferenciar maiúsculas e SKU do armazém como código', async () => {
  const { db, op1 } = await setup();
  db.prepare("INSERT OR IGNORE INTO product_barcodes(code, product_id, kind, units) SELECT upper(sku), id, 'SKU', 1 FROM products WHERE sku = 'RACAO-GATO-1KG-SALMAO'").run();
  const s = startCheckout(db, op1, { code: 'PED-1001' }, OPTS);
  assert.equal(scan(db, op1, s.session.id, 'racao-gato-1kg-salmao').result, 'ok', 'SKU minúsculo lido como o produto');
});
