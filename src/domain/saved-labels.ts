// Etiquetas guardadas do UpSeller (tela Pedidos → Pedidos antigos → aba "Etiquetas guardadas"; 22/12/2026).
// Guarda SÓ a etiqueta: o PDF fica em data/etiquetas/upseller-<Nº UP>.pdf e a tabela saved_labels tem só o que serve para achá-la.
// Nunca consulta a loja, nunca organiza envio e não entra em orders/packages/print_jobs.
import { existsSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import type { DB } from '../db.ts';
import { audit, tx } from '../db.ts';
import { AppError } from './errors.ts';
import type { Actor } from './errors.ts';
import { allowedShops } from './shop-access.ts';
import type { Page } from './label-template.ts';

type Item = { up: string; number: string; platform: string; shop: string; at?: string; tracking?: string };
const UP_OK = /^[A-Z0-9]{4,40}$/;
export const savedLabelFile = (dataDir: string, up: string) => join(dataDir, 'etiquetas', `upseller-${up}.pdf`);
export const manifestFile = (dataDir: string) => join(dataDir, 'etiquetas-upseller.json');

/** Loja do UpSeller → loja do Checkout, descoberta pelos pedidos que existem nos dois (nunca pelo nome). Sem certeza, fica o nome do UpSeller. */
function matchShops(db: DB, items: Item[]): Map<string, string> {
  const known = new Map<string, string>();
  for (const o of db.prepare('SELECT o.platform, o.order_number, o.external_id, s.name FROM orders o JOIN shops s ON s.id = o.shop_id').all() as any[]) {
    known.set(`${o.platform}|${o.order_number}`, o.name);
    if (o.platform === 'mercado') known.set(`mercado|${String(o.external_id).split(':').pop()}`, o.name); // nº do envio = rastreio
  }
  const votes = new Map<string, Map<string, number>>();
  for (const i of items) {
    const shop = known.get(`${i.platform}|${i.number}`) ?? (i.platform === 'mercado' && i.tracking ? known.get(`mercado|${i.tracking}`) : undefined);
    if (!shop) continue;
    const k = `${i.platform}|${i.shop}`; const v = votes.get(k) ?? new Map(); v.set(shop, (v.get(shop) ?? 0) + 1); votes.set(k, v);
  }
  const out = new Map<string, string>();
  for (const [k, v] of votes) {
    const total = [...v.values()].reduce((a, b) => a + b, 0); const [name, n] = [...v].sort((a, b) => b[1] - a[1])[0];
    if (n >= 2 && n / total >= 0.9) out.set(k, name);
  }
  return out;
}

/** Lê a lista deixada na pasta de dados (etiquetas-upseller.json) e registra as etiquetas cujo PDF existe. Pode repetir. */
export function importSavedLabels(db: DB, dataDir: string) {
  const mf = manifestFile(dataDir); if (!existsSync(mf)) return null;
  const items = (JSON.parse(readFileSync(mf, 'utf8')) as Item[]).filter(i => UP_OK.test(i.up) && i.number && i.platform);
  const shops = matchShops(db, items);
  const st = db.prepare(`INSERT INTO saved_labels(up_number, order_number, platform, shop, ordered_at, tracking, saved_at) VALUES (?,?,?,?,?,?,?)
                         ON CONFLICT(up_number) DO UPDATE SET order_number = excluded.order_number, platform = excluded.platform, shop = excluded.shop,
                           ordered_at = excluded.ordered_at, tracking = excluded.tracking, saved_at = excluded.saved_at`);
  let saved = 0, missing = 0;
  tx(db, () => {
    for (const i of items) {
      let at: Date; try { at = statSync(savedLabelFile(dataDir, i.up)).mtime; } catch { missing++; continue; }
      const d = i.at ? new Date(i.at) : null;
      st.run(i.up, i.number, i.platform, shops.get(`${i.platform}|${i.shop}`) ?? i.shop, d && !isNaN(d.getTime()) ? d.toISOString() : null, i.tracking || null, at.toISOString());
      saved++;
    }
    audit(db, { action: 'etiquetas_guardadas.importa', entity: 'saved_labels', details: { saved, missing } });
  });
  unlinkSync(mf);
  return { saved, missing, shops: Object.fromEntries(shops) };
}

function scope(db: DB, actor: Actor) {
  const allowed = allowedShops(db, actor);
  return { sql: allowed ? `(${allowed.map(() => '(platform = ? AND shop = ?)').join(' OR ')})` : '1=1', args: (allowed ?? []).flatMap(a => [a.platform, a.name]) };
}

export function listSavedLabels(db: DB, actor: Actor, dataDir: string, q: { q?: string; limit?: number }) {
  const sc = scope(db, actor); const w = [sc.sql], a: any[] = [...sc.args];
  for (const word of String(q.q ?? '').toLowerCase().split(/\s+/).filter(Boolean)) {
    w.push("lower(order_number || ' ' || COALESCE(tracking,'') || ' ' || up_number || ' ' || shop || ' ' || platform) LIKE ?"); a.push(`%${word}%`);
  }
  const where = w.join(' AND ');
  const total = (db.prepare(`SELECT COUNT(*) n FROM saved_labels WHERE ${where}`).get(...a) as any).n as number;
  const limit = Math.min(Math.max(Number(q.limit ?? 200) || 0, 0), 500);
  const rows = (limit ? db.prepare(`SELECT * FROM saved_labels WHERE ${where} ORDER BY ordered_at DESC LIMIT ?`).all(...a, limit) as any[] : [])
    .map(r => ({ up: r.up_number, orderNumber: r.order_number, platform: r.platform, shop: r.shop, orderedAt: r.ordered_at, tracking: r.tracking, savedAt: r.saved_at, hasFile: existsSync(savedLabelFile(dataDir, r.up_number)) }));
  return { total, rows, limit };
}

/** Uma etiqueta guardada (confere a loja do login e se o PDF ainda existe). Sai sempre "só a etiqueta", com todas as páginas do PDF. */
export function getSavedLabel(db: DB, actor: Actor, dataDir: string, up: string) {
  const r = UP_OK.test(up) ? db.prepare('SELECT * FROM saved_labels WHERE up_number = ?').get(up) as any : null;
  if (!r) throw new AppError('NAO_ENCONTRADO', 'Etiqueta guardada não encontrada.', 404);
  const allowed = allowedShops(db, actor);
  if (allowed && !allowed.some(a => a.platform === r.platform && a.name === r.shop)) throw new AppError('LOJA_NAO_LIBERADA', 'Loja não liberada para o seu login.', 403);
  const file = savedLabelFile(dataDir, up);
  if (!existsSync(file)) throw new AppError('ETIQUETA_EXPIRADA', 'Esta etiqueta não está mais guardada (ficam 90 dias).', 410);
  const page: Page = {
    jobId: 0, seq: 1, total: 1, batchCode: 'GUARDADA', batchAt: r.saved_at, source: 'oficial', hasFile: true, isReprint: true, orderNumber: r.order_number,
    platform: r.platform, shop: r.shop, volumeNo: 1, volumeTotal: 1, tracking: r.tracking, checkStatus: 'pendente', checkedBy: null, responsible: null, items: [],
    pdfUrl: `/api/saved-labels/${up}/file`,
  };
  return { file, page };
}

/** Pedir para imprimir: exige motivo e fica na auditoria. */
export function openSavedLabel(db: DB, actor: Actor, dataDir: string, up: string, reason: string) {
  if (!reason || reason.trim().length < 3) throw new AppError('JUSTIFICATIVA', 'Informe o motivo para imprimir a etiqueta de novo.', 400);
  const { page } = getSavedLabel(db, actor, dataDir, up);
  audit(db, { userId: actor.userId, stationId: actor.stationId, action: 'impressao.etiqueta_guardada', entity: 'saved_label', entityId: up, details: { order: page.orderNumber, reason: reason.trim() } });
  return { documentUrl: `/api/saved-labels/${up}/document`, fileUrl: page.pdfUrl };
}
