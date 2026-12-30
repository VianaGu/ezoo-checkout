import type { DB } from '../db.ts';
import { tx, now, audit } from '../db.ts';
import type { OrderProvider } from '../providers/types.ts';
import { ProviderUnavailableError } from '../providers/types.ts';
import { orderHash } from './sync.ts';
import { AppError, requireRole } from './errors.ts';
import type { Actor } from './errors.ts';
import { canSeeOrder, assertPackageAllowed } from './shop-access.ts';
import { createPrintJobInTx, dispatchPrintJob, newBatch } from './printing.ts';

export type ScanResult = 'ok' | 'desconhecido' | 'ambiguo' | 'item_errado' | 'excesso' | 'pedido_cancelado' | 'codigo_de_pedido';

const ERROR_RESULTS = new Set<ScanResult>(['desconhecido', 'ambiguo', 'item_errado', 'excesso', 'pedido_cancelado', 'codigo_de_pedido']);

export type CheckoutOptions = { idleMinutes: number };

// ---------------------------------------------------------------- resolução de código lido
export function resolvePackages(db: DB, rawCode: string) {
  const code = rawCode.trim();
  if (!code) return [];
  return db.prepare(`
    SELECT p.id AS package_id, p.volume_no, p.volume_total, p.tracking_code, p.check_status, p.print_status,
           o.id AS order_id, o.order_number, o.external_id, o.platform, o.status AS order_status, o.fulfill_external, s.name AS shop_name
      FROM packages p JOIN orders o ON o.id = p.order_id JOIN shops s ON s.id = o.shop_id
     WHERE p.tracking_code = ?1 OR p.label_ref = ?1 OR o.order_number = ?1 OR o.external_id = ?1
     ORDER BY o.order_number, p.volume_no`).all(code) as any[];
}

/** Expira sessões ativas sem atividade (bloqueio seguro). Libera o pacote para nova conferência do zero. */
export function expireStaleSessions(db: DB, opts: CheckoutOptions) {
  const limit = new Date(Date.now() - opts.idleMinutes * 60_000).toISOString();
  const stale = db.prepare("SELECT id, package_id FROM checkout_sessions WHERE status = 'ativa' AND last_activity_at < ?").all(limit) as any[];
  for (const s of stale) {
    tx(db, () => {
      db.prepare("UPDATE checkout_sessions SET status = 'expirada', finished_at = ? WHERE id = ? AND status = 'ativa'").run(now(), s.id);
      db.prepare("UPDATE packages SET check_status = 'pendente' WHERE id = ? AND check_status = 'em_conferencia'").run(s.package_id);
      audit(db, { action: 'checkout.expirada', entity: 'checkout_session', entityId: s.id });
    });
  }
  return stale.length;
}

// ---------------------------------------------------------------- quantidades esperadas (snapshot)
type Expected = { productId: number; expected: number; origin: string[] };

function buildExpected(db: DB, packageId: number, platform: string): Expected[] {
  const lines = db.prepare(`SELECT ol.commercial_sku, ol.name, ol.variant, pl.qty FROM package_lines pl JOIN order_lines ol ON ol.id = pl.order_line_id
                             WHERE pl.package_id = ? AND pl.qty > 0`).all(packageId) as any[];
  if (!lines.length) throw new AppError('VOLUME_VAZIO', 'Este volume não tem itens a conferir. Encaminhe à supervisão.', 409);
  const acc = new Map<number, Expected>();
  const add = (pid: number, n: number, origin: string) => {
    const e = acc.get(pid) ?? { productId: pid, expected: 0, origin: [] };
    e.expected += n; e.origin.push(origin); acc.set(pid, e);
  };
  const missing: string[] = [];
  for (const l of lines) {
    const m = db.prepare('SELECT * FROM sku_mappings WHERE platform = ? AND commercial_sku = ? AND verified = 1').get(platform, l.commercial_sku) as any;
    if (!m) { missing.push(l.commercial_sku); continue; }
    if (m.product_id) add(m.product_id, l.qty, `${l.qty}x ${l.commercial_sku}`);
    else {
      const v = db.prepare('SELECT id, version FROM kit_versions WHERE kit_id = ? AND active = 1').get(m.kit_id) as any;
      if (!v) { missing.push(`${l.commercial_sku} (kit sem composição ativa)`); continue; }
      const comps = db.prepare('SELECT product_id, qty FROM kit_components WHERE kit_version_id = ?').all(v.id) as any[];
      if (!comps.length) { missing.push(`${l.commercial_sku} (kit vazio)`); continue; }
      for (const c of comps) add(c.product_id, c.qty * l.qty, `${l.qty}x kit ${l.commercial_sku} v${v.version} (${c.qty} por kit)`);
    }
  }
  if (missing.length) throw new AppError('SKU_SEM_VINCULO', `SKU sem vínculo confiável com o catálogo: ${missing.join(', ')}. Conferência bloqueada; encaminhe à supervisão.`, 409, { skus: missing });
  for (const pid of acc.keys()) {
    const hasCode = db.prepare('SELECT 1 FROM product_barcodes WHERE product_id = ? LIMIT 1').get(pid);
    if (!hasCode) {
      const p = db.prepare('SELECT sku FROM products WHERE id = ?').get(pid) as any;
      throw new AppError('PRODUTO_SEM_CODIGO', `Produto ${p?.sku} não tem código de barras cadastrado. Conferência bloqueada.`, 409);
    }
  }
  return [...acc.values()];
}

// ---------------------------------------------------------------- visão da sessão
export function sessionView(db: DB, sessionId: number) {
  const s = db.prepare(`SELECT cs.*, u.name AS operator_name, st.name AS station_name FROM checkout_sessions cs
                          JOIN users u ON u.id = cs.user_id LEFT JOIN stations st ON st.id = cs.station_id WHERE cs.id = ?`).get(sessionId) as any;
  if (!s) throw new AppError('SESSAO_NAO_ENCONTRADA', 'Sessão de conferência não encontrada.', 404);
  const pkg = db.prepare(`SELECT p.*, o.order_number, o.external_id, o.platform, o.status AS order_status, o.deadline_at, s.name AS shop_name
                            FROM packages p JOIN orders o ON o.id = p.order_id JOIN shops s ON s.id = o.shop_id WHERE p.id = ?`).get(s.package_id) as any;
  const lines = db.prepare(`SELECT cl.product_id, cl.expected, cl.checked, cl.origin, pr.sku, pr.name, pr.variant, pr.image_url, pr.unit_label
                              FROM checkout_lines cl JOIN products pr ON pr.id = cl.product_id WHERE cl.session_id = ? ORDER BY pr.name, pr.variant`).all(sessionId) as any[];
  for (const l of lines) l.origin = JSON.parse(l.origin);
  const scans = db.prepare(`SELECT se.code, se.result, se.message, se.units, se.created_at, pr.sku FROM scan_events se LEFT JOIN products pr ON pr.id = se.product_id
                              WHERE se.session_id = ? ORDER BY se.id DESC LIMIT 15`).all(sessionId) as any[];
  const totalExpected = lines.reduce((a, l) => a + l.expected, 0);
  const totalChecked = lines.reduce((a, l) => a + l.checked, 0);
  const job = db.prepare("SELECT id, status, confirmation, format, label_source, batch_id, CASE WHEN batch_id IS NOT NULL THEN '/api/print-batches/' || batch_id || '/document' END AS documentUrl FROM print_jobs WHERE session_id = ? AND is_reprint = 0").get(sessionId) as any;
  return {
    session: { id: s.id, status: s.status, startedAt: s.started_at, finishedAt: s.finished_at, operator: s.operator_name, station: s.station_name, errorCount: s.error_count, userId: s.user_id, stationId: s.station_id },
    package: { id: pkg.id, volumeNo: pkg.volume_no, volumeTotal: pkg.volume_total, trackingCode: pkg.tracking_code, checkStatus: pkg.check_status, printStatus: pkg.print_status },
    order: { orderNumber: pkg.order_number, platform: pkg.platform, shop: pkg.shop_name, status: pkg.order_status, deadlineAt: pkg.deadline_at },
    lines, scans, totalExpected, totalChecked, complete: totalChecked === totalExpected && totalExpected > 0,
    printJob: job ?? null,
  };
}

function loadActiveSession(db: DB, sessionId: number, actor: Actor, opts: CheckoutOptions) {
  const s = db.prepare('SELECT * FROM checkout_sessions WHERE id = ?').get(sessionId) as any;
  if (!s) throw new AppError('SESSAO_NAO_ENCONTRADA', 'Sessão de conferência não encontrada.', 404);
  if (s.status === 'expirada' || (s.status === 'ativa' && Date.parse(s.last_activity_at) < Date.now() - opts.idleMinutes * 60_000))
    throw new AppError('SESSAO_EXPIRADA', 'Sessão expirada por inatividade. Bipe o pedido novamente para recomeçar a conferência do zero.', 409);
  if (s.status !== 'ativa') throw new AppError('SESSAO_INATIVA', `Sessão não está ativa (situação: ${s.status}).`, 409, { status: s.status });
  if (s.user_id !== actor.userId || (s.station_id ?? null) !== (actor.stationId ?? null))
    throw new AppError('SESSAO_DE_OUTRO', 'Esta conferência pertence a outro operador/estação.', 403);
  return s;
}

// ---------------------------------------------------------------- iniciar
export function startCheckout(db: DB, actor: Actor, input: { code?: string; packageId?: number }, opts: CheckoutOptions) {
  expireStaleSessions(db, opts);
  let pkgId = input.packageId;
  if (!pkgId) {
    const all = resolvePackages(db, input.code ?? '');
    const found = all.filter(f => canSeeOrder(db, actor, f.order_id));
    if (all.length && !found.length) throw new AppError('LOJA_NAO_LIBERADA', `O pedido "${(input.code ?? '').trim()}" é de uma loja que não está liberada para o seu login. Separe para outra pessoa conferir.`, 403);
    if (!found.length) throw new AppError('PEDIDO_NAO_ENCONTRADO', `Nenhum pedido/volume encontrado para "${(input.code ?? '').trim()}". Confira o código ou sincronize os pedidos.`, 404);
    if (found.length > 1) {
      throw new AppError('CODIGO_AMBIGUO', `O código corresponde a ${found.length} volumes. Bipe a etiqueta/rastreio do volume ou escolha o volume.`, 409, {
        options: found.map(f => ({ packageId: f.package_id, orderNumber: f.order_number, volumeNo: f.volume_no, volumeTotal: f.volume_total, shop: f.shop_name, platform: f.platform, trackingCode: f.tracking_code, checkStatus: f.check_status })),
      });
    }
    pkgId = found[0].package_id;
  }
  assertPackageAllowed(db, actor, pkgId!);
  return tx(db, () => {
    const p = db.prepare(`SELECT p.*, o.status AS order_status, o.fulfill_external, o.platform, o.order_number, o.content_hash
                            FROM packages p JOIN orders o ON o.id = p.order_id WHERE p.id = ?`).get(pkgId) as any;
    if (!p) throw new AppError('PEDIDO_NAO_ENCONTRADO', 'Volume não encontrado.', 404);
    if (p.order_status === 'cancelado') throw new AppError('PEDIDO_CANCELADO', `Pedido ${p.order_number} está CANCELADO. Não embale. Separe para a supervisão.`, 409);
    if (p.fulfill_external) throw new AppError('FORA_ESCOPO', `Pedido ${p.order_number} é de fulfillment da plataforma (fora da expedição local).`, 409);
    if (p.order_status !== 'pronto') throw new AppError('FORA_ESCOPO', `Pedido ${p.order_number} não está pronto para expedição (situação: ${p.order_status}).`, 409);
    if (p.check_status === 'conferido') throw new AppError('JA_CONFERIDO', `Volume ${p.volume_no}/${p.volume_total} do pedido ${p.order_number} JÁ FOI CONFERIDO. Para reimprimir a etiqueta use a reimpressão auditada.`, 409, { packageId: p.id });
    if (p.check_status === 'excecao') throw new AppError('EM_SUPERVISAO', `Pedido ${p.order_number} está em exceção aguardando supervisão.`, 409);

    const active = db.prepare(`SELECT cs.*, u.name AS uname, st.name AS sname FROM checkout_sessions cs JOIN users u ON u.id = cs.user_id
                                 LEFT JOIN stations st ON st.id = cs.station_id WHERE cs.package_id = ? AND cs.status = 'ativa'`).get(p.id) as any;
    if (active) {
      if (active.user_id === actor.userId && (active.station_id ?? null) === (actor.stationId ?? null)) return { resumed: true, ...sessionView(db, active.id) };
      throw new AppError('EM_CONFERENCIA_OUTRA_ESTACAO', `Volume em conferência na estação ${active.sname ?? '?'} por ${active.uname}.`, 409);
    }
    const expected = buildExpected(db, p.id, p.platform);
    const ts = now();
    let sessionId: number;
    try {
      const r = db.prepare("INSERT INTO checkout_sessions(package_id, user_id, station_id, status, started_at, last_activity_at, order_hash) VALUES (?,?,?, 'ativa', ?, ?, ?)")
        .run(p.id, actor.userId, actor.stationId, ts, ts, p.content_hash);
      sessionId = Number(r.lastInsertRowid);
    } catch (e: any) {
      if (String(e?.message).includes('UNIQUE')) throw new AppError('EM_CONFERENCIA_OUTRA_ESTACAO', 'Volume acabou de ser reservado por outra estação.', 409);
      throw e;
    }
    const ins = db.prepare('INSERT INTO checkout_lines(session_id, product_id, expected, origin) VALUES (?,?,?,?)');
    for (const e of expected) ins.run(sessionId, e.productId, e.expected, JSON.stringify(e.origin));
    db.prepare("UPDATE packages SET check_status = 'em_conferencia' WHERE id = ?").run(p.id);
    audit(db, { userId: actor.userId, stationId: actor.stationId, action: 'checkout.iniciada', entity: 'checkout_session', entityId: sessionId, details: { packageId: p.id, order: p.order_number } });
    return { resumed: false, ...sessionView(db, sessionId) };
  });
}

// ---------------------------------------------------------------- leitura de produto
export function scanCode(db: DB, actor: Actor, sessionId: number, input: { code: string; clientEventId: string }, opts: CheckoutOptions) {
  const code = String(input.code ?? '').trim();
  const evId = String(input.clientEventId ?? '').trim();
  if (!evId) throw new AppError('EVENTO_SEM_ID', 'Leitura sem identificador único (clientEventId).', 400);
  if (!code) throw new AppError('CODIGO_VAZIO', 'Código vazio.', 400);

  // Retry técnico: mesma leitura reenviada não conta de novo.
  const prev = db.prepare('SELECT * FROM scan_events WHERE client_event_id = ?').get(evId) as any;
  if (prev) {
    if (prev.session_id !== sessionId) throw new AppError('EVENTO_DUPLICADO', 'Identificador de leitura já usado em outra sessão.', 409);
    return { duplicate: true, result: prev.result as ScanResult, ok: prev.result === 'ok', message: prev.message, ...sessionView(db, sessionId) };
  }

  expireStaleSessions(db, opts); // fora da transação: a expiração precisa persistir
  return tx(db, () => {
    const s = loadActiveSession(db, sessionId, actor, opts);
    const ts = now();
    let result: ScanResult; let message: string; let productId: number | null = null; let units = 0;

    const order = db.prepare('SELECT o.status, o.order_number FROM packages p JOIN orders o ON o.id = p.order_id WHERE p.id = ?').get(s.package_id) as any;
    const matches = db.prepare(`SELECT DISTINCT b.product_id, b.units, pr.sku, pr.name, pr.variant FROM product_barcodes b JOIN products pr ON pr.id = b.product_id
                                  WHERE upper(b.code) = upper(?) AND pr.active = 1`).all(code) as any[];
    if (order.status === 'cancelado') {
      result = 'pedido_cancelado'; message = `Pedido ${order.order_number} foi CANCELADO. Pare a conferência e encaminhe à supervisão.`;
    } else if (matches.length === 0) {
      if (resolvePackages(db, code).length) { result = 'codigo_de_pedido'; message = 'Isto é um código de pedido/etiqueta. Termine ou aborte a conferência atual antes de iniciar outro pedido.'; }
      else { result = 'desconhecido'; message = `Código "${code}" não cadastrado no catálogo.`; }
    } else if (matches.length > 1) {
      result = 'ambiguo'; message = `Código "${code}" pertence a ${matches.length} produtos (${matches.map(m => m.sku).join(', ')}). Use o código específico da variante.`;
    } else {
      const m = matches[0]; productId = m.product_id;
      const line = db.prepare('SELECT * FROM checkout_lines WHERE session_id = ? AND product_id = ?').get(sessionId, m.product_id) as any;
      const label = `${m.name}${m.variant ? ' — ' + m.variant : ''} (${m.sku})`;
      if (!line) { result = 'item_errado'; message = `PRODUTO ERRADO: ${label} não pertence a este volume.`; }
      else if (line.checked + m.units > line.expected) {
        result = 'excesso'; message = `EXCESSO: ${label} — já conferido ${line.checked} de ${line.expected}${m.units > 1 ? ` (este código vale ${m.units})` : ''}.`;
      } else {
        result = 'ok'; units = m.units;
        db.prepare('UPDATE checkout_lines SET checked = checked + ? WHERE id = ?').run(m.units, line.id);
        message = `${label}: ${line.checked + m.units}/${line.expected}`;
      }
    }
    db.prepare('INSERT INTO scan_events(session_id, client_event_id, code, result, product_id, units, message, user_id, station_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(sessionId, evId, code, result, productId, units, message, actor.userId, actor.stationId, ts);
    db.prepare(`UPDATE checkout_sessions SET last_activity_at = ?, error_count = error_count + ? WHERE id = ?`).run(ts, ERROR_RESULTS.has(result) ? 1 : 0, sessionId);
    return { duplicate: false, result, ok: result === 'ok', message, ...sessionView(db, sessionId) };
  });
}

// ---------------------------------------------------------------- finalizar
export async function finalizeCheckout(db: DB, provider: OrderProvider, actor: Actor, sessionId: number, opts: CheckoutOptions & { dataDir: string }) {
  const pre = db.prepare('SELECT * FROM checkout_sessions WHERE id = ?').get(sessionId) as any;
  if (!pre) throw new AppError('SESSAO_NAO_ENCONTRADA', 'Sessão não encontrada.', 404);
  if (pre.status === 'concluida') return { alreadyFinalized: true, ...sessionView(db, sessionId) }; // duplo clique / retry
  expireStaleSessions(db, opts);
  loadActiveSession(db, sessionId, actor, opts);
  const v = sessionView(db, sessionId);
  if (!v.complete) {
    const faltam = v.lines.filter(l => l.checked < l.expected).map(l => `${l.sku}: faltam ${l.expected - l.checked}`);
    throw new AppError('CONFERENCIA_INCOMPLETA', `Conferência incompleta — ${faltam.join('; ')}.`, 409);
  }

  // Revalida na fonte ANTES de concluir. Sem fonte, não há finalização real.
  const ord = db.prepare('SELECT o.* FROM packages p JOIN orders o ON o.id = p.order_id WHERE p.id = ?').get(pre.package_id) as any;
  let problem: { type: string; msg: string } | null = null;
  try {
    const src = await provider.getOrder(ord.external_id);
    if (!src) problem = { type: 'nao_encontrado_na_fonte', msg: 'Pedido não encontrado na fonte.' };
    else if (src.status === 'cancelado') problem = { type: 'cancelado', msg: `Pedido ${ord.order_number} foi CANCELADO na fonte durante a conferência.` };
    else if (src.fulfillExternal || src.status !== 'pronto') problem = { type: 'fora_escopo', msg: `Pedido ${ord.order_number} mudou de situação na fonte (${src.status}).` };
    else if (orderHash(src) !== pre.order_hash) problem = { type: 'alterado', msg: `Pedido ${ord.order_number} foi ALTERADO na fonte (itens/quantidades/volumes) durante a conferência.` };
  } catch (e) {
    if (e instanceof ProviderUnavailableError) throw new AppError('FONTE_INDISPONIVEL', `Não foi possível revalidar o pedido na fonte (${e.message}). Finalização bloqueada até a conexão voltar. Mantenha o volume na bancada.`, 503);
    throw e;
  }

  if (problem) {
    tx(db, () => {
      const r = db.prepare("UPDATE checkout_sessions SET status = 'excecao', finished_at = ?, finish_note = ? WHERE id = ? AND status = 'ativa'").run(now(), problem!.msg, sessionId);
      if (Number(r.changes) === 0) return;
      db.prepare("UPDATE packages SET check_status = 'excecao' WHERE id = ?").run(pre.package_id);
      if (problem!.type === 'cancelado') db.prepare("UPDATE orders SET status = 'cancelado' WHERE id = ?").run(ord.id);
      db.prepare("INSERT INTO checkout_exceptions(session_id, package_id, type, reason, requested_by, created_at) VALUES (?,?,?,?,?,?)")
        .run(sessionId, pre.package_id, problem!.type, problem!.msg, actor.userId, now());
      audit(db, { userId: actor.userId, stationId: actor.stationId, action: 'checkout.interrompida_fonte', entity: 'checkout_session', entityId: sessionId, details: problem });
    });
    throw new AppError(problem.type === 'cancelado' ? 'PEDIDO_CANCELADO' : 'PEDIDO_ALTERADO', `${problem.msg} Conferência interrompida e encaminhada à supervisão. NÃO despache.`, 409);
  }

  const jobId = tx(db, () => {
    const s = db.prepare('SELECT * FROM checkout_sessions WHERE id = ?').get(sessionId) as any;
    if (s.status === 'concluida') return (db.prepare('SELECT id FROM print_jobs WHERE session_id = ? AND is_reprint = 0').get(sessionId) as any)?.id ?? null;
    if (s.status !== 'ativa') throw new AppError('SESSAO_INATIVA', `Sessão não está ativa (situação: ${s.status}).`, 409);
    // Revalidação local final dentro da transação
    const incomplete = db.prepare('SELECT COUNT(*) AS n FROM checkout_lines WHERE session_id = ? AND checked <> expected').get(sessionId) as any;
    if (incomplete.n > 0) throw new AppError('CONFERENCIA_INCOMPLETA', 'Conferência incompleta.', 409);
    const ts = now();
    db.prepare("UPDATE checkout_sessions SET status = 'concluida', finished_at = ?, last_activity_at = ? WHERE id = ?").run(ts, ts, sessionId);
    db.prepare("UPDATE packages SET check_status = 'conferido' WHERE id = ?").run(s.package_id);
    const printedBefore = db.prepare("SELECT id FROM print_jobs WHERE package_id = ? AND status = 'enviado' LIMIT 1").get(s.package_id);
    const id = printedBefore ? null : createPrintJobInTx(db, { packageId: s.package_id, sessionId, isReprint: false, actor });
    // Escrita na fonte fica registrada, mas DESABILITADA até contrato validado e autorização explícita.
    db.prepare("INSERT OR IGNORE INTO integration_outbox(kind, idempotency_key, payload, status, created_at) VALUES ('markCheckoutComplete', ?, ?, 'desabilitado', ?)")
      .run(`checkout:${sessionId}`, JSON.stringify({ externalId: ord.external_id, packageId: s.package_id }), ts);
    audit(db, { userId: actor.userId, stationId: actor.stationId, action: 'checkout.concluida', entity: 'checkout_session', entityId: sessionId, details: { packageId: s.package_id, printJobId: id } });
    return id;
  });
  if (jobId) { newBatch(db, actor, [jobId]); await dispatchPrintJob(db, jobId, actor, opts.dataDir, provider); }
  return { alreadyFinalized: false, ...sessionView(db, sessionId) };
}

// ---------------------------------------------------------------- abortar / exceção / supervisão
export function abortCheckout(db: DB, actor: Actor, sessionId: number, reason: string) {
  return tx(db, () => {
    const s = db.prepare('SELECT * FROM checkout_sessions WHERE id = ?').get(sessionId) as any;
    if (!s) throw new AppError('SESSAO_NAO_ENCONTRADA', 'Sessão não encontrada.', 404);
    if (s.status !== 'ativa') throw new AppError('SESSAO_INATIVA', `Sessão não está ativa (situação: ${s.status}).`, 409);
    if (s.user_id !== actor.userId) requireRole(actor, 'supervisor'); // só supervisor interrompe sessão de outro
    db.prepare("UPDATE checkout_sessions SET status = 'abortada', finished_at = ?, finish_note = ? WHERE id = ?").run(now(), reason || 'abortada', sessionId);
    db.prepare("UPDATE packages SET check_status = 'pendente' WHERE id = ? AND check_status = 'em_conferencia'").run(s.package_id);
    audit(db, { userId: actor.userId, stationId: actor.stationId, action: 'checkout.abortada', entity: 'checkout_session', entityId: sessionId, details: { reason } });
    return { ok: true };
  });
}

export function requestException(db: DB, actor: Actor, sessionId: number, type: string, reason: string) {
  if (!reason || reason.trim().length < 3) throw new AppError('JUSTIFICATIVA', 'Descreva o motivo da exceção.', 400);
  return tx(db, () => {
    const s = db.prepare('SELECT * FROM checkout_sessions WHERE id = ?').get(sessionId) as any;
    if (!s || s.status !== 'ativa') throw new AppError('SESSAO_INATIVA', 'Sessão não está ativa.', 409);
    if (s.user_id !== actor.userId) requireRole(actor, 'supervisor');
    db.prepare("UPDATE checkout_sessions SET status = 'excecao', finished_at = ?, finish_note = ? WHERE id = ?").run(now(), reason, sessionId);
    db.prepare("UPDATE packages SET check_status = 'excecao' WHERE id = ?").run(s.package_id);
    const r = db.prepare('INSERT INTO checkout_exceptions(session_id, package_id, type, reason, requested_by, created_at) VALUES (?,?,?,?,?,?)')
      .run(sessionId, s.package_id, type || 'outro', reason.trim(), actor.userId, now());
    audit(db, { userId: actor.userId, stationId: actor.stationId, action: 'excecao.aberta', entity: 'checkout_exception', entityId: Number(r.lastInsertRowid), details: { type, reason } });
    return { ok: true, exceptionId: Number(r.lastInsertRowid) };
  });
}

/**
 * Supervisor resolve exceção. NUNCA marca como conferido: ou devolve o volume para nova conferência do zero
 * ('reconferir'), ou mantém bloqueado fora da expedição ('bloquear').
 */
export function resolveException(db: DB, actor: Actor, exceptionId: number, action: 'reconferir' | 'bloquear', justification: string) {
  requireRole(actor, 'supervisor');
  if (!justification || justification.trim().length < 3) throw new AppError('JUSTIFICATIVA', 'Justificativa obrigatória.', 400);
  return tx(db, () => {
    const ex = db.prepare('SELECT * FROM checkout_exceptions WHERE id = ?').get(exceptionId) as any;
    if (!ex) throw new AppError('NAO_ENCONTRADO', 'Exceção não encontrada.', 404);
    if (ex.status !== 'aberta') throw new AppError('JA_RESOLVIDA', 'Exceção já resolvida.', 409);
    db.prepare("UPDATE checkout_exceptions SET status = 'resolvida', resolved_by = ?, resolution = ?, resolved_at = ? WHERE id = ?")
      .run(actor.userId, `${action}: ${justification.trim()}`, now(), exceptionId);
    if (action === 'reconferir') {
      const o = db.prepare('SELECT o.status FROM packages p JOIN orders o ON o.id = p.order_id WHERE p.id = ?').get(ex.package_id) as any;
      if (o.status === 'cancelado') throw new AppError('PEDIDO_CANCELADO', 'Pedido cancelado não pode voltar para conferência.', 409);
      db.prepare("UPDATE packages SET check_status = 'pendente', print_status = 'nenhum' WHERE id = ?").run(ex.package_id);
    }
    audit(db, { userId: actor.userId, stationId: actor.stationId, action: 'excecao.resolvida', entity: 'checkout_exception', entityId: exceptionId, details: { action, justification } });
    return { ok: true };
  });
}

/** Supervisor reabre um volume já conferido (ex.: suspeita de erro). Exige nova conferência completa. */
export function reopenPackage(db: DB, actor: Actor, packageId: number, justification: string) {
  requireRole(actor, 'supervisor');
  if (!justification || justification.trim().length < 3) throw new AppError('JUSTIFICATIVA', 'Justificativa obrigatória.', 400);
  return tx(db, () => {
    const p = db.prepare('SELECT * FROM packages WHERE id = ?').get(packageId) as any;
    if (!p) throw new AppError('NAO_ENCONTRADO', 'Volume não encontrado.', 404);
    if (p.check_status !== 'conferido') throw new AppError('ESTADO_INVALIDO', `Volume não está conferido (situação: ${p.check_status}).`, 409);
    db.prepare("UPDATE packages SET check_status = 'pendente' WHERE id = ?").run(packageId);
    audit(db, { userId: actor.userId, stationId: actor.stationId, action: 'volume.reaberto', entity: 'package', entityId: packageId, details: { justification } });
    return { ok: true };
  });
}
