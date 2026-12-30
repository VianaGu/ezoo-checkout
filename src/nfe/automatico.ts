import type { DB } from '../db.ts';
import { now, tx } from '../db.ts';
import type { Actor } from '../domain/errors.ts';
import { AppError } from '../domain/errors.ts';
import type { TokenBroker } from '../channels/broker.ts';
import type { MarketplacesProvider } from '../providers/marketplaces.ts';
import { emitirPedido, previewOrder } from './emissao.ts';
import { deliverMarketplace, marketplaceDelivery } from './marketplace.ts';

/** Situações em que a Shopee ainda recebe a nota. READY_TO_SHIP entra (29/12/2026): a loja sem exigência de nota pula o INVOICE_PENDING. */
const SHOPEE_ACEITA_NOTA = ['INVOICE_PENDING', 'PENDING_INVOICE', 'READY_TO_SHIP'];
/** Falha que passa sozinha: tenta de novo em vez de travar o pedido (HTTP 429 = limite de consultas do Bling). */
export const falhaPassageira = (status: unknown, message: string) =>
  Number(status) >= 500 || Number(status) === 429 || /timeout|temporar|indispon[ií]vel|conex[aã]o|HTTP (429|5\d\d)|Tente de novo/i.test(message);

const flights = new WeakMap<object, Promise<{ processed: number; blocked: number }>>();

/** Processa somente pedidos que chegaram depois da ativação expressa por loja. */
export function processAutomaticInvoices(db: DB, broker: TokenBroker, provider: MarketplacesProvider, dataDir: string, actor?: Actor) {
  const current = flights.get(db);
  if (current) return current;
  const work = process(db, broker, provider, dataDir, actor).finally(() => flights.delete(db));
  flights.set(db, work);
  return work;
}

async function process(db: DB, broker: TokenBroker, provider: MarketplacesProvider, dataDir: string, actor?: Actor) {
  const systemUser = actor?.userId ? actor : (() => {
    const u = db.prepare("SELECT id, role FROM users WHERE active = 1 AND role IN ('administrador','supervisor') ORDER BY CASE role WHEN 'administrador' THEN 0 ELSE 1 END, id LIMIT 1").get() as any;
    return u ? { userId: Number(u.id), role: u.role, stationId: null } as Actor : null;
  })();
  if (!systemUser) return { processed: 0, blocked: 0 };

  const candidates = db.prepare(`SELECT o.id FROM orders o
    JOIN shops s ON s.id=o.shop_id JOIN shop_fiscal f ON f.shop_id=s.id JOIN nfe_emitters e ON e.id=f.emitter_id
    WHERE f.emissao_automatica=1 AND f.emissao_ativa=1 AND f.emissao_automatica_desde IS NOT NULL
      AND o.first_seen_at IS NOT NULL AND o.first_seen_at >= f.emissao_automatica_desde
      AND o.platform IN ('mercado','shopee','tiktok') AND o.status IN ('pronto','fora_escopo') AND o.fulfill_external=0
      AND e.active=1 AND e.ambiente=1
      AND ((o.platform='mercado' AND o.status='pronto' AND lower(o.source_status) LIKE 'ready_to_ship/%')
        OR (o.platform='shopee' AND upper(o.source_status) IN (${SHOPEE_ACEITA_NOTA.map(s => `'${s}'`).join(',')}))
        OR (o.platform='tiktok' AND o.status='pronto' AND o.source_status IN ('AWAITING_SHIPMENT','AWAITING_COLLECTION')))
      AND NOT EXISTS (SELECT 1 FROM nfe_documents n WHERE n.order_id=o.id AND n.ambiente=1)
      AND NOT EXISTS (SELECT 1 FROM nfe_auto_queue q WHERE q.order_id=o.id)`).all() as any[];
  for (const row of candidates) {
    db.prepare("INSERT OR IGNORE INTO nfe_auto_queue(order_id,status,updated_at) VALUES (?,'pendente',?)").run(row.id, now());
  }

  const retryBefore = new Date(Date.now() - 60_000).toISOString();
  const jobs = db.prepare("SELECT order_id FROM nfe_auto_queue WHERE status IN ('pendente','processando') AND updated_at <= ? ORDER BY updated_at LIMIT 20").all(retryBefore) as any[];
  let processed = 0, blocked = 0;
  for (const job of jobs) {
    const claimed = tx(db, () => db.prepare("UPDATE nfe_auto_queue SET status='processando', attempts=attempts+1, updated_at=? WHERE order_id=? AND status IN ('pendente','processando') AND updated_at <= ?").run(now(), job.order_id, retryBefore).changes);
    if (!claimed) continue;
    try {
      const order = db.prepare(`SELECT o.id,o.status,o.source_status,o.platform,o.fulfill_external,s.name AS shop_name,sf.emissao_automatica,sf.emissao_ativa,sf.valor_percentual_bps,e.ambiente
        FROM orders o JOIN shops s ON s.id=o.shop_id JOIN shop_fiscal sf ON sf.shop_id=s.id
        JOIN nfe_emitters e ON e.id=sf.emitter_id WHERE o.id=?`).get(job.order_id) as any;
      if (!order || !order.emissao_automatica || !order.emissao_ativa || order.ambiente !== 1 || order.fulfill_external || order.status === 'cancelado'
        ) {
        throw new AppError('AUTO_NFE', 'Pedido deixou de atender às condições de emissão automática.');
      }

      const prior = db.prepare("SELECT id,status FROM nfe_documents WHERE order_id=? AND ambiente=1 ORDER BY id DESC LIMIT 1").get(job.order_id) as any;
      if (prior && !['autorizada','processando'].includes(prior.status)) {
        throw new AppError('AUTO_NFE', `Já existe uma tentativa de NF-e com situação ${prior.status}; revisão manual necessária.`);
      }

      let result: any;
      if (prior) result = await emitirPedido(db, broker, provider, dataDir, systemUser, Number(job.order_id), { ambiente: 1 });
      else {
        const organizado = (s: unknown) => order.platform === 'shopee' && !!s && !SHOPEE_ACEITA_NOTA.includes(String(s).toUpperCase());
        const aviso = 'O envio já foi organizado e a Shopee não recebe mais a nota deste pedido. Nota não emitida.';
        const saiu = order.source_status === 'saiu da lista da fonte'; // não diz se foi organizado ou cancelado: vale a situação lida na loja
        if (!saiu && organizado(order.source_status)) throw new AppError('AUTO_NFE', aviso);
        const preview = await previewOrder(db, provider, dataDir, Number(job.order_id));
        if (['CANCELLED', 'IN_CANCEL'].includes(String(preview.source.orderStatus).toUpperCase())) throw new AppError('AUTO_NFE', 'Pedido cancelado na Shopee. Nota não emitida.');
        if (organizado(preview.source.orderStatus)) throw new AppError('AUTO_NFE', aviso); // situação lida agora na Shopee
        if (!preview.ok) throw new AppError('AUTO_NFE', preview.problems.join(' · '));
        result = await emitirPedido(db, broker, provider, dataDir, systemUser, Number(job.order_id), {
          ambiente: preview.e.ambiente,
          totalCentavos: Math.round(preview.vNF * 100),
        });
      }
      const doc = result.doc;
      if (doc?.status === 'autorizada' && ['mercado','shopee','tiktok'].includes(order.platform)) {
        await deliverMarketplace(db, provider, dataDir, systemUser, Number(doc.id));
      }
      const delivery = doc?.id ? marketplaceDelivery(db, Number(doc.id)) as any : null;
      if (doc?.status === 'autorizada' && (!delivery || ['enviado', 'pendente'].includes(delivery.status) || (delivery.status === 'processando' && delivery.remote_ref))) { // pendente: sendWaitingShopee conclui o envio; processando com a chave já vista lá: confirmarEntregas confere depois
        db.prepare("UPDATE nfe_auto_queue SET status='emitida',last_error=NULL,updated_at=? WHERE order_id=?").run(now(), job.order_id);
        processed++;
      } else if (doc?.status === 'autorizada' || doc?.status === 'processando') {
        const attempts = Number((db.prepare('SELECT attempts FROM nfe_auto_queue WHERE order_id=?').get(job.order_id) as any)?.attempts ?? 0);
        const error = delivery?.detail ?? (doc?.status === 'processando' ? 'A SEFAZ ainda está processando a nota; nova consulta automática será feita.' : null);
        db.prepare("UPDATE nfe_auto_queue SET status=?,last_error=?,updated_at=? WHERE order_id=?")
          .run(attempts >= 8 ? 'bloqueada' : 'processando', attempts >= 8 ? `Limite de tentativas atingido. ${error ?? ''}`.trim() : error, now(), job.order_id);
        if (attempts >= 8) blocked++;
      } else {
        throw new AppError('AUTO_NFE', `A SEFAZ retornou a situação ${doc?.status ?? 'desconhecida'}; revisão necessária.`);
      }
    } catch (error: any) {
      const attempts = Number((db.prepare('SELECT attempts FROM nfe_auto_queue WHERE order_id=?').get(job.order_id) as any)?.attempts ?? 0);
      const message = String(error?.message ?? error).slice(0, 500);
      const transient = falhaPassageira(error?.status, message);
      const status = transient && attempts < 8 ? 'processando' : 'bloqueada';
      db.prepare('UPDATE nfe_auto_queue SET status=?,last_error=?,updated_at=? WHERE order_id=?').run(status, message, now(), job.order_id);
      if (status === 'bloqueada') blocked++;
    }
  }
  return { processed, blocked };
}
