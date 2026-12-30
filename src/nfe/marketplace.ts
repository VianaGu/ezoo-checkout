import type { DB } from '../db.ts';
import { audit, now, tx } from '../db.ts';
import { AppError, requireRole, type Actor } from '../domain/errors.ts';
import { HttpError, NetworkError } from '../channels/http.ts';
import type { MarketplacesProvider } from '../providers/marketplaces.ts';
import { xmlFile } from './emissao.ts';
import { ProviderUnavailableError } from '../providers/types.ts';

type DeliveryStatus = 'pendente' | 'enviando' | 'enviado' | 'processando' | 'erro';
type Result = { status: 'enviado' | 'processando' | 'pendente'; remoteRef?: string; detail?: string };
type Document = { id: number; status: string; ambiente: number; chave: string; order_number: string; external_id: string; shop_name: string; platform: string; order_status: string; source_status: string; fulfill_external: number };
type FiscalFile = { name: string; data: Buffer };
const SHOPEE_ESPERA_MIN = 5; // mínimo da Shopee; se ela ainda recusar, tenta de novo na volta seguinte
const importLogistics = new Set(['drop_off', 'xd_drop_off', 'cross_docking', 'xd_same_day']);

/** O ML só libera a etiqueta depois de aceitar a nota: envio nestas situações = nota aceita. */
const ML_ETIQUETA_LIBERADA = new Set(['ready_to_print', 'printed', 'ready_for_pickup', 'ready_for_dropoff', 'dropped_off', 'picked_up', 'authorized_by_carrier', 'in_hub', 'in_packing_list', 'packed']);
export const mlNotaAceita = (shipment: any) => ['shipped', 'delivered'].includes(shipment?.status)
  || (shipment?.status === 'ready_to_ship' && ML_ETIQUETA_LIBERADA.has(shipment?.substatus));

export function marketplaceDelivery(db: DB, docId: number) {
  return db.prepare('SELECT status, attempts, remote_ref, detail, updated_at FROM nfe_marketplace_delivery WHERE document_id = ?').get(docId);
}

export function requestMarketplaceDelivery(db: DB, docId: number) {
  db.prepare(`INSERT OR IGNORE INTO nfe_marketplace_delivery(document_id, status, updated_at)
    SELECT n.id, 'pendente', ? FROM nfe_documents n JOIN orders o ON o.id = n.order_id
    WHERE n.id = ? AND n.finalidade = 'venda' AND n.ambiente = 1 AND n.status = 'processando'
      AND o.platform IN ('mercado', 'shopee', 'tiktok') AND o.fulfill_external = 0`).run(now(), docId);
}

const tag = (xml: string, name: string) => xml.match(new RegExp(`<(?:\\w+:)?${name}(?:\\s[^>]*)?>([^<]*)</(?:\\w+:)?${name}>`))?.[1]?.trim();
export function requireAuthorizedXml(file: FiscalFile, key: string) {
  const xml = file.data.toString('utf8').trimStart();
  const prot = xml.match(/<(?:\w+:)?protNFe[\s>][\s\S]*?<\/(?:\w+:)?protNFe>/)?.[0] ?? '';
  const ide = xml.match(/<(?:\w+:)?ide[\s>][\s\S]*?<\/(?:\w+:)?ide>/)?.[0] ?? '';
  const signedKey = xml.match(/<(?:\w+:)?infNFe\b[^>]*\bId=["']NFe(\d{44})["']/)?.[1];
  if (signedKey !== key || !tag(prot, 'nProt') || !/<(?:\w+:)?nfeProc[\s>]/.test(xml) || !/<(?:\w+:)?Signature[\s>]/.test(xml) ||
      !/^\d{44}$/.test(key) || tag(prot, 'chNFe') !== key || !['100', '150'].includes(tag(prot, 'cStat') ?? '') ||
      tag(ide, 'mod') !== '55' || tag(ide, 'tpAmb') !== '1' || tag(prot, 'tpAmb') !== '1') {
    throw new AppError('XML_NFE', 'O XML precisa ser da NF-e autorizada em produção, com assinatura, protocolo e chave correspondentes.', 400);
  }
  return xml;
}

async function sendShopee(prov: MarketplacesProvider, d: Document, xml: string, onlyCheck: boolean): Promise<Result> {
  const acc = prov.broker.account('shopee', d.shop_name);
  if (!acc || d.external_id !== `sp:${acc.name}:${d.order_number}`) throw new AppError('CONTA', 'A conta Shopee do pedido não está conectada.', 400);
  const lookup = () => prov.sp.call(acc, 'GET', 'order/get_order_detail', {
    order_sn_list: d.order_number, response_optional_fields: 'invoice_data',
  });
  const order = (await lookup()).order_list?.find((x: any) => x.order_sn === d.order_number);
  if (!order) throw new AppError('PEDIDO', 'Pedido não localizado na conta Shopee.', 400);
  const remoteKey = String(order.invoice_data?.access_key ?? '');
  if (remoteKey && String(order.invoice_data?.status ?? '').toLowerCase() !== 'invalid') {
    if (remoteKey !== d.chave) throw new AppError('NOTA_EXISTENTE', 'O pedido já tem outra chave de NF-e na Shopee.', 409);
    if (!['', 'valid'].includes(String(order.invoice_data?.status ?? '').toLowerCase())) return { status: 'processando', remoteRef: remoteKey, detail: 'A chave consta no pedido e ainda aguarda validação pela Shopee.' };
    return { status: 'enviado', remoteRef: remoteKey };
  }
  if (onlyCheck && remoteKey === d.chave) throw new AppError('NOTA_REJEITADA', 'A Shopee informou que a nota está inválida. Confira o pedido na Central do Vendedor.', 409);
  if (onlyCheck) return { status: 'processando', detail: 'A Shopee ainda não confirmou a chave. Verifique o pedido antes de tentar novamente.' };
  if (!['INVOICE_PENDING', 'PENDING_INVOICE', 'READY_TO_SHIP'].includes(order.order_status)) {
    throw new AppError('STATUS_PEDIDO', `A Shopee só recebe a nota antes de o envio ser organizado (situação do pedido: ${order.order_status}).`, 409);
  }
  // A Shopee confere a chave na Receita e recusa ("Invalid NF-e") nota autorizada há menos de 5 minutos
  const autorizada = Date.parse(tag(xml.match(/<(?:\w+:)?protNFe[\s>][\s\S]*?<\/(?:\w+:)?protNFe>/)?.[0] ?? '', 'dhRecbto') ?? '') || 0;
  const minutos = (Date.now() - autorizada) / 60_000;
  const aguardar: Result = { status: 'pendente', detail: 'A Shopee só aceita a nota alguns minutos depois da autorização. O Checkout envia sozinho.' };
  if (minutos < SHOPEE_ESPERA_MIN) return aguardar;
  const form = new FormData();
  form.append('order_sn', d.order_number);
  form.append('file_type', '4'); // XML
  form.append('file', new Blob([xml], { type: 'application/octet-stream' }), 'procNFe.xml');
  try { await prov.sp.call(acc, 'POST', 'order/upload_invoice_doc', {}, form); }
  catch (err) {
    const m = err instanceof Error ? err.message : '';
    if (/invalid nf-?e/i.test(m) && minutos < 30) return aguardar;
    if (!/access key duplicated/i.test(m)) throw err; // repetida: a chave já está lá, a consulta abaixo confirma
  }
  const depois = await lookup().then(r => r.order_list?.find((x: any) => x.order_sn === d.order_number)?.invoice_data).catch(() => null);
  if (depois?.access_key === d.chave && ['', 'valid'].includes(String(depois.status ?? '').toLowerCase())) return { status: 'enviado', remoteRef: d.chave };
  return { status: 'processando', detail: 'XML recebido pela Shopee. Consulte para confirmar a chave no pedido.' };
}

/** TikTok Shop (Brasil): POST /fulfillment/202502/invoice/upload com o XML em base64. Antes, confere need_upload_invoice no pedido. */
export async function sendTikTok(prov: MarketplacesProvider, d: Document, xml: string, onlyCheck: boolean): Promise<Result> {
  const { acc, shop, order } = await prov.tt.rawByExternalId(d.external_id);
  if (String(order.id) !== d.order_number) throw new AppError('PEDIDO', 'Pedido não localizado na conta TikTok.', 400);
  const st = String(order.need_upload_invoice ?? '');
  if (st === 'INVOICE_UPLOADED') return { status: 'enviado', remoteRef: d.chave };
  if (st === 'INVOICE_PROCESSING') return { status: 'processando', detail: 'A TikTok está processando a nota deste pedido. Consulte de novo em alguns minutos.' };
  if (st === 'NO_NEED') throw new AppError('STATUS_PEDIDO', 'A TikTok informa que este pedido não precisa de nota enviada.', 409);
  if (onlyCheck) return { status: 'processando', detail: 'A TikTok ainda não confirmou a nota no pedido.' };
  if (st !== 'NEED_INVOICE') throw new AppError('STATUS_PEDIDO', `A TikTok não está pedindo nota para este pedido agora (situação: ${st || 'desconhecida'}).`, 409);
  const pkg = order.packages?.[0]?.id ?? (order.line_items ?? []).find((l: any) => l.package_id)?.package_id;
  if (!pkg) throw new AppError('PACOTE', 'A TikTok ainda não criou o pacote deste pedido. Tente de novo em alguns minutos.', 409);
  const r = await prov.tt.call(acc, 'POST', '/fulfillment/202502/invoice/upload', { shop, body: {
    invoices: [{ file: Buffer.from(xml, 'utf8').toString('base64'), file_type: 'XML', order_ids: [d.order_number], package_id: String(pkg) }],
  } });
  const errs = Array.isArray(r?.errors) ? r.errors : [];
  if (errs.length) throw new AppError('NOTA_REJEITADA', `A TikTok recusou a nota: ${String(errs[0]?.message ?? 'motivo não informado').slice(0, 200)}`, 409);
  return { status: 'processando', detail: 'XML recebido pela TikTok. Consulte para confirmar a nota no pedido.' };
}

async function sendMercadoLivre(prov: MarketplacesProvider, d: Document, xml: string, filename: string, onlyCheck: boolean): Promise<Result> {
  const acc = prov.broker.account('mercadolivre', d.shop_name);
  const prefix = `ml:${acc?.name}:`;
  const shipmentId = d.external_id.startsWith(prefix) ? d.external_id.slice(prefix.length) : '';
  if (!acc || !/^\d+$/.test(shipmentId) || !/^\d+$/.test(d.order_number)) throw new AppError('CONTA', 'Não foi possível identificar a conta, o envio e o pacote do Mercado Livre.', 400);
  const shipment = await prov.ml.fiscalShipment(acc, shipmentId);
  const logistic = shipment.logistic_type ?? shipment.logistic?.type;
  if (logistic === 'fulfillment' || ['cancelled', 'canceled'].includes(shipment.status)) throw new AppError('STATUS_PEDIDO', 'O envio está cancelado ou pertence ao Mercado Envios Full.', 409);
  if (importLogistics.has(logistic) || shipment.substatus === 'invoice_pending') {
    const path = `/shipments/${shipmentId}/invoice_data`;
    let remote;
    try { remote = await prov.ml.get(acc, path, { siteId: 'MLB' }); }
    catch (err) { if (!(err instanceof HttpError && err.status === 404)) throw err; }
    const key = String(remote?.fiscal_key ?? remote?.invoice_key ?? remote?.access_key ?? remote?.invoice_data?.fiscal_key ?? '');
    if (key) {
      if (key !== d.chave) throw new AppError('NOTA_EXISTENTE', 'O envio já tem outra chave de NF-e no Mercado Livre.', 409);
      if (remote?.status === 'rejected') throw new AppError('NOTA_REJEITADA', 'O Mercado Livre rejeitou a nota. Confira o motivo no painel do vendedor.', 409);
      if (remote?.status !== 'approved' && !mlNotaAceita(shipment)) return { status: 'processando', remoteRef: key, detail: 'O XML consta no envio e ainda aguarda aprovação pelo Mercado Livre.' };
      return { status: 'enviado', remoteRef: key };
    }
    if (onlyCheck) return { status: 'processando', detail: 'O Mercado Livre ainda não retornou a chave para este envio.' };
    if (shipment.status !== 'ready_to_ship' || shipment.substatus !== 'invoice_pending') {
      throw new AppError('STATUS_PEDIDO', 'O envio precisa estar pronto com nota pendente para importar o XML.', 409);
    }
    await prov.ml.sendInvoice(acc, path + '/?siteId=MLB', xml);
    return { status: 'processando', detail: 'XML recebido pelo Mercado Livre. Consulte para confirmar a importação.' };
  }

  const path = `/packs/${d.order_number}/fiscal_documents`;
  const attachments = await prov.ml.get(acc, path);
  const existing = Array.isArray(attachments) ? attachments : attachments?.fiscal_documents ?? attachments?.ids;
  if (!Array.isArray(existing)) throw new AppError('CONTRATO', 'O Mercado Livre retornou uma lista de anexos em formato desconhecido.', 502);
  const sameFile = existing.find((x: any) => x?.filename === filename && typeof x.id === 'string');
  if (sameFile) {
    const downloaded = await prov.ml.get(acc, path + '/' + encodeURIComponent(sameFile.id));
    if (typeof downloaded === 'string') {
      requireAuthorizedXml({ name: filename, data: Buffer.from(downloaded) }, d.chave);
      return { status: 'enviado', remoteRef: sameFile.id };
    }
  }
  if (existing.length) {
    throw new AppError('NOTA_EXISTENTE', 'O pacote já tem um documento fiscal anexado. Confira-o no Mercado Livre antes de enviar outro.', 409);
  }
  if (onlyCheck) return { status: 'processando', detail: 'O Mercado Livre ainda não mostrou um documento anexado ao pacote.' };
  const body = new FormData();
  body.append('fiscal_document', new Blob([xml], { type: 'application/xml' }), filename);
  const result = await prov.ml.sendInvoice(acc, path, body);
  const remoteRef = typeof result?.ids?.[0] === 'string' ? result.ids[0] : undefined;
  return remoteRef ? { status: 'enviado', remoteRef } : { status: 'processando', detail: 'Resposta sem identificador de anexo. Confira o pacote no Mercado Livre.' };
}

export async function deliverMarketplace(db: DB, prov: MarketplacesProvider, dataDir: string, actor: Actor, docId: number, onlyCheck = false) {
  requireRole(actor, 'supervisor');
  const d = db.prepare(`SELECT n.id, n.status, n.finalidade, n.ambiente, n.chave, o.order_number, o.external_id, o.platform,
    o.status AS order_status, o.source_status, o.fulfill_external, s.name AS shop_name FROM nfe_documents n
    JOIN orders o ON o.id = n.order_id JOIN shops s ON s.id = o.shop_id WHERE n.id = ?`).get(docId) as Document | undefined;
  if (!d || (d as any).finalidade !== 'venda' || d.status !== 'autorizada' || d.ambiente !== 1 || d.fulfill_external || d.order_status === 'cancelado' || !['mercado', 'shopee', 'tiktok'].includes(d.platform)) {
    throw new AppError('NF_MARKETPLACE', 'O envio exige uma NF-e de produção autorizada de um pedido elegível do Mercado Livre, da Shopee ou do TikTok.', 400);
  }
  const previous = tx(db, () => {
    const current = marketplaceDelivery(db, docId);
    if (current?.status === 'enviado' || (current?.status === 'enviando' && Date.now() - Date.parse(String(current.updated_at)) < 600_000)) {
      return current;
    }
    if (current?.status === 'processando' || current?.status === 'enviando') onlyCheck = true;
    db.prepare(`INSERT INTO nfe_marketplace_delivery(document_id, status, attempts, updated_at)
      VALUES (?, 'enviando', ?, ?) ON CONFLICT(document_id)
      DO UPDATE SET status = 'enviando', attempts = attempts + excluded.attempts, updated_at = excluded.updated_at`)
      .run(docId, onlyCheck ? 0 : 1, now());
    return null;
  });
  if (previous) return previous;
  let status: DeliveryStatus;
  let remoteRef: string | undefined;
  let detail: string | undefined;
  try {
    const file = xmlFile(db, dataDir, docId);
    const xml = requireAuthorizedXml(file, d.chave);
    const result = d.platform === 'shopee' ? await sendShopee(prov, d, xml, onlyCheck)
      : d.platform === 'tiktok' ? await sendTikTok(prov, d, xml, onlyCheck)
      : await sendMercadoLivre(prov, d, xml, file.name, onlyCheck);
    ({ status, remoteRef, detail } = result);
  } catch (err) {
    status = err instanceof HttpError && (err.status >= 500 || err.status === 429) || (err instanceof TypeError || err instanceof NetworkError || (err instanceof Error && ['TimeoutError', 'AbortError'].includes(err.name))) ? 'processando' : 'erro';
    if (err instanceof AppError) detail = err.message;
    else if (err instanceof ProviderUnavailableError) detail = err.message.slice(0, 300);
    else if (err instanceof HttpError) {
      const rawCode = (err.body as { error?: unknown })?.error;
      const code = typeof rawCode === 'string' && /^[a-z0-9_]{1,60}$/i.test(rawCode) ? ` (${rawCode})` : '';
      detail = `Marketplace respondeu com HTTP ${err.status}${code}.`;
    } else detail = 'O marketplace não confirmou a operação. Confira a conexão e consulte o pedido antes de reenviar.';
  }
  tx(db, () => {
    db.prepare('UPDATE nfe_marketplace_delivery SET status = ?, remote_ref = ?, detail = ?, updated_at = ? WHERE document_id = ?')
      .run(status, remoteRef ?? null, detail ?? null, now(), docId);
    audit(db, { userId: actor.userId, action: `nfe.marketplace.${status}`, entity: 'nfe', entityId: docId, details: { platform: d.platform, onlyCheck } });
  });
  return marketplaceDelivery(db, docId)!;
}

/** Tira da revisão o que já se resolveu por outro caminho. A linha fica na fila como `emitida`, para o automático nunca emitir de novo. */
export function limparRevisao(db: DB) {
  // nota emitida pela tela (ou em massa) e aceita pelo marketplace
  db.prepare(`UPDATE nfe_auto_queue SET status = 'emitida', last_error = NULL, updated_at = ? WHERE status = 'bloqueada' AND EXISTS (
    SELECT 1 FROM nfe_documents n JOIN nfe_marketplace_delivery d ON d.document_id = n.id
    WHERE n.order_id = nfe_auto_queue.order_id AND n.status = 'autorizada' AND n.ambiente = 1 AND n.finalidade = 'venda' AND d.status = 'enviado')`).run(now());
  // Mercado Livre com etiqueta liberada e nenhuma nota nossa: a nota foi feita por outro sistema
  const rows = db.prepare(`SELECT q.order_id, o.source_status FROM nfe_auto_queue q JOIN orders o ON o.id = q.order_id
    WHERE q.status = 'bloqueada' AND o.platform = 'mercado' AND NOT EXISTS (SELECT 1 FROM nfe_documents n WHERE n.order_id = o.id AND n.ambiente = 1)`).all() as any[];
  for (const r of rows) {
    const [status, substatus] = String(r.source_status ?? '').split('/');
    if (mlNotaAceita({ status, substatus })) db.prepare("UPDATE nfe_auto_queue SET status = 'emitida', last_error = 'Nota feita fora do Checkout.', updated_at = ? WHERE order_id = ? AND status = 'bloqueada'").run(now(), r.order_id);
  }
}

const CONFIRMAR_A_CADA_MIN = 5;
/** Pedido em revisão que saiu da lista da loja: pergunta à loja se foi cancelado e, se foi, tira da revisão. Só consulta a loja.
 *  Com nota autorizada ou em andamento fica na revisão (a NF-e precisa ser cancelada). IN_CANCEL espera: o cancelamento pode ser recusado. */
export async function limparCancelados(db: DB, prov: Pick<MarketplacesProvider, 'getOrder'>) {
  const antes = new Date(Date.now() - CONFIRMAR_A_CADA_MIN * 60_000).toISOString();
  const rows = db.prepare(`SELECT o.id, o.external_id FROM nfe_auto_queue q JOIN orders o ON o.id = q.order_id
    WHERE q.status = 'bloqueada' AND q.updated_at <= ? AND o.status <> 'pronto'
      AND NOT EXISTS (SELECT 1 FROM nfe_documents n WHERE n.order_id = o.id AND n.ambiente = 1 AND n.status IN ('autorizada','processando'))
    ORDER BY q.updated_at LIMIT 5`).all(antes) as any[];
  for (const { id, external_id } of rows) {
    const o = await prov.getOrder(external_id).catch(() => null);
    const cancelado = o?.status === 'cancelado' && o.sourceStatus !== 'IN_CANCEL';
    tx(db, () => {
      if (cancelado) db.prepare("UPDATE orders SET status = 'cancelado', source_status = ? WHERE id = ? AND status <> 'pronto'").run(o!.sourceStatus ?? 'CANCELLED', id);
      db.prepare(`UPDATE nfe_auto_queue SET status = ?, last_error = CASE WHEN ? THEN 'Pedido cancelado na loja. Nota não emitida.' ELSE last_error END, updated_at = ? WHERE order_id = ? AND status = 'bloqueada'`)
        .run(cancelado ? 'emitida' : 'bloqueada', cancelado ? 1 : 0, now(), id);
    });
  }
}

/** Confere de novo as notas já entregues que o marketplace ainda não tinha confirmado. Só consulta: nunca reenvia nem emite.
 *  Acerta também a fila automática: nota que saiu não conta como problema; recusada pelo marketplace volta para revisão. */
export async function confirmarEntregas(db: DB, prov: MarketplacesProvider, dataDir: string) {
  limparRevisao(db);
  await limparCancelados(db, prov);
  const u = db.prepare("SELECT id FROM users WHERE active = 1 AND role = 'administrador' ORDER BY id LIMIT 1").get() as any;
  if (!u) return;
  const atras = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
  const rows = db.prepare(`SELECT d.document_id AS id, n.order_id FROM nfe_marketplace_delivery d JOIN nfe_documents n ON n.id = d.document_id JOIN orders o ON o.id = n.order_id
    WHERE d.status = 'processando' AND d.updated_at <= ? AND n.created_at >= ? AND o.status <> 'cancelado' AND o.fulfill_external = 0
      AND n.status = 'autorizada' AND n.ambiente = 1 AND n.finalidade = 'venda' ORDER BY d.updated_at LIMIT 10`).all(atras(CONFIRMAR_A_CADA_MIN), atras(15 * 1440)) as any[];
  for (const { id, order_id } of rows) {
    const r = await deliverMarketplace(db, prov, dataDir, { userId: Number(u.id), role: 'administrador', stationId: null }, Number(id), true).catch(() => null) as any;
    // sem a chave vista no marketplace (ou consulta que falhou) não dá para dizer que a nota chegou: a revisão fica como está
    if (!r || !(['enviado', 'erro'].includes(r.status) || (r.status === 'processando' && r.remote_ref))) continue;
    db.prepare("UPDATE nfe_auto_queue SET status = ?, last_error = ?, updated_at = ? WHERE order_id = ? AND status IN ('bloqueada','emitida')")
      .run(r.status === 'erro' ? 'bloqueada' : 'emitida', r.status === 'erro' ? r.detail : null, now(), order_id);
  }
}

/** Envia as notas da Shopee que esperavam o prazo dela. Só as que já tiveram o envio pedido (na tela ou no automático). */
export async function sendWaitingShopee(db: DB, prov: MarketplacesProvider, dataDir: string) {
  const u = db.prepare("SELECT id FROM users WHERE active = 1 AND role = 'administrador' ORDER BY id LIMIT 1").get() as any;
  if (!u) return;
  const ids = db.prepare(`SELECT d.document_id AS id FROM nfe_marketplace_delivery d JOIN nfe_documents n ON n.id = d.document_id JOIN orders o ON o.id = n.order_id
    WHERE d.status = 'pendente' AND d.attempts > 0 AND o.platform = 'shopee' AND o.status <> 'cancelado' AND n.status = 'autorizada' AND n.ambiente = 1 AND n.finalidade = 'venda'
      AND n.updated_at <= ? ORDER BY d.updated_at LIMIT 20`).all(new Date(Date.now() - SHOPEE_ESPERA_MIN * 60_000).toISOString()) as any[]; // só as que já podem ir: as novas não ocupam a vez
  for (const { id } of ids) await deliverMarketplace(db, prov, dataDir, { userId: Number(u.id), role: 'administrador', stationId: null }, Number(id)).catch(() => {});
}
