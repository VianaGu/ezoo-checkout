import type { DB } from '../db.ts';
import { tx, now, audit } from '../db.ts';
import type { OrderProvider } from '../providers/types.ts';
import { AppError } from './errors.ts';
import type { Actor } from './errors.ts';
import { confirmBatchPrinted, printPackagesBatch } from './printing.ts';

/**
 * Envio de impressões de um computador para outra bancada (qualquer um envia). O servidor prepara o lote (mesmo caminho da lista de Pedidos) e deixa
 * na fila da estação; a janela do Checkout aberta lá busca a cada 3 s, imprime na impressora dela e devolve o resultado.
 * Cada lote é entregue uma vez só e nunca para o navegador que mandou (`origem`), mesmo logado na mesma bancada. Situações: aguardando -> imprimindo -> impressa | falhou.
 */
const VISTA_MS = 90_000;          // estação conta como ligada se buscou nos últimos 90 s
const SEM_BUSCAR_MS = 10 * 60_000; // ninguém buscou: desiste, para não imprimir de surpresa horas depois
const SEM_RESPOSTA_MS = 5 * 60_000;
const inicio = Date.now();
type Vista = { at: number; user: string; printer: string };
const vistas = new WeakMap<DB, Map<string, Vista>>();
/** Chave: bancada|navegador (dois computadores podem estar na mesma bancada). */
const mapa = (db: DB) => { let m = vistas.get(db); if (!m) vistas.set(db, m = new Map()); return m; };
/** Última vez que alguém, fora o navegador `menos`, buscou por esta bancada. */
function ultimaVista(db: DB, stationId: number, menos: string | null): Vista | null {
  let r: Vista | null = null;
  for (const [k, v] of mapa(db)) if (k.startsWith(`${stationId}|`) && k !== `${stationId}|${menos}` && (!r || v.at > r.at)) r = v;
  return r;
}

function falharTrabalhos(db: DB, push: any, error: string, userId: number | null) {
  for (const j of db.prepare("SELECT id, package_id FROM print_jobs WHERE batch_id = ? AND status = 'na_fila'").all(push.batch_id) as any[]) {
    const n = (db.prepare('SELECT COALESCE(MAX(attempt_no),0)+1 AS n FROM print_attempts WHERE job_id = ?').get(j.id) as any).n;
    db.prepare("INSERT INTO print_attempts(job_id, attempt_no, status, driver, error, user_id, created_at) VALUES (?,?, 'falhou', 'servidor', ?, ?, ?)").run(j.id, n, error, userId, now());
    db.prepare("UPDATE print_jobs SET status = 'falhou', updated_at = ? WHERE id = ?").run(now(), j.id);
    db.prepare("UPDATE packages SET print_status = 'falhou' WHERE id = ?").run(j.package_id);
  }
}

function vencer(db: DB, t = Date.now()) {
  const abertos = db.prepare("SELECT * FROM print_pushes WHERE status IN ('aguardando','imprimindo')").all() as any[];
  for (const p of abertos) {
    if (p.status === 'aguardando' && t - Date.parse(p.created_at) > SEM_BUSCAR_MS && t - (ultimaVista(db, p.station_id, p.origem)?.at ?? inicio) > SEM_BUSCAR_MS) tx(db, () => {
      const e = 'A estação não buscou a impressão em 10 minutos (Checkout fechado lá?). Nada foi impresso.';
      db.prepare("UPDATE print_pushes SET status = 'falhou', error = ?, finished_at = ? WHERE id = ?").run(e, now(), p.id);
      falharTrabalhos(db, p, e, null);
    });
    // Aqui pode ter saído papel: os trabalhos continuam "na fila" e a confirmação atrasada ainda vale.
    if (p.status === 'imprimindo' && t - Date.parse(p.claimed_at) > SEM_RESPOSTA_MS)
      db.prepare("UPDATE print_pushes SET status = 'falhou', error = ?, finished_at = ? WHERE id = ?").run('A estação começou a imprimir e não confirmou. Confira o papel antes de mandar de novo.', now(), p.id);
  }
}

/** Estações que podem receber, com quem está ligada agora. */
export function listPushStations(db: DB, origem = '') {
  vencer(db);
  return (db.prepare("SELECT id, name, printer_name FROM stations WHERE active = 1 AND printer_driver IN ('navegador','agente_local') ORDER BY name").all() as any[]).map(s => {
    const v = ultimaVista(db, s.id, origem);
    const fila = (db.prepare("SELECT COALESCE(SUM(total),0) AS n FROM print_pushes WHERE station_id = ? AND status IN ('aguardando','imprimindo')").get(s.id) as any).n;
    return { id: s.id, name: s.name, online: !!v && Date.now() - v.at < VISTA_MS, user: v?.user ?? null, printer: v?.printer || s.printer_name || null, fila };
  });
}

/** Prepara um lote e põe na fila da estação. */
export async function pushToStation(db: DB, actor: Actor, stationId: number, packageIds: number[], origem: string, dataDir: string, provider?: OrderProvider, reason?: string) {
  const st = listPushStations(db, origem).find(s => s.id === stationId);
  if (!st) throw new AppError('ESTACAO_INVALIDA', 'Esta estação não recebe impressões (confira em Configurações).', 400);
  if (!st.online) throw new AppError('ESTACAO_DESLIGADA', `A estação ${st.name} não está com o Checkout aberto. Nada foi enviado.`, 409);
  const naFila = db.prepare(`SELECT o.order_number, s.name FROM print_jobs j JOIN print_pushes u ON u.batch_id = j.batch_id JOIN stations s ON s.id = u.station_id
    JOIN packages p ON p.id = j.package_id JOIN orders o ON o.id = p.order_id WHERE j.package_id = ? AND j.status = 'na_fila' AND u.status IN ('aguardando','imprimindo') LIMIT 1`);
  const repetidos: { packageId: number; code: string; message: string; needsReason?: boolean }[] = []; const ids: number[] = [];
  for (const id of new Set(packageIds)) {
    const r = naFila.get(id) as any;
    if (r) repetidos.push({ packageId: id, code: 'JA_NA_FILA', message: `Pedido ${r.order_number} já está na fila da estação ${r.name}.` }); else ids.push(id);
  }
  // station_id = a estação de destino: é o modelo de etiqueta dela que vale
  const r = await printPackagesBatch(db, { ...actor, stationId }, ids, dataDir, provider, reason);
  const total = r.jobs.filter(j => j.status !== 'falhou').length;
  let pushId: number | null = null;
  if (r.batchId && total) {
    pushId = Number(db.prepare('INSERT INTO print_pushes(batch_id, station_id, total, created_by, created_at, origem) VALUES (?,?,?,?,?,?)').run(r.batchId, stationId, total, actor.userId, now(), origem).lastInsertRowid);
    audit(db, { userId: actor.userId, stationId: actor.stationId, action: 'impressao.enviada_para_estacao', entity: 'print_batch', entityId: r.batchId, details: { estacao: st.name, etiquetas: total } });
  }
  return { pushId, code: r.code, total, errors: [...repetidos, ...r.errors, ...r.jobs.filter(j => j.status === 'falhou').map(j => ({ packageId: 0, code: 'FALHOU', message: j.error ?? 'Falha ao preparar a etiqueta.' }))] };
}

/** A estação avisa que está ligada e pega o próximo lote dela (ou nada). */
export function claimPush(db: DB, actor: Actor & { name?: string }, origem: string, printer: string) {
  if (!actor.stationId) return { push: null };
  mapa(db).set(`${actor.stationId}|${origem}`, { at: Date.now(), user: String(actor.name ?? ''), printer: printer.slice(0, 120) });
  vencer(db);
  const p = db.prepare("UPDATE print_pushes SET status = 'imprimindo', claimed_at = ? WHERE id = (SELECT id FROM print_pushes WHERE station_id = ? AND status = 'aguardando' AND COALESCE(origem, '') <> ? ORDER BY id LIMIT 1) RETURNING id, batch_id, total, (SELECT name FROM users WHERE id = created_by) AS de").get(now(), actor.stationId, origem) as any;
  return { push: p ? { id: p.id, total: p.total, de: p.de, documentUrl: `/api/print-batches/${p.batch_id}/document` } : null };
}

/** A estação devolve o resultado do lote que pegou. */
export function finishPush(db: DB, actor: Actor, id: number, ok: boolean, error: string) {
  const p = db.prepare('SELECT * FROM print_pushes WHERE id = ?').get(id) as any;
  if (!p || p.station_id !== actor.stationId) throw new AppError('NAO_ENCONTRADO', 'Envio não encontrado nesta estação.', 404);
  if (p.status === 'impressa' || p.status === 'aguardando' || !p.claimed_at) return { ok: true, status: p.status };
  if (ok) confirmBatchPrinted(db, actor, p.batch_id);
  const msg = ok ? null : (error || 'A estação não conseguiu imprimir.').slice(0, 300);
  tx(db, () => {
    if (!ok) falharTrabalhos(db, p, msg!, actor.userId);
    db.prepare('UPDATE print_pushes SET status = ?, error = ?, finished_at = ? WHERE id = ?').run(ok ? 'impressa' : 'falhou', msg, now(), id);
  });
  return { ok: true, status: ok ? 'impressa' : 'falhou' };
}

export function pushStatus(db: DB, ids: number[]) {
  vencer(db);
  const q = db.prepare('SELECT id, status, total, error FROM print_pushes WHERE id = ?');
  return ids.map(i => q.get(i)).filter(Boolean);
}
