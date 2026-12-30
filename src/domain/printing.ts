import { mkdirSync, writeFileSync, copyFileSync, existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import type { OrderProvider } from '../providers/types.ts';
import { join } from 'node:path';
import type { DB } from '../db.ts';
import { tx, now, audit } from '../db.ts';
import { AppError } from './errors.ts';
import type { Actor } from './errors.ts';
import { assertOrderAllowed, assertPackageAllowed } from './shop-access.ts';

/**
 * Impressão. Status do trabalho: na_fila -> enviado | falhou.
 * "enviado" significa entregue ao driver; NÃO significa que a etiqueta saiu da impressora
 * (confirmation = 'sem_confirmacao_fisica' enquanto não houver agente com retorno físico).
 * Impressão NÃO é despacho: ship_status continua separado.
 *
 * Drivers:
 *  - simulado        : grava a etiqueta (HTML/ZPL interno) em DATA_DIR/etiquetas e marca como enviado.
 *  - simulado_falha  : sempre falha (para testar retry auditado).
 *  - navegador       : a bancada imprime pela janela do app (quiosque/impressora padrão, ou QZ Tray se escolhida neste PC).
 *  - agente_local    : QZ Tray obrigatório — a bancada manda direto para a impressora da estação pelo QZ; se o QZ falhar, a impressão falha.
 *  navegador e agente_local ficam "na_fila" até a bancada confirmar (/printed).
 */
export function createPrintJobInTx(db: DB, a: { packageId: number; sessionId: number | null; isReprint: boolean; reason?: string; actor: Actor }) {
  const st = a.actor.stationId ? (db.prepare('SELECT label_format FROM stations WHERE id = ?').get(a.actor.stationId) as any) : null;
  const ts = now();
  if (!a.isReprint && a.sessionId) {
    const ex = db.prepare('SELECT id FROM print_jobs WHERE session_id = ? AND is_reprint = 0').get(a.sessionId) as any;
    if (ex) return ex.id as number;
  }
  const r = db.prepare("INSERT INTO print_jobs(package_id, session_id, is_reprint, reason, format, status, station_id, created_by, created_at, updated_at) VALUES (?,?,?,?,?, 'na_fila', ?,?,?,?)")
    .run(a.packageId, a.sessionId, a.isReprint ? 1 : 0, a.reason ?? null, st?.label_format ?? 'pdf', a.actor.stationId, a.actor.userId, ts, ts);
  db.prepare("UPDATE packages SET print_status = 'na_fila' WHERE id = ?").run(a.packageId);
  return Number(r.lastInsertRowid);
}

export function labelData(db: DB, jobId: number) {
  return db.prepare(`SELECT j.id AS job_id, j.is_reprint, j.format, j.label_source, j.label_file, o.external_id, o.fulfill_external, p.volume_no, p.volume_total, p.tracking_code, p.label_ref, p.check_status,
                            o.order_number, o.platform, o.status AS order_status, s.name AS shop_name
                       FROM print_jobs j JOIN packages p ON p.id = j.package_id JOIN orders o ON o.id = p.order_id JOIN shops s ON s.id = o.shop_id
                      WHERE j.id = ?`).get(jobId) as any;
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

/** Etiqueta INTERNA de conferência (não é etiqueta de transporte do marketplace). */
export function renderLabelHtml(d: any) {
  return `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>Etiqueta ${esc(d.order_number)}</title>
<style>@page{size:100mm 150mm;margin:4mm}body{font-family:Arial,sans-serif;margin:0}.l{border:2px solid #000;padding:6mm;height:130mm;display:flex;flex-direction:column;gap:3mm}
.warn{border:2px dashed #000;padding:2mm;font-weight:bold;text-align:center}.big{font-size:20pt;font-weight:bold}.code{font-family:monospace;font-size:16pt;letter-spacing:2px}</style>
<div class="l"><div class="warn">ETIQUETA INTERNA SIMULADA — NÃO É ETIQUETA DE TRANSPORTE</div>
<div>Pedido</div><div class="big">${esc(d.order_number)}</div>
<div>${esc(d.platform)} · ${esc(d.shop_name)}</div>
<div class="big">Volume ${esc(d.volume_no)}/${esc(d.volume_total)}</div>
<div>Rastreio</div><div class="code">${esc(d.tracking_code || '—')}</div>
<div>Conferido ✔ · Trabalho #${esc(d.job_id)}${d.is_reprint ? ' · REIMPRESSÃO' : ''}</div></div>
<script>if(location.search.includes('print=1'))window.print()</script></html>`;
}

export function renderLabelZpl(d: any) {
  return `^XA^CI28^FO30,30^A0N,30,30^FDETIQUETA INTERNA SIMULADA^FS^FO30,80^A0N,50,50^FD${d.order_number}^FS^FO30,150^A0N,40,40^FDVolume ${d.volume_no}/${d.volume_total}^FS^FO30,210^BCN,100,Y,N,N^FD${d.tracking_code || d.order_number}^FS^XZ`;
}

export async function dispatchPrintJob(db: DB, jobId: number, actor: Actor, dataDir: string, provider?: OrderProvider) {
  const job = db.prepare('SELECT * FROM print_jobs WHERE id = ?').get(jobId) as any;
  if (!job) throw new AppError('NAO_ENCONTRADO', 'Trabalho de impressão não encontrado.', 404);
  const d = labelData(db, jobId);
  const st = job.station_id ? (db.prepare('SELECT * FROM stations WHERE id = ?').get(job.station_id) as any) : null;
  const driver = st?.printer_driver ?? 'simulado';
  let status: 'enviado' | 'falhou' = 'enviado'; let error: string | null = null;
  let source = 'interna'; let file: string | null = null;
  const official = !!provider?.labelsEnabled?.(d.external_id);

  // Validação antes de imprimir: etiqueta do volume certo, volume conferido, pedido não cancelado.
  if (d.check_status === 'excecao') { status = 'falhou'; error = 'Volume em exceção na supervisão.'; }
  else if (d.order_status === 'cancelado') { status = 'falhou'; error = 'Pedido cancelado — impressão bloqueada.'; }
  else if (driver === 'simulado_falha') { status = 'falhou'; error = 'Falha simulada da impressora (sem papel/offline).'; }
  else if (d.fulfill_external) { status = 'falhou'; error = 'Pedido de fulfillment (Full/FBA): a etiqueta não é impressa no galpão.'; }
  else {
    try {
      const dir = join(dataDir, 'etiquetas'); mkdirSync(dir, { recursive: true });
      const base = `job-${jobId}-${String(d.order_number).replace(/[^\w-]/g, '_')}-v${d.volume_no}`;
      if (official) {
        // Reimpressões usam primeiro uma cópia oficial previamente baixada. O Mercado Livre pode
        // deixar de disponibilizar o download após o envio ser entregue à transportadora.
        const cached = job.label_file && existsSync(job.label_file) ? job.label_file :
          (db.prepare(`SELECT label_file FROM print_jobs WHERE package_id=? AND id<>? AND label_source='oficial'
            AND label_file IS NOT NULL ORDER BY id DESC`).all(job.package_id, jobId) as any[]).find(x => existsSync(x.label_file))?.label_file;
        file = join(dir, `${base}.pdf`);
        if (cached) {
          if (cached !== file) copyFileSync(cached, file);
          else file = cached;
          source = 'oficial';
        } else {
          const lbl = await provider!.getShippingLabel(d.external_id, d.volume_no, { format: 'pdf', labelRef: d.label_ref });
          if (!lbl) throw new Error('A fonte não devolveu etiqueta.');
          if ((lbl as any).trackingCode) db.prepare('UPDATE packages SET tracking_code = COALESCE(tracking_code, ?) WHERE id = ?').run((lbl as any).trackingCode, job.package_id);
          if ((lbl as any).arranged) audit(db, { userId: actor.userId, stationId: actor.stationId, action: 'marketplace.envio_organizado_coleta', entity: 'package', entityId: job.package_id, details: { order: d.order_number } });
          writeFileSync(file, lbl.data); source = 'oficial';
        }
      } else {
        file = join(dir, `${base}.${job.format === 'zpl' ? 'zpl' : 'html'}`);
        writeFileSync(file, job.format === 'zpl' ? renderLabelZpl(d) : renderLabelHtml(d));
      }
    } catch (e: any) { status = 'falhou'; error = `Erro ao obter/gravar etiqueta${official ? ' oficial' : ''}: ${String(e.message).slice(0, 200)}`; }
  }
  // Navegador: o arquivo está pronto, mas só conta como enviado quando a bancada confirmar que mandou imprimir
  const finalStatus: 'na_fila' | 'enviado' | 'falhou' = status === 'enviado' && (driver === 'navegador' || driver === 'agente_local') ? 'na_fila' : status;
  tx(db, () => {
    const n = (db.prepare('SELECT COALESCE(MAX(attempt_no),0)+1 AS n FROM print_attempts WHERE job_id = ?').get(jobId) as any).n;
    db.prepare('INSERT INTO print_attempts(job_id, attempt_no, status, driver, error, user_id, created_at) VALUES (?,?,?,?,?,?,?)').run(jobId, n, finalStatus === 'na_fila' ? 'etiqueta_pronta' : status, driver, error, actor.userId, now());
    db.prepare('UPDATE print_jobs SET status = ?, updated_at = ?, label_source = ?, label_file = COALESCE(?, label_file) WHERE id = ?').run(finalStatus, now(), source, file, jobId);
    db.prepare('UPDATE packages SET print_status = ? WHERE id = ?').run(finalStatus, job.package_id);
    audit(db, { userId: actor.userId, stationId: actor.stationId, action: status === 'enviado' ? 'impressao.enviada' : 'impressao.falhou', entity: 'print_job', entityId: jobId, details: { driver, attempt: n, error, source } });
  });
  const b = db.prepare('SELECT batch_id FROM print_jobs WHERE id = ?').get(jobId) as any;
  return { jobId, status: finalStatus, error, source, driver, batchId: b?.batch_id ?? null, documentUrl: b?.batch_id ? `/api/print-batches/${b.batch_id}/document` : `/api/print-jobs/${jobId}/label`, labelUrl: `/api/print-jobs/${jobId}/label`, confirmation: 'sem_confirmacao_fisica' };
}

/** A bancada (navegador) confirma que mandou a etiqueta para a impressora. Ainda sem confirmação física. */
export function confirmBrowserPrint(db: DB, actor: Actor, jobId: number) {
  return tx(db, () => {
    const job = db.prepare('SELECT * FROM print_jobs WHERE id = ?').get(jobId) as any;
    if (!job) throw new AppError('NAO_ENCONTRADO', 'Trabalho de impressão não encontrado.', 404);
    if (job.status === 'enviado') return { ok: true, already: true };
    if (job.status !== 'na_fila') throw new AppError('ESTADO_INVALIDO', `Trabalho em ${job.status}: tente imprimir de novo.`, 409);
    const driver = (job.station_id ? (db.prepare('SELECT printer_driver FROM stations WHERE id = ?').get(job.station_id) as any)?.printer_driver : null) ?? 'navegador';
    const n = (db.prepare('SELECT COALESCE(MAX(attempt_no),0)+1 AS n FROM print_attempts WHERE job_id = ?').get(jobId) as any).n;
    db.prepare("INSERT INTO print_attempts(job_id, attempt_no, status, driver, user_id, created_at) VALUES (?,?, 'enviado', ?, ?, ?)").run(jobId, n, driver, actor.userId, now());
    db.prepare("UPDATE print_jobs SET status = 'enviado', updated_at = ? WHERE id = ?").run(now(), jobId);
    db.prepare("UPDATE packages SET print_status = 'enviado' WHERE id = ?").run(job.package_id);
    audit(db, { userId: actor.userId, stationId: actor.stationId, action: 'impressao.enviada', entity: 'print_job', entityId: jobId, details: { driver } });
    return { ok: true };
  });
}

/** Cria o trabalho de impressão de um volume pedido pela lista (valida tudo antes). */
function createListJobTx(db: DB, actor: Actor, packageId: number, reason?: string) {
  return tx(db, () => {
    const p = db.prepare('SELECT p.*, o.status AS order_status, o.fulfill_external, o.order_number FROM packages p JOIN orders o ON o.id = p.order_id WHERE p.id = ?').get(packageId) as any;
    if (!p) throw new AppError('NAO_ENCONTRADO', 'Volume não encontrado.', 404);
    assertOrderAllowed(db, actor, p.order_id);
    if (p.order_status === 'cancelado') throw new AppError('PEDIDO_CANCELADO', `Pedido ${p.order_number} está CANCELADO — não imprima.`, 409);
    if (p.fulfill_external) throw new AppError('FORA_ESCOPO', `Pedido ${p.order_number} é de fulfillment (Full/FBA).`, 409);
    if (p.order_status !== 'pronto' && p.check_status !== 'conferido') throw new AppError('FORA_ESCOPO', `Pedido ${p.order_number} não está pronto para envio (${p.order_status}).`, 409);
    if (p.check_status === 'excecao') throw new AppError('EM_SUPERVISAO', `Pedido ${p.order_number} está em exceção na supervisão.`, 409);
    const sent = db.prepare("SELECT 1 FROM print_jobs WHERE package_id = ? AND status = 'enviado' LIMIT 1").get(packageId);
    if (sent && (!reason || reason.trim().length < 3)) throw new AppError('JA_IMPRESSO', `A etiqueta do pedido ${p.order_number} já foi impressa. Para imprimir de novo informe o motivo.`, 409, { needsReason: true });
    const id = createPrintJobInTx(db, { packageId, sessionId: null, isReprint: !!sent, reason: sent ? reason!.trim() : undefined, actor });
    audit(db, { userId: actor.userId, stationId: actor.stationId, action: sent ? 'impressao.reimpressao' : 'impressao.pela_lista', entity: 'print_job', entityId: id, details: { packageId, checkStatus: p.check_status, reason } });
    return id as number;
  });
}

/** Agrupa trabalhos num lote (um documento só, contador n/N, código e data/hora do lote). */
export function newBatch(db: DB, actor: Actor, jobIds: number[]) {
  return tx(db, () => {
    const code = 'EZ' + Date.now().toString(36).toUpperCase() + Math.floor(Math.random() * 36).toString(36).toUpperCase();
    const r = db.prepare('INSERT INTO print_batches(code, total, station_id, created_by, created_at) VALUES (?,?,?,?,?)').run(code, jobIds.length, actor.stationId, actor.userId, now());
    const batchId = Number(r.lastInsertRowid);
    jobIds.forEach((j, i) => db.prepare('UPDATE print_jobs SET batch_id = ?, batch_seq = ? WHERE id = ?').run(batchId, i + 1, j));
    return { batchId, code, documentUrl: `/api/print-batches/${batchId}/document` };
  });
}

/**
 * Imprimir vários volumes de uma vez (lista de Pedidos). Volumes com problema ficam de fora e voltam como erro;
 * os demais saem num único documento, na ordem escolhida.
 */
export async function printPackagesBatch(db: DB, actor: Actor, packageIds: number[], dataDir: string, provider?: OrderProvider, reason?: string) {
  const errors: { packageId: number; code: string; message: string; needsReason?: boolean }[] = [];
  const jobIds: number[] = [];
  for (const pid of packageIds) {
    try { jobIds.push(createListJobTx(db, actor, pid, reason)); }
    catch (e: any) { if (e instanceof AppError) errors.push({ packageId: pid, code: e.code, message: e.message, needsReason: !!e.extra?.needsReason }); else throw e; }
  }
  if (!jobIds.length) return { batchId: null, code: null, documentUrl: null, jobs: [], errors };
  const batch = newBatch(db, actor, jobIds);
  const jobs = [];
  for (const j of jobIds) jobs.push(await dispatchPrintJob(db, j, actor, dataDir, provider));
  const printable = jobs.filter(j => j.status !== 'falhou').length;
  return { ...batch, documentUrl: printable ? batch.documentUrl : null, jobs, errors };
}

/** Imprimir um volume pela lista (lote de 1). */
export async function printFromList(db: DB, actor: Actor, packageId: number, dataDir: string, provider?: OrderProvider, reason?: string) {
  const r = await printPackagesBatch(db, actor, [packageId], dataDir, provider, reason);
  if (r.errors.length) { const e = r.errors[0]; throw new AppError(e.code, e.message, 409, e.needsReason ? { needsReason: true } : undefined); }
  return { ...r.jobs[0], batchId: r.batchId, documentUrl: r.documentUrl };
}

/** A bancada confirma que mandou o documento do lote para a impressora. */
export function confirmBatchPrinted(db: DB, actor: Actor, batchId: number) {
  const jobs = db.prepare("SELECT id FROM print_jobs WHERE batch_id = ? AND status = 'na_fila'").all(batchId) as any[];
  for (const j of jobs) confirmBrowserPrint(db, actor, j.id);
  db.prepare("UPDATE print_batches SET status = 'enviado', printed_at = ? WHERE id = ?").run(now(), batchId);
  return { ok: true, confirmed: jobs.length };
}

/** Quanto tempo o PDF da etiqueta fica guardado. Depois do despacho as lojas não entregam mais a etiqueta, então a
 *  reimpressão de pedido antigo depende desta cópia. Decisão do dono em 21/12/2026: 90 dias (antes 7). Tem nome/endereço do comprador. */
export const LABEL_RETENTION_DAYS = 90;

/** Apaga arquivos de etiqueta mais antigos que N dias (etiquetas oficiais têm dados pessoais). */
export function cleanupLabels(db: DB, dataDir: string, days = LABEL_RETENTION_DAYS) {
  const dir = join(dataDir, 'etiquetas'); if (!existsSync(dir)) return 0;
  const limit = Date.now() - days * 86400_000; let n = 0;
  for (const f of readdirSync(dir)) { const p = join(dir, f); try { if (statSync(p).mtimeMs < limit) { unlinkSync(p); n++; } } catch { } }
  db.prepare('DELETE FROM saved_labels WHERE saved_at < ?').run(new Date(limit).toISOString()); // índice das etiquetas guardadas do UpSeller
  if (n) db.prepare('UPDATE print_jobs SET label_file = NULL WHERE label_file IS NOT NULL AND updated_at < ?').run(new Date(limit).toISOString());
  return n;
}

/** Retry de trabalho com falha (mesmo trabalho, nova tentativa) — não repete a conferência. */
export async function retryPrintJob(db: DB, actor: Actor, jobId: number, dataDir: string, provider?: OrderProvider) {
  const job = db.prepare('SELECT * FROM print_jobs WHERE id = ?').get(jobId) as any;
  if (!job) throw new AppError('NAO_ENCONTRADO', 'Trabalho de impressão não encontrado.', 404);
  assertPackageAllowed(db, actor, job.package_id);
  if (job.status === 'enviado') throw new AppError('JA_ENVIADO', 'Trabalho já enviado. Para imprimir de novo use a reimpressão (com motivo).', 409);
  audit(db, { userId: actor.userId, stationId: actor.stationId, action: 'impressao.retry', entity: 'print_job', entityId: jobId });
  if (!job.batch_id) newBatch(db, actor, [jobId]);
  return dispatchPrintJob(db, jobId, actor, dataDir, provider);
}

/** Reimpressão auditada: novo trabalho marcado como reimpressão, com motivo obrigatório. */
export async function reprintPackage(db: DB, actor: Actor, packageId: number, reason: string, dataDir: string, provider?: OrderProvider) {
  if (!reason || reason.trim().length < 3) throw new AppError('JUSTIFICATIVA', 'Informe o motivo da reimpressão.', 400);
  assertPackageAllowed(db, actor, packageId);
  const jobId = tx(db, () => {
    const p = db.prepare('SELECT p.check_status, o.status FROM packages p JOIN orders o ON o.id = p.order_id WHERE p.id = ?').get(packageId) as any;
    if (!p) throw new AppError('NAO_ENCONTRADO', 'Volume não encontrado.', 404);
    if (p.check_status !== 'conferido') throw new AppError('NAO_CONFERIDO', 'Só é possível reimprimir etiqueta de volume conferido.', 409);
    if (p.status === 'cancelado') throw new AppError('PEDIDO_CANCELADO', 'Pedido cancelado — reimpressão bloqueada.', 409);
    const id = createPrintJobInTx(db, { packageId, sessionId: null, isReprint: true, reason: reason.trim(), actor });
    audit(db, { userId: actor.userId, stationId: actor.stationId, action: 'impressao.reimpressao', entity: 'print_job', entityId: id, details: { packageId, reason } });
    return id;
  });
  newBatch(db, actor, [jobId]);
  return dispatchPrintJob(db, jobId, actor, dataDir, provider);
}
