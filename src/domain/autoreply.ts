// Resposta automática fora do expediente — regras, horário e registro.
// As chamadas aos marketplaces ficam em providers/messages.ts (contrato Source), para dar para testar com fontes falsas.
//
// Regras (definidas pelo usuário em 08/12/2026):
//  - Só o administrador configura. Começa DESLIGADA; ao ligar entra em MODO TESTE (só registra o que responderia).
//  - Responde UMA vez por conversa em cada período fora do expediente (pergunta ML: uma vez por comprador).
//  - Só responde mensagem recebida DENTRO do período fora do expediente atual e depois de ligar/mudar de modo
//    (nunca responde o acumulado antigo).
//  - Não responde conversa com mediação/reclamação/devolução aberta, nem conversa cuja última mensagem é da loja.
//  - O registro é gravado ANTES de enviar: se o sistema cair no meio, não manda duas vezes.
import type { DB } from '../db.ts';
import { now, audit, getSetting } from '../db.ts';
import type { Actor } from './errors.ts';
import { AppError, requireRole } from './errors.ts';

export type Kind = 'ml_pergunta' | 'ml_posvenda' | 'shopee_chat';
export type Interval = { from: string; to: string };
export type AutoReplyConfig = {
  enabled: boolean;
  mode: 'teste' | 'real';
  activeSince: string | null;              // quando ligou / mudou de modo: nada recebido antes disso é respondido
  week: (Interval | null)[];               // 0 = domingo … 6 = sábado; null = dia sem expediente
  holidays: string[];                      // AAAA-MM-DD (dia inteiro fora do expediente)
  text: string;
  kinds: Record<Kind, boolean>;
  accounts: string[];                      // "mercadolivre:epsilon", "shopee:epsilon"
};

/** Mensagem recebida que talvez mereça resposta. */
export type Incoming = {
  kind: Kind; channel: 'mercadolivre' | 'shopee'; account: string;
  ref: string;                 // identifica a conversa: comprador (pergunta), pack (pós-venda) ou conversa (Shopee)
  replyTo: string;             // o que a fonte precisa para responder (id da pergunta, pack, conversa)
  buyer: string | null;        // apelido ou ID do marketplace — nada além disso
  buyerId: string | null;
  text: string;                // mensagem do comprador (só um trecho vai para o registro)
  at: number;                  // quando o comprador mandou (ms)
  skip?: string | null;        // motivo para NÃO responder (mediação aberta etc.)
};
export interface Source {
  /** Mensagens ainda sem resposta da loja, recebidas a partir de `sinceMs`. */
  list(channel: string, account: string, kind: Kind, sinceMs: number): Promise<Incoming[]>;
  /** Envia a resposta. Devolve observação (ex.: "não deu para deixar como não lida"). */
  reply(inc: Incoming, text: string): Promise<string | null>;
  /** Contas que podem ser usadas agora (ex.: só se este sistema for o dono dos tokens). Erro = motivo. */
  ready(channel: string, account: string): string | null;
}

export const MAX_TEXT = 350; // limite do ML para mensagem do vendedor no pós-venda (o menor dos três canais)
export const KEEP_DAYS = 90;
const SETTING = 'autoreply';
const STATUS_SETTING = 'autoreply_status';
const TZ_OFFSET_MIN = -180; // Brasília (sem horário de verão desde 2019)

export const DEFAULT_TEXT = 'Olá! Nosso atendimento é de segunda a sexta, das 7h às 17h. Recebemos sua mensagem e respondemos assim que voltarmos. Obrigado!';
// Feriados nacionais (dá para editar na tela; os municipais/estaduais o administrador acrescenta)
const DEFAULT_HOLIDAYS = ['2026-12-25', '2027-01-01', '2027-02-08', '2027-02-09', '2027-03-26', '2027-04-21', '2027-05-01', '2027-05-27',
  '2027-09-07', '2027-10-12', '2027-11-02', '2027-11-15', '2027-11-20', '2027-12-25'];
export const DEFAULT_ACCOUNTS = ['mercadolivre:epsilon', 'mercadolivre:zeta', 'mercadolivre:beta', 'mercadolivre:alfa', 'mercadolivre:omegapet',
  'shopee:epsilon', 'shopee:zeta', 'shopee:beta', 'shopee:alfa', 'shopee:omega pet'];

export function defaultConfig(): AutoReplyConfig {
  const day = { from: '07:00', to: '17:00' };
  return { enabled: false, mode: 'teste', activeSince: null, week: [null, day, day, day, day, day, null], holidays: [...DEFAULT_HOLIDAYS],
    text: DEFAULT_TEXT, kinds: { ml_pergunta: true, ml_posvenda: true, shopee_chat: true }, accounts: [...DEFAULT_ACCOUNTS] };
}

export function getConfig(db: DB): AutoReplyConfig {
  const raw = getSetting(db, SETTING, '');
  if (!raw) return defaultConfig();
  try { return { ...defaultConfig(), ...JSON.parse(raw) }; } catch { return defaultConfig(); }
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Valida e grava. Ligar ou trocar de modo reinicia `activeSince` (não responde nada recebido antes). */
export function saveConfig(db: DB, actor: Actor, body: any): AutoReplyConfig {
  requireRole(actor, 'administrador');
  const cur = getConfig(db);
  const text = String(body.text ?? cur.text).trim();
  if (text.length < 10) throw new AppError('DADOS', 'Escreva a mensagem (mínimo 10 caracteres).');
  if (text.length > MAX_TEXT) throw new AppError('DADOS', `A mensagem passou de ${MAX_TEXT} caracteres (limite do Mercado Livre).`);
  const week = Array.isArray(body.week) && body.week.length === 7 ? body.week.map((d: any, i: number) => {
    if (!d) return null;
    if (!HHMM.test(d.from) || !HHMM.test(d.to)) throw new AppError('DADOS', `Horário inválido em ${DIAS[i]}. Use HH:MM.`);
    if (d.from >= d.to) throw new AppError('DADOS', `Em ${DIAS[i]} o fim do expediente precisa ser depois do início.`);
    return { from: d.from, to: d.to };
  }) : cur.week;
  const holidays = Array.isArray(body.holidays) ? [...new Set(body.holidays.map((h: any) => String(h).trim()).filter(Boolean))] as string[] : cur.holidays;
  for (const h of holidays) if (!DATE.test(h)) throw new AppError('DADOS', `Feriado inválido: ${h}. Use dd/mm/aaaa.`);
  const kinds = { ...cur.kinds, ...(body.kinds ?? {}) } as Record<Kind, boolean>;
  const accounts = Array.isArray(body.accounts) ? body.accounts.map(String) : cur.accounts;
  const enabled = body.enabled != null ? !!body.enabled : cur.enabled;
  const mode = body.mode === 'real' || body.mode === 'teste' ? body.mode : cur.mode;
  const restart = (enabled && !cur.enabled) || mode !== cur.mode;
  const next: AutoReplyConfig = { enabled, mode, activeSince: restart ? now() : cur.activeSince, week, holidays: holidays.sort(), text, kinds, accounts };
  db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(SETTING, JSON.stringify(next));
  audit(db, { userId: actor.userId, action: 'resposta_automatica.config', details: { enabled, mode, kinds, accounts: accounts.length } });
  return next;
}

const DIAS = ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'];

// ---------------------------------------------------------------- horário
/** Hora local de Brasília como partes (sem depender do fuso do PC). */
function local(ms: number) {
  const d = new Date(ms + TZ_OFFSET_MIN * 60_000);
  return { dow: d.getUTCDay(), date: d.toISOString().slice(0, 10), hhmm: d.toISOString().slice(11, 16) };
}
export function isOpen(cfg: AutoReplyConfig, ms: number) {
  const l = local(ms);
  if (cfg.holidays.includes(l.date)) return false;
  const d = cfg.week[l.dow];
  return !!d && l.hhmm >= d.from && l.hhmm < d.to;
}
/**
 * Se agora é fora do expediente, devolve o início deste período (o minuto em que o expediente acabou).
 * Expediente = null. Procura até 30 dias para trás.
 */
export function offHoursWindow(cfg: AutoReplyConfig, nowMs: number): number | null {
  if (isOpen(cfg, nowMs)) return null;
  const minute = 60_000;
  let t = Math.floor(nowMs / minute) * minute;
  const limit = t - 30 * 86_400_000;
  while (t > limit) {
    if (isOpen(cfg, t - minute)) return t;
    t -= minute;
  }
  return limit;
}
/** Próximo início de expediente (para mostrar na tela). */
export function nextOpen(cfg: AutoReplyConfig, nowMs: number): number | null {
  const minute = 60_000;
  let t = Math.ceil(nowMs / minute) * minute;
  for (let i = 0; i < 30 * 1440; i++, t += minute) if (isOpen(cfg, t)) return t;
  return null;
}

// ---------------------------------------------------------------- execução
const flights = new WeakMap<object, Promise<RunResult>>();
export type RunResult = { at: string; offHours: boolean; windowStart: string | null; checked: number; replied: number; simulated: number; skipped: number; errors: string[] };

/** Uma passada. Nunca roda duas ao mesmo tempo (o timer chama a cada 2 min). */
export function runAutoReply(db: DB, source: Source, nowMs = Date.now()): Promise<RunResult> {
  const cur = flights.get(db);
  if (cur) return cur;
  const work = pass(db, source, nowMs).finally(() => flights.delete(db));
  flights.set(db, work);
  return work;
}

async function pass(db: DB, source: Source, nowMs: number): Promise<RunResult> {
  const cfg = getConfig(db);
  const res: RunResult = { at: new Date(nowMs).toISOString(), offHours: false, windowStart: null, checked: 0, replied: 0, simulated: 0, skipped: 0, errors: [] };
  cleanup(db, nowMs);
  const win = offHoursWindow(cfg, nowMs);
  res.offHours = win != null;
  res.windowStart = win != null ? new Date(win).toISOString() : null;
  if (!cfg.enabled || win == null) { saveStatus(db, res); return res; }
  const since = Math.max(win, cfg.activeSince ? Date.parse(cfg.activeSince) : nowMs);
  const simulated = cfg.mode !== 'real' ? 1 : 0;
  const plan: [Kind, 'mercadolivre' | 'shopee'][] = [['ml_pergunta', 'mercadolivre'], ['ml_posvenda', 'mercadolivre'], ['shopee_chat', 'shopee']];
  for (const [kind, channel] of plan) {
    if (!cfg.kinds[kind]) continue;
    for (const key of cfg.accounts.filter(a => a.startsWith(channel + ':'))) {
      const account = key.slice(channel.length + 1);
      const why = source.ready(channel, account);
      if (why) { res.errors.push(`${channel}/${account}: ${why}`); continue; }
      let list: Incoming[];
      try { list = await source.list(channel, account, kind, since); }
      catch (e: any) { res.errors.push(`${channel}/${account} (${kind}): ${String(e?.message ?? e).slice(0, 200)}`); continue; }
      // mais antigas primeiro: a primeira pergunta do comprador é a que recebe a resposta
      for (const inc of list.filter(i => i.at >= since).sort((a, b) => a.at - b.at)) {
        res.checked++;
        const base = [now(), res.windowStart, simulated, channel, account, kind, inc.ref, inc.buyer, excerpt(inc.text), new Date(inc.at).toISOString()];
        if (inc.skip) {
          const r = db.prepare(`INSERT OR IGNORE INTO autoreply_log(created_at,window_start,simulated,channel,account,kind,ref,buyer,excerpt,message_at,reply,status,detail)
            VALUES (?,?,?,?,?,?,?,?,?,?,NULL,'pulado',?)`).run(...base, inc.skip);
          if (r.changes) res.skipped++;
          continue;
        }
        // reserva a conversa ANTES de enviar (chave única = uma vez por conversa neste período)
        const r = db.prepare(`INSERT OR IGNORE INTO autoreply_log(created_at,window_start,simulated,channel,account,kind,ref,buyer,excerpt,message_at,reply,status,detail)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,NULL)`).run(...base, cfg.text, simulated ? 'simulado' : 'enviando');
        if (!r.changes) continue; // já respondida (ou simulada) neste período
        const id = Number(r.lastInsertRowid);
        if (simulated) { res.simulated++; continue; }
        try {
          const note = await source.reply(inc, cfg.text);
          db.prepare("UPDATE autoreply_log SET status='enviado', detail=? WHERE id=?").run(note, id);
          res.replied++;
        } catch (e: any) {
          // não tenta de novo sozinho: pode ter chegado ao comprador mesmo com erro de rede
          db.prepare("UPDATE autoreply_log SET status='falhou', detail=? WHERE id=?").run(String(e?.message ?? e).slice(0, 300), id);
          res.errors.push(`${channel}/${account}: falha ao responder ${inc.ref}`);
        }
      }
    }
  }
  saveStatus(db, res);
  return res;
}

function excerpt(t: string) { const s = String(t ?? '').replace(/\s+/g, ' ').trim(); return s.length > 140 ? s.slice(0, 137) + '…' : s; }
function cleanup(db: DB, nowMs: number) {
  db.prepare('DELETE FROM autoreply_log WHERE created_at < ?').run(new Date(nowMs - KEEP_DAYS * 86_400_000).toISOString());
}
function saveStatus(db: DB, r: RunResult) {
  db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(STATUS_SETTING, JSON.stringify(r));
}

/** Dados da tela (somente administrador). */
export function autoReplyView(db: DB, actor: Actor, accounts: { channel: string; name: string }[], nowMs = Date.now()) {
  requireRole(actor, 'administrador');
  const cfg = getConfig(db);
  const win = offHoursWindow(cfg, nowMs);
  let status: RunResult | null = null;
  try { status = JSON.parse(getSetting(db, STATUS_SETTING, '') || 'null'); } catch { }
  const log = db.prepare('SELECT * FROM autoreply_log ORDER BY id DESC LIMIT 300').all();
  return { config: cfg, maxText: MAX_TEXT, keepDays: KEEP_DAYS, offHours: win != null, windowStart: win != null ? new Date(win).toISOString() : null,
    nextOpen: win != null ? (nextOpen(cfg, nowMs) ? new Date(nextOpen(cfg, nowMs)!).toISOString() : null) : null,
    accounts: accounts.filter(a => a.channel === 'mercadolivre' || a.channel === 'shopee').map(a => ({ key: `${a.channel}:${a.name}`, channel: a.channel, name: a.name })),
    status, log };
}
