// TikTok Shop — Open API 2023-09 (oficial). Leitura de pedidos; etiqueta oficial (TikTok Shipping) organizando a coleta, como na Shopee.
// O token é por conta (seller); cada conta pode ter várias lojas (shop_cipher em broker.tiktokShops).
import type { SourceOrder, SourceOrderLine, SourcePackage, NormalizedStatus } from './types.ts';
import { ProviderUnavailableError } from './types.ts';
import type { TokenBroker, Account } from '../channels/broker.ts';
import { tiktokCall, TikTokApiError, TOKEN_CODES } from '../channels/tiktok-api.ts';
import type { TikTokShop } from '../channels/tiktok-api.ts';
import { httpBinary } from '../channels/http.ts';

const STATUS: Record<string, NormalizedStatus> = {
  AWAITING_SHIPMENT: 'pronto', PARTIALLY_SHIPPING: 'pronto', AWAITING_COLLECTION: 'pronto',
  IN_TRANSIT: 'expedido', DELIVERED: 'expedido', COMPLETED: 'expedido',
  CANCELLED: 'cancelado', UNPAID: 'fora_escopo', ON_HOLD: 'fora_escopo',
};

const TIKTOK_TEXT: Record<string, string> = {
  UNPAID: 'Não pago', ON_HOLD: 'Retido', AWAITING_SHIPMENT: 'Aguardando envio', PARTIALLY_SHIPPING: 'Envio parcial', AWAITING_COLLECTION: 'Aguardando coleta (etiqueta)',
  IN_TRANSIT: 'Em trânsito', DELIVERED: 'Entregue', COMPLETED: 'Concluído', CANCELLED: 'Cancelado',
};

export class TikTokChannel {
  readonly channel = 'tiktok' as const;
  private broker: TokenBroker;
  /** Permite injetar respostas falsas nos testes. */
  fetchJson?: (url: string, init: RequestInit) => Promise<any>;
  fetchBinary: (url: string) => Promise<{ contentType: string; data: Buffer }> = url => httpBinary(url);
  sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
  constructor(broker: TokenBroker) { this.broker = broker; }

  async call(acc: Account, method: 'GET' | 'POST', path: string, opts: { params?: Record<string, unknown>; body?: unknown; shop?: TikTokShop | null } = {}, retry = true): Promise<any> {
    if (!this.broker.tiktokOwned()) throw new ProviderUnavailableError('O Checkout ainda não é o responsável pelos tokens do TikTok.');
    const t = await this.broker.getToken('tiktok', acc.name);
    const app = this.broker.tiktokApp(acc.name)!; // o app desta loja (lido depois do token, para os dois serem do mesmo app)
    try {
      return await tiktokCall(app, t.access_token!, method, path, { params: opts.params, body: opts.body, shopCipher: opts.shop?.cipher ?? null }, this.fetchJson);
    } catch (e) {
      if (retry && e instanceof TikTokApiError && TOKEN_CODES.has(e.code)) { await this.broker.getToken('tiktok', acc.name, true); return this.call(acc, method, path, opts, false); }
      if (e instanceof TikTokApiError && e.code === 21004019) throw new ProviderUnavailableError('TikTok: a etiqueta só sai depois que a NF-e do pedido for enviada à TikTok (Seller Center → pedido → enviar nota). Envie a nota e clique em Imprimir de novo.');
      if (e instanceof TikTokApiError && e.code === 105005) throw new ProviderUnavailableError('TikTok: o app desta loja não tem permissão (scope) para esta consulta. No Partner Center, abra o app e ligue as permissões de lojas autorizadas, pedidos e envio (fulfillment). Depois autorize a loja de novo em Lojas conectadas → App / reconectar.');
      if (e instanceof TikTokApiError && e.code === 36009005) throw new ProviderUnavailableError('TikTok: a autorização desta loja é de outro app (a chave do app foi trocada depois). Autorize a loja de novo em Lojas conectadas → App / reconectar, com o link de autorização do app que está cadastrado.');
      throw e instanceof ProviderUnavailableError ? e : new ProviderUnavailableError((e as Error).message);
    }
  }

  /** Lojas da conta; se ainda não houver, busca na TikTok e guarda. */
  async shops(acc: Account): Promise<TikTokShop[]> {
    const known = this.broker.tiktokShops(acc.name);
    if (known.length) return known;
    const d = await this.call(acc, 'GET', '/authorization/202309/shops');
    const shops: TikTokShop[] = (d.shops ?? []).map((s: any) => ({ id: String(s.id), name: String(s.name ?? ''), region: String(s.region ?? ''), cipher: String(s.cipher ?? ''), code: s.code }));
    // Sem loja não há o que consultar: avisa em vez de parecer "zero pedidos".
    if (!shops.length) throw new ProviderUnavailableError('TikTok: a autorização desta conta não trouxe nenhuma loja. Autorize de novo em Lojas conectadas → App / reconectar, entrando com a conta principal da loja.');
    this.broker.setTikTokShops(acc.name, shops);
    return shops;
  }

  toSource(acc: Account, shop: TikTokShop, o: any): SourceOrder {
    // Na TikTok cada line_item é UMA unidade: agrupa por SKU para chegar à quantidade.
    const bySku = new Map<string, SourceOrderLine>();
    const byPkg = new Map<string, Map<string, number>>();
    for (const li of o.line_items ?? []) {
      if (li.display_status === 'CANCELLED') continue;
      const key = String(li.sku_id ?? li.seller_sku ?? li.id);
      const cur = bySku.get(key);
      if (cur) cur.qty += 1;
      else bySku.set(key, { externalLineId: key, commercialSku: String(li.seller_sku || li.sku_id || li.id), name: String(li.product_name ?? ''), variant: li.sku_name || null, imageUrl: li.sku_image || null, qty: 1 });
      const pk = String(li.package_id ?? '');
      if (!byPkg.has(pk)) byPkg.set(pk, new Map());
      const m = byPkg.get(pk)!; m.set(key, (m.get(key) ?? 0) + 1);
    }
    const lines = [...bySku.values()];
    let packages: SourcePackage[] = [...byPkg.entries()].filter(([pk]) => pk).map(([pk, m], i) => ({
      volumeNo: i + 1, trackingCode: null, labelRef: pk, lines: [...m.entries()].map(([externalLineId, qty]) => ({ externalLineId, qty })),
    }));
    if (!packages.length) packages = [{ volumeNo: 1, trackingCode: null, labelRef: null, lines: lines.map(l => ({ externalLineId: l.externalLineId, qty: l.qty })) }];
    const shopName = shop.name || acc.name;
    const deadline = o.rts_sla_time || o.tts_sla_time || o.shipping_due_time;
    return {
      externalId: `tt:${acc.name}:${shop.id}:${o.id}`, orderNumber: String(o.id),
      shop: { externalId: `tiktok:${acc.name}:${shop.id}`, name: shopName, platform: 'tiktok' },
      status: STATUS[o.status] ?? 'fora_escopo', sourceStatus: o.status ?? null,
      fulfillExternal: o.fulfillment_type === 'FULFILLMENT_BY_TIKTOK',
      deadlineAt: deadline ? new Date(Number(deadline) * 1000).toISOString() : null,
      lines, packages,
    };
  }

  /** Pedidos a expedir (aguardando envio/coleta) dos últimos 30 dias, de todas as lojas da conta. */
  async listOrders(acc: Account): Promise<SourceOrder[]> {
    const out: SourceOrder[] = [];
    const now = Math.floor(Date.now() / 1000);
    for (const shop of await this.shops(acc)) {
      for (const status of ['AWAITING_SHIPMENT', 'AWAITING_COLLECTION']) {
        let token = '';
        for (let page = 0; page < 20; page++) {
          const d = await this.call(acc, 'POST', '/order/202309/orders/search', {
            shop, params: { page_size: 100, page_token: token, sort_field: 'create_time', sort_order: 'DESC' },
            body: { order_status: status, create_time_ge: now - 30 * 86400, create_time_lt: now },
          });
          for (const o of d.orders ?? []) out.push(this.toSource(acc, shop, o));
          token = d.next_page_token ?? '';
          if (!token) break;
        }
      }
    }
    return out;
  }

  /** Pedidos antigos (aba Pedidos antigos): qualquer situação, por data da compra, de todas as lojas da conta. Só leitura. */
  async searchOrders(acc: Account, fromSec: number, toSec: number, cap: number): Promise<{ orders: SourceOrder[]; capped: boolean }> {
    const out: SourceOrder[] = [];
    for (const shop of await this.shops(acc)) {
      let token = '';
      for (let page = 0; page < 50; page++) {
        const d = await this.call(acc, 'POST', '/order/202309/orders/search', {
          shop, params: { page_size: 100, page_token: token, sort_field: 'create_time', sort_order: 'DESC' },
          body: { create_time_ge: fromSec, create_time_lt: toSec },
        });
        for (const o of d.orders ?? []) { out.push(this.oldRow(acc, shop, o)); if (out.length >= cap) return { orders: out, capped: true }; }
        token = d.next_page_token ?? '';
        if (!token) break;
      }
    }
    return { orders: out, capped: false };
  }

  async findByNumber(acc: Account, id: string): Promise<SourceOrder[]> {
    if (!/^\d{10,25}$/.test(id)) return [];
    const out: SourceOrder[] = [];
    for (const shop of await this.shops(acc)) {
      const d = await this.call(acc, 'GET', '/order/202309/orders', { shop, params: { ids: id } }).catch(() => null);
      for (const o of d?.orders ?? []) out.push(this.oldRow(acc, shop, o));
    }
    return out;
  }

  private oldRow(acc: Account, shop: TikTokShop, o: any): SourceOrder {
    const src = this.toSource(acc, shop, o);
    if (o.tracking_number) for (const p of src.packages) p.trackingCode = p.trackingCode ?? o.tracking_number;
    return { ...src, statusText: TIKTOK_TEXT[o.status] ?? o.status ?? null, createdAt: o.create_time ? new Date(Number(o.create_time) * 1000).toISOString() : null };
  }

  /** Conta, loja (com cipher) e pedido cru da TikTok a partir do external_id do Checkout: tt:<conta>:<loja>:<pedido>. Usado pela NF-e. */
  async rawByExternalId(externalId: string) {
    const [pre, conta, shopId, orderId] = String(externalId).split(':');
    const acc = pre === 'tt' ? this.broker.account('tiktok', conta) : null;
    if (!acc || !shopId || !orderId) throw new ProviderUnavailableError('Não foi possível identificar a conta e a loja TikTok deste pedido.');
    const shop = (await this.shops(acc)).find(s => s.id === shopId);
    if (!shop) throw new ProviderUnavailableError(`Loja TikTok ${shopId} não encontrada na conta ${acc.name}.`);
    const o = (await this.call(acc, 'GET', '/order/202309/orders', { shop, params: { ids: orderId } })).orders?.[0];
    if (!o) throw new ProviderUnavailableError('Pedido não encontrado na TikTok.');
    return { acc, shop, order: o };
  }

  async getOrder(acc: Account, id: string): Promise<SourceOrder | null> {
    const [shopId, orderId] = id.split(':');
    const shop = (await this.shops(acc)).find(s => s.id === shopId);
    if (!shop) throw new ProviderUnavailableError(`Loja TikTok ${shopId} não encontrada na conta ${acc.name}.`);
    const d = await this.call(acc, 'GET', '/order/202309/orders', { shop, params: { ids: orderId } });
    const o = (d.orders ?? [])[0];
    return o ? this.toSource(acc, shop, o) : null;
  }

  /**
   * Organiza o envio como COLETA (TikTok Shipping). Compromete o envio na TikTok: chamado ao imprimir ou pelo automático (domain/organizar.ts), em conta com
   * etiqueta oficial ligada. Usa o primeiro horário de coleta disponível; sem coleta, usa "levar ao ponto" (drop-off).
   */
  async arrangePickup(acc: Account, shop: TikTokShop, packageId: string) {
    const slots = await this.call(acc, 'GET', `/fulfillment/202309/packages/${packageId}/handover_time_slots`, { shop });
    const now = Math.floor(Date.now() / 1000);
    let body: any;
    if (slots.can_pickup) {
      const slot = (slots.pickup_slots ?? []).find((x: any) => x.avaliable !== false && Number(x.end_time) > now);
      if (!slot) throw new Error('A TikTok não tem horário de coleta disponível agora.');
      body = { handover_method: 'PICKUP', pickup_slot: { start_time: Number(slot.start_time), end_time: Number(slot.end_time) } };
    } else if (slots.can_drop_off) body = { handover_method: 'DROP_OFF' };
    else throw new Error('A TikTok não oferece coleta nem ponto de entrega para este pacote.');
    await this.call(acc, 'POST', `/fulfillment/202309/packages/${packageId}/ship`, { shop, body });
    return body.handover_method as 'PICKUP' | 'DROP_OFF';
  }

  /** Marca a coleta sem baixar etiqueta. Já organizado = nada a fazer. */
  async arrangeShipment(acc: Account, id: string, packageId: string | null) {
    const [shopId, orderId] = id.split(':');
    const shop = (await this.shops(acc)).find(s => s.id === shopId);
    if (!shop) throw new Error(`Loja TikTok ${shopId} não encontrada na conta ${acc.name}.`);
    const o = (await this.call(acc, 'GET', '/order/202309/orders', { shop, params: { ids: orderId } })).orders?.[0];
    if (['AWAITING_COLLECTION', 'IN_TRANSIT', 'DELIVERED', 'COMPLETED'].includes(o?.status)) return { arranged: false };
    if (o?.status !== 'AWAITING_SHIPMENT' && o?.status !== 'PARTIALLY_SHIPPING') throw new Error(`A TikTok não deixa organizar agora (situação do pedido: ${o?.status ?? 'não encontrado'}).`);
    const pkg = packageId || o.packages?.[0]?.id || (o.line_items ?? []).find((l: any) => l.package_id)?.package_id;
    if (!pkg) throw new Error('A TikTok ainda não criou o pacote deste pedido.');
    const det = await this.call(acc, 'GET', `/fulfillment/202309/packages/${pkg}`, { shop });
    if (det.shipping_type && det.shipping_type !== 'TIKTOK') throw new Error('Pedido com envio pelo vendedor: não há coleta da TikTok para marcar.');
    if (det.package_status === 'PROCESSING' || det.handover_method) return { arranged: false };
    await this.arrangePickup(acc, shop, pkg);
    return { arranged: true };
  }

  /** Etiqueta oficial (PDF A6 = 10x15). Pedido ainda não organizado (AGUARDANDO ENVIO) é organizado como coleta antes. */
  async getShippingLabel(acc: Account, id: string, packageId: string | null, opts: { noArrange?: boolean } = {}) {
    const [shopId, orderId] = id.split(':');
    const shop = (await this.shops(acc)).find(s => s.id === shopId);
    if (!shop) throw new Error(`Loja TikTok ${shopId} não encontrada na conta ${acc.name}.`);
    const order = async () => (await this.call(acc, 'GET', '/order/202309/orders', { shop, params: { ids: orderId } })).orders?.[0];
    let o = await order();
    if (!o) throw new Error('Pedido não encontrado na TikTok.');
    const pkg = packageId || o.packages?.[0]?.id || (o.line_items ?? []).find((l: any) => l.package_id)?.package_id;
    if (!pkg) throw new Error('A TikTok ainda não criou o pacote deste pedido. Tente de novo em alguns minutos.');
    const det = await this.call(acc, 'GET', `/fulfillment/202309/packages/${pkg}`, { shop });
    if (det.shipping_type && det.shipping_type !== 'TIKTOK') throw new Error('Pedido com envio pelo vendedor: a TikTok não emite etiqueta para ele.');
    let arranged = false;
    if (o.status === 'AWAITING_SHIPMENT' || o.status === 'PARTIALLY_SHIPPING') {
      // PROCESSING / handover_method preenchido = já organizado (no Seller Center ou numa impressão anterior)
      if (det.package_status !== 'PROCESSING' && !det.handover_method) {
        if (opts.noArrange) throw new Error('Pedido TikTok ainda não organizado: não tem etiqueta para baixar de novo.');
        await this.arrangePickup(acc, shop, pkg); arranged = true;
      }
      for (let i = 0; i < 10; i++) { await this.sleep(1500); o = await order(); if (o?.status !== 'AWAITING_SHIPMENT') break; }
    }
    if (o?.status === 'CANCELLED') throw new Error('Pedido TikTok cancelado: não dá para gerar etiqueta.');
    if (!['AWAITING_COLLECTION', 'PARTIALLY_SHIPPING', 'AWAITING_SHIPMENT', 'IN_TRANSIT'].includes(o?.status)) throw new Error(`Pedido TikTok em ${o?.status}: não dá para gerar etiqueta.`);
    // A etiqueta só sai depois que a TikTok gera o rastreio
    let doc: any = null;
    for (let i = 0; i < 12; i++) {
      try { doc = await this.call(acc, 'GET', `/fulfillment/202309/packages/${pkg}/shipping_documents`, { shop, params: { document_type: 'SHIPPING_LABEL', document_size: 'A6', document_format: 'PDF' } }); }
      catch (e) { if (i === 11) throw e; }
      if (doc?.doc_url) break;
      await this.sleep(2000);
    }
    if (!doc?.doc_url) throw new Error(`A TikTok ainda não gerou a etiqueta${arranged ? ' (coleta já organizada)' : ''}. Tente imprimir de novo em alguns minutos.`);
    const r = await this.fetchBinary(doc.doc_url);
    if (r.data.subarray(0, 4).toString() !== '%PDF') throw new Error(`A TikTok não devolveu o PDF da etiqueta: ${r.data.toString('utf8').slice(0, 120)}`);
    return { format: 'pdf' as const, data: r.data, trackingCode: doc.tracking_number || det.tracking_number || null, arranged };
  }
}
