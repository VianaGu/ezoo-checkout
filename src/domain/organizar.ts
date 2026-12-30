// Organiza o envio (marca a coleta na Shopee/TikTok) sozinho, só depois que o marketplace aceitou a NF-e do pedido.
// Compromete o envio de verdade: só em loja com a opção ligada pelo administrador e conta com etiqueta oficial ligada.
import type { DB } from '../db.ts';
import { audit, now } from '../db.ts';
import type { MarketplacesProvider } from '../providers/marketplaces.ts';
import { ORGANIZANDO } from './orders-view.ts';

const MAX_TENTATIVAS = 10;
const esperaMin = (tentativas: number) => Math.min(60, 2 ** tentativas);

export async function organizarEnvios(db: DB, prov: MarketplacesProvider) {
  const u = db.prepare("SELECT id FROM users WHERE active = 1 AND role = 'administrador' ORDER BY id LIMIT 1").get() as any;
  if (!u) return;
  const presa = new Date(Date.now() - 10 * 60_000).toISOString();
  const rows = (db.prepare(`SELECT p.id, p.label_ref, o.external_id, o.order_number, eo.status, eo.attempts, eo.updated_at
    FROM packages p JOIN orders o ON o.id = p.order_id LEFT JOIN envio_organizacao eo ON eo.package_id = p.id
    WHERE o.status = 'pronto' AND o.fulfill_external = 0 AND o.printed_outside_at IS NULL AND p.print_status IN ('nenhum','falhou') AND p.check_status <> 'excecao'
      AND ${ORGANIZANDO} AND (eo.status IS NULL OR (eo.status = 'erro' AND eo.attempts < ${MAX_TENTATIVAS}) OR (eo.status = 'organizando' AND eo.updated_at < ?))
      AND EXISTS (SELECT 1 FROM nfe_documents n JOIN nfe_marketplace_delivery d ON d.document_id = n.id
        WHERE n.order_id = o.id AND n.ambiente = 1 AND n.finalidade = 'venda' AND n.status = 'autorizada' AND d.status = 'enviado')
    ORDER BY COALESCE(eo.updated_at, ''), o.deadline_at`).all(presa) as any[])
    .filter(r => r.status !== 'erro' || Date.now() - Date.parse(r.updated_at) >= esperaMin(r.attempts) * 60_000).slice(0, 10);
  for (const r of rows) {
    // a situação pode ter mudado enquanto os anteriores eram organizados
    const ok = db.prepare(`SELECT 1 FROM packages p JOIN orders o ON o.id = p.order_id WHERE p.id = ? AND o.status = 'pronto' AND p.print_status IN ('nenhum','falhou') AND ${ORGANIZANDO}`).get(r.id);
    if (!ok || prov.envioOcupado(r.external_id)) continue; // uma impressão está cuidando deste pedido agora
    db.prepare(`INSERT INTO envio_organizacao(package_id, status, attempts, updated_at) VALUES (?, 'organizando', 1, ?)
      ON CONFLICT(package_id) DO UPDATE SET status = 'organizando', attempts = attempts + 1, updated_at = excluded.updated_at`).run(r.id, now());
    let erro: string | null = null; let arranged = false;
    try {
      if (!prov.labelsEnabled(r.external_id)) throw new Error('A etiqueta oficial desta loja está desligada em Conexões.');
      arranged = (await prov.arrangeShipment(r.external_id, r.label_ref)).arranged;
    } catch (e: any) { erro = String(e?.message ?? e).slice(0, 300); }
    db.prepare('UPDATE envio_organizacao SET status = ?, last_error = ?, updated_at = ? WHERE package_id = ?').run(erro ? 'erro' : 'organizado', erro, now(), r.id);
    if (arranged) audit(db, { userId: Number(u.id), action: 'marketplace.envio_organizado_coleta', entity: 'package', entityId: r.id, details: { order: r.order_number, automatico: true } });
  }
}
