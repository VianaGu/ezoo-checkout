import type { DB } from '../db.ts';

const POR_GRUPO = 100;

/** Retrato do momento para as abas "Emitindo agora" e "Enviando ao marketplace": só leitura, não mexe na fila nem na emissão. */
export function emitindoAgora(db: DB) {
  const pedido = `o.id AS orderId, o.order_number AS pedido, o.platform, s.name AS loja`;
  const nota = `n.id AS notaId, n.numero, n.serie, n.valor_total AS valor`;
  const doc = `LEFT JOIN nfe_documents n ON n.id = (SELECT MAX(x.id) FROM nfe_documents x WHERE x.order_id = o.id AND x.status IN ('processando','autorizada') AND x.finalidade = 'venda')`;
  const grupo = (colunas: string, de: string, ordem: string) => ({
    total: Number((db.prepare(`SELECT COUNT(*) AS n ${de}`).get() as any).n),
    itens: db.prepare(`SELECT ${colunas} ${de} ORDER BY ${ordem} LIMIT ${POR_GRUPO}`).all() as any[],
  });
  const fila = (status: string, colunas: string) => grupo(`${pedido}, ${colunas}`,
    `FROM nfe_auto_queue q JOIN orders o ON o.id = q.order_id JOIN shops s ON s.id = o.shop_id ${doc} WHERE q.status = '${status}'`, 'q.updated_at, q.order_id');

  const auto = fila('processando', `${nota}, q.attempts AS tentativas, q.last_error AS detalhe, q.updated_at AS desde`);
  // emissão manual ou em massa: não passa pela fila automática
  const manual = grupo(`${pedido}, ${nota}, n.tentativas, n.motivo AS detalhe, n.updated_at AS desde`,
    `FROM nfe_documents n JOIN orders o ON o.id = n.order_id JOIN shops s ON s.id = o.shop_id
     WHERE n.status = 'processando' AND NOT EXISTS (SELECT 1 FROM nfe_auto_queue q WHERE q.order_id = o.id AND q.status = 'processando')`, 'n.updated_at');
  const envio = (filtro: string) => grupo(`${pedido}, ${nota}, d.status AS envio, d.detail AS detalhe, d.attempts AS tentativas, n.updated_at AS desde`,
    `FROM nfe_marketplace_delivery d JOIN nfe_documents n ON n.id = d.document_id JOIN orders o ON o.id = n.order_id JOIN shops s ON s.id = o.shop_id
     WHERE ${filtro} AND o.status <> 'cancelado' AND n.status = 'autorizada' AND n.ambiente = 1 AND n.finalidade = 'venda'`, 'n.updated_at');
  return {
    emitindo: { total: auto.total + manual.total, itens: [...auto.itens, ...manual.itens].slice(0, POR_GRUPO) },
    fila: fila('pendente', 'q.updated_at AS desde'),
    // envio da nota autorizada ao marketplace
    enviando: envio("d.status IN ('pendente','enviando')"),
    confirmar: envio("d.status = 'processando'"),
    falhas: envio("d.status = 'erro'"),
    enviadasUltimaHora: Number((db.prepare("SELECT COUNT(*) AS n FROM nfe_marketplace_delivery WHERE status = 'enviado' AND updated_at >= ?").get(new Date(Date.now() - 3600_000).toISOString()) as any).n),
    revisar: Number((db.prepare("SELECT COUNT(*) AS n FROM nfe_auto_queue WHERE status = 'bloqueada'").get() as any).n),
    agora: new Date().toISOString(),
  };
}
