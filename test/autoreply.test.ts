import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import type { DB } from '../src/db.ts';
import { defaultConfig, isOpen, offHoursWindow, runAutoReply, saveConfig, getConfig } from '../src/domain/autoreply.ts';
import type { Incoming, Source, AutoReplyConfig } from '../src/domain/autoreply.ts';

// Horários em Brasília (UTC-3). 07/12/2026 é segunda-feira.
const BR = (s: string) => Date.parse(s + '-03:00');
const adm = { userId: 1, role: 'administrador' as const, stationId: null };

function setup(over: Partial<AutoReplyConfig> = {}) {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO users(id, username, name, role, pass_hash, created_at) VALUES (1,'adm','Adm','administrador','x',?)").run(new Date().toISOString());
  const cfg = { ...defaultConfig(), enabled: true, mode: 'real' as const, activeSince: '2026-12-01T00:00:00.000Z', ...over };
  db.prepare("INSERT INTO settings(key, value) VALUES ('autoreply', ?)").run(JSON.stringify(cfg));
  return db;
}
function fake(items: Incoming[]) {
  const sent: { inc: Incoming; text: string }[] = [];
  const src: Source = {
    ready: () => null,
    list: async (channel, account, kind) => items.filter(i => i.channel === channel && i.account === account && i.kind === kind),
    reply: async (inc, text) => { sent.push({ inc, text }); return null; },
  };
  return { src, sent };
}
const msg = (o: Partial<Incoming>): Incoming => ({ kind: 'ml_posvenda', channel: 'mercadolivre', account: 'zeta', ref: 'pack:1', replyTo: '1', buyer: 'ID 9', buyerId: '9', text: 'oi', at: BR('2026-12-07T18:00:00'), ...o });
const log = (db: DB) => db.prepare('SELECT ref, status, simulated FROM autoreply_log ORDER BY id').all().map(r => ({ ...r })) as any[];

test('resposta automática: expediente seg–sex 7h–17h, fim de semana e feriado contam como fora', () => {
  const cfg = defaultConfig();
  assert.equal(isOpen(cfg, BR('2026-12-08T12:00:00')), true, 'terça meio-dia é expediente');
  assert.equal(isOpen(cfg, BR('2026-12-08T17:00:00')), false, '17h já é fora');
  assert.equal(offHoursWindow(cfg, BR('2026-12-08T12:00:00')), null);
  assert.equal(offHoursWindow(cfg, BR('2026-12-07T22:00:00')), BR('2026-12-07T17:00:00'), 'segunda 22h: período começou 17h');
  assert.equal(offHoursWindow(cfg, BR('2026-12-08T06:59:00')), BR('2026-12-07T17:00:00'), 'madrugada continua o mesmo período');
  assert.equal(offHoursWindow(cfg, BR('2026-12-12T10:00:00')), BR('2026-12-11T17:00:00'), 'sábado: período começou sexta 17h');
  assert.equal(offHoursWindow(cfg, BR('2026-12-25T10:00:00')), BR('2026-12-24T17:00:00'), 'Natal (sexta) é feriado');
});

test('resposta automática: responde uma vez por conversa, só o que chegou no período, e pula mediação', async () => {
  const db = setup();
  const { src, sent } = fake([
    msg({ ref: 'pack:1', replyTo: '1', at: BR('2026-12-07T18:00:00') }),
    msg({ ref: 'pack:2', replyTo: '2', at: BR('2026-12-07T16:30:00') }),                    // chegou no expediente: fica para a equipe
    msg({ ref: 'pack:3', replyTo: '3', at: BR('2026-12-07T19:00:00'), skip: 'mediação aberta' }),
    msg({ kind: 'ml_pergunta', ref: 'comprador:7', replyTo: 'q1', at: BR('2026-12-07T20:00:00') }),
    msg({ kind: 'ml_pergunta', ref: 'comprador:7', replyTo: 'q2', at: BR('2026-12-07T21:00:00') }), // 2ª pergunta do mesmo comprador
    msg({ channel: 'shopee', kind: 'shopee_chat', account: 'delta', ref: 'conversa:5', replyTo: '5' }), // loja não marcada
  ]);
  const r = await runAutoReply(db, src, BR('2026-12-07T22:00:00'));
  assert.equal(r.replied, 2);
  assert.deepEqual(sent.map(s => s.inc.replyTo).sort(), ['1', 'q1'], 'só a 1ª pergunta do comprador e o pack do período');
  assert.equal(sent[0].text, defaultConfig().text);
  assert.deepEqual(log(db).find(l => l.ref === 'pack:3'), { ref: 'pack:3', status: 'pulado', simulated: 0 });
  // segunda passada no mesmo período: nada de novo
  const r2 = await runAutoReply(db, src, BR('2026-12-07T22:02:00'));
  assert.equal(r2.replied, 0); assert.equal(sent.length, 2);
  // no período seguinte (terça 17h em diante) a mesma conversa pode receber de novo
  const { src: src3, sent: sent3 } = fake([msg({ ref: 'pack:1', replyTo: '1', at: BR('2026-12-08T18:00:00') })]);
  await runAutoReply(db, src3, BR('2026-12-08T18:05:00'));
  assert.equal(sent3.length, 1);
});

test('resposta automática: não faz nada desligada, no expediente, nem responde o acumulado de antes de ligar', async () => {
  const off = setup({ enabled: false });
  const a = fake([msg({})]);
  await runAutoReply(off, a.src, BR('2026-12-07T22:00:00'));
  assert.equal(a.sent.length, 0);

  const day = setup();
  const b = fake([msg({ at: BR('2026-12-08T09:00:00') })]);
  const rb = await runAutoReply(day, b.src, BR('2026-12-08T10:00:00'));
  assert.equal(rb.offHours, false); assert.equal(b.sent.length, 0);

  const late = setup({ activeSince: new Date(BR('2026-12-07T21:00:00')).toISOString() });
  const c = fake([msg({ ref: 'pack:1', at: BR('2026-12-07T18:00:00') }), msg({ ref: 'pack:2', replyTo: '2', at: BR('2026-12-07T21:30:00') })]);
  await runAutoReply(late, c.src, BR('2026-12-07T22:00:00'));
  assert.deepEqual(c.sent.map(s => s.inc.ref), ['pack:2'], 'mensagem anterior a ligar não é respondida');
});

test('resposta automática: modo teste só registra; falha de envio não repete', async () => {
  const db = setup({ mode: 'teste' });
  const { src, sent } = fake([msg({})]);
  const r = await runAutoReply(db, src, BR('2026-12-07T22:00:00'));
  assert.equal(r.simulated, 1); assert.equal(sent.length, 0);
  assert.deepEqual(log(db), [{ ref: 'pack:1', status: 'simulado', simulated: 1 }]);

  const db2 = setup();
  let calls = 0;
  const failing: Source = { ready: () => null, list: async (_c, acc, kind) => acc === 'zeta' && kind === 'ml_posvenda' ? [msg({})] : [], reply: async () => { calls++; throw new Error('rede'); } };
  await runAutoReply(db2, failing, BR('2026-12-07T22:00:00'));
  await runAutoReply(db2, failing, BR('2026-12-07T22:02:00'));
  assert.equal(calls, 1, 'não tenta de novo sozinho');
  assert.equal(log(db2)[0].status, 'falhou');
});

test('resposta automática: configuração só do administrador; ligar/mudar de modo reinicia o "desde"', () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO users(id, username, name, role, pass_hash, created_at) VALUES (1,'adm','Adm','administrador','x',?)").run(new Date().toISOString());
  const sup = { userId: 1, role: 'supervisor' as const, stationId: null };
  assert.throws(() => saveConfig(db, sup, { enabled: true }), /administrador/);
  assert.equal(getConfig(db).enabled, false, 'começa desligada');
  const c1 = saveConfig(db, adm, { enabled: true });
  assert.equal(c1.mode, 'teste', 'ao ligar começa em modo teste'); assert.ok(c1.activeSince);
  assert.throws(() => saveConfig(db, adm, { text: 'x'.repeat(351) }), /350/);
  assert.throws(() => saveConfig(db, adm, { week: [null, { from: '18:00', to: '07:00' }, null, null, null, null, null] }), /depois do início/);
  assert.deepEqual(getConfig(db).accounts.filter(a => a.includes('delta')), [], 'delta fica de fora por padrão');
});
