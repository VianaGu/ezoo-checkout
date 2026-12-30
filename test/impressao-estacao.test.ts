import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'ezoo-push-'));

const { createApp, buildState } = await import('../src/server.ts');
const { hashPassword } = await import('../src/domain/auth.ts');
const { TokenBroker } = await import('../src/channels/broker.ts');

test('qualquer bancada envia; a escolhida imprime uma vez, responde, e quem enviou nunca pega', async () => {
  const b = new TokenBroker(process.env.DATA_DIR!); const state = buildState(b, 'marketplaces', () => ':memory:'); const db = state.db;
  db.prepare("INSERT INTO users(username,name,role,pass_hash,active,created_at) VALUES ('op-push','Op','operador',?,1,'t')").run(hashPassword('senha-de-teste-1'));
  db.exec("DELETE FROM stations; INSERT INTO stations(id,name,printer_driver) VALUES (1,'A','navegador'),(2,'B','agente_local'),(3,'S','simulado')");
  db.exec("INSERT INTO shops(id,source,platform,external_id,name) VALUES (90,'marketplaces','shopee','90','viva'),(91,'marketplaces','shopee','91','Saiu')");
  const ped = (n: number, shop: number) => { const o = Number(db.prepare("INSERT INTO orders(source,shop_id,external_id,order_number,platform,status,content_hash,synced_at) VALUES ('marketplaces',?,?,?,'shopee','pronto','h','t')").run(shop, 'e' + n, 'P' + n).lastInsertRowid); return Number(db.prepare('INSERT INTO packages(order_id,volume_no,volume_total) VALUES (?,1,1)').run(o).lastInsertRowid); };
  const p = [1, 2, 3].map(n => ped(n, 90)); ped(4, 91);
  const app = createApp(state); await new Promise<void>(r => app.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(app.address() as any).port}`;
  const call = async (papel: string, path: string, body?: any, ck = '') => { const r = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', Cookie: ck }, body: body ? JSON.stringify({ nav: papel, ...body }) : undefined }); return { st: r.status, j: await r.json() as any, ck: String(r.headers.get('set-cookie') ?? '').split(';')[0] }; };
  const entra = async (stationId: number | null) => (await call('estacao', '/api/auth/login', { username: 'op-push', password: 'senha-de-teste-1', stationId })).ck;
  const st = (id: number) => (db.prepare('SELECT print_status FROM packages WHERE id = ?').get(id) as any).print_status;
  try {
    const srv = await entra(1), ea = await entra(1), eb = await entra(2);
    // desligada: recusa e não cria nada
    assert.equal((await call('servidor', '/api/print-pushes', { stationId: 1, packageIds: p }, srv)).st, 409);
    assert.equal((await call('servidor', '/api/print-pushes', { stationId: 3, packageIds: p }, srv)).st, 400);
    // quem envia, logado na mesma bancada, não conta como bancada ligada
    await call('servidor', '/api/print-pushes/next', {}, srv);
    assert.deepEqual((await call('servidor', '/api/print-pushes/stations?nav=servidor', undefined, srv)).j.map((s: any) => [s.name, s.online]), [['A', false], ['B', false]]);
    for (const c of [ea, eb]) assert.equal((await call('estacao', '/api/print-pushes/next', { printer: 'Zebra' }, c)).j.push, null);
    const env = (await call('servidor', '/api/print-pushes', { stationId: 1, packageIds: [p[0], p[1]] }, srv)).j; assert.equal(env.total, 2, JSON.stringify(env)); assert.equal(st(p[0]), 'na_fila');
    assert.match((await call('servidor', '/api/print-pushes', { stationId: 2, packageIds: [p[0]] }, srv)).j.errors[0].message, /já está na fila da estação A/);
    assert.equal((await call('servidor', '/api/print-pushes/next', {}, srv)).j.push, null);
    assert.equal((await call('estacao', '/api/print-pushes/next', {}, eb)).j.push, null);
    const [x, y] = await Promise.all([call('estacao', '/api/print-pushes/next', {}, ea), call('estacao', '/api/print-pushes/next', {}, ea)]);
    const pego = [x.j.push, y.j.push].filter(Boolean); assert.equal(pego.length, 1); assert.equal(pego[0].id, env.pushId);
    assert.equal((await call('estacao', `/api/print-pushes/${env.pushId}/done`, { ok: true }, eb)).st, 404);
    assert.equal((await call('estacao', `/api/print-pushes/${env.pushId}/done`, { ok: true }, ea)).j.status, 'impressa');
    await call('estacao', `/api/print-pushes/${env.pushId}/done`, { ok: false }, ea); assert.equal(st(p[0]), 'enviado');
    // bancada também envia, inclusive para o computador do servidor
    const v = (await call('estacao', '/api/print-pushes', { stationId: 1, packageIds: [p[1]], reason: 'teste' }, eb)).j; assert.equal(v.total, 1, JSON.stringify(v));
    assert.equal((await call('servidor', '/api/print-pushes/next', {}, srv)).j.push.id, v.pushId); await call('servidor', `/api/print-pushes/${v.pushId}/done`, { ok: true }, srv);
    // já impresso pede motivo
    const re = (await call('servidor', '/api/print-pushes', { stationId: 1, packageIds: [p[0]] }, srv)).j; assert.equal(re.pushId, null); assert.equal(re.errors[0].needsReason, true);
    // falha na estação aparece para o servidor e no pedido
    const f = (await call('servidor', '/api/print-pushes', { stationId: 2, packageIds: [p[2]] }, srv)).j; await call('estacao', '/api/print-pushes/next', {}, eb);
    await call('estacao', `/api/print-pushes/${f.pushId}/done`, { ok: false, error: 'QZ fechado' }, eb);
    const s = (await call('servidor', '/api/print-pushes/status', { ids: [f.pushId] }, srv)).j[0]; assert.deepEqual([s.status, s.error, st(p[2])], ['falhou', 'QZ fechado', 'falhou']);
    // começou e não respondeu: vira falha, mas a confirmação atrasada ainda vale
    const g = (await call('servidor', '/api/print-pushes', { stationId: 2, packageIds: [p[2]] }, srv)).j; await call('estacao', '/api/print-pushes/next', {}, eb);
    db.prepare("UPDATE print_pushes SET claimed_at = '2026-01-01T00:00:00Z' WHERE id = ?").run(g.pushId);
    assert.match((await call('servidor', '/api/print-pushes/status', { ids: [g.pushId] }, srv)).j[0].error, /Confira o papel/);
    await call('estacao', `/api/print-pushes/${g.pushId}/done`, { ok: true }, eb); assert.equal(st(p[2]), 'enviado');
    // loja desconectada sai do filtro de Pedidos
    const lojas = async () => (await call('servidor', '/api/orders/counts', undefined, srv)).j.shops.map((l: any) => l.name);
    assert.deepEqual(await lojas(), ['Saiu', 'viva']);
    b.db.prepare("INSERT INTO channel_accounts(channel,name,external_id,updated_at,disconnected_at) VALUES ('shopee','saiu','91','t','t')").run();
    assert.deepEqual(await lojas(), ['viva']);
  } finally { await new Promise(r => { app.closeAllConnections(); app.close(r); }); }
});
