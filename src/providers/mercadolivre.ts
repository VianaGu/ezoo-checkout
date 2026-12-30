// Mercado Livre — API oficial. Leitura de pedidos e (com trava por conta) download da etiqueta oficial.
// Unidade de expedição = ENVIO (shipment): um pack com vários pedidos tem um único envio e uma única etiqueta.
import type { SourceOrder, SourceOrderLine } from './types.ts';
import { ProviderUnavailableError } from './types.ts';
import type { TokenBroker, Account } from '../channels/broker.ts';
import { httpJson, httpBinary, HttpError } from '../channels/http.ts';
import { unzipFirst } from '../channels/unzip.ts';

const API = 'https://api.mercadolibre.com';
/** Data no formato que a busca de pedidos do ML pede: 2026-12-01T00:00:00.000-03:00 (horário de Brasília). */
export const mlDate = (iso: string) => new Date(Date.parse(iso) - 3 * 3600_000).toISOString().replace('Z', '-03:00');
type ShipInfo = { id: string; status: string; substatus: string | null; logistic: string | null; tracking: string | null; deadline: string | null; at: number };

export class MercadoLivreChannel {
  readonly channel = 'mercadolivre' as const;
  private broker: TokenBroker;
  private shipCache = new Map<string, ShipInfo>();
  maxOrdersPerAccount = 600;
  constructor(broker: TokenBroker) { this.broker = broker; }

  async get(acc: Account, path: string, params: Record<string, string | number> = {}, retry = true, extraHeaders: Record<string, string> = {}): Promise<any> {
    const t = await this.broker.getToken('mercadolivre', acc.name);
    const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
    const headers = { ...extraHeaders, Authorization: `Bearer ${t.access_token}` };
    try {
      return await httpJson(`${API}${path}${qs ? '?' + qs : ''}`, { headers });
    } catch (e) {
      if (e instanceof HttpError && e.status === 401 && retry) { await this.broker.getToken('mercadolivre', acc.name, true); return this.get(acc, path, params, false, extraHeaders); }
      throw e;
    }
  }

  async fiscalShipment(acc: Account, id: string) {
    return this.get(acc, `/shipments/${id}`, {}, true, { 'x-format-new': 'true' });
  }

  async sendInvoice(acc: Account, path: string, body: string | FormData) {
    const token = await this.broker.getToken('mercadolivre', acc.name);
    const headers: Record<string, string> = { Authorization: `Bearer ${token.access_token}` };
    if (typeof body === 'string') headers['Content-Type'] = 'application/xml';
    return httpJson(API + path, { method: 'POST', headers, body, retries: 0, redirect: 'error' });
  }

  private async shipment(acc: Account, id: string, fresh = false): Promise<ShipInfo> {
    const c = this.shipCache.get(id);
    // logistic_type não muda; status/rastreio são revistos a cada 10 min (ou sempre, na revalidação)
    if (c && !fresh && (c.logistic === 'fulfillment' || Date.now() - c.at < 10 * 60_000)) return c;
    const s = await this.get(acc, `/shipments/${id}`);
    const logistic = s.logistic_type ?? s.logistic?.type ?? null;
    let deadline: string | null = s.lead_time?.estimated_handling_limit?.date ?? s.shipping_option?.estimated_handling_limit?.date ?? null;
    if (!deadline && logistic !== 'fulfillment' && s.status === 'ready_to_ship') {
      // prazo de despacho ("enviar até") só para envios que saem do galpão
      try { const sla = await this.get(acc, `/shipments/${id}/sla`); deadline = sla?.expected_date ? new Date(sla.expected_date).toISOString() : null; } catch { /* opcional */ }
    }
    const info: ShipInfo = { id, status: s.status, substatus: s.substatus ?? null, logistic, tracking: s.tracking_number ?? null, deadline, at: Date.now() };
    this.shipCache.set(id, info);
    return info; // endereço/nome do destinatário NÃO são guardados
  }

  private toSource(acc: Account, shipmentId: string, orders: any[], ship: ShipInfo): SourceOrder {
    const lines: SourceOrderLine[] = [];
    for (const o of orders) for (const it of o.order_items ?? []) {
      const item = it.item ?? {};
      const variant = (item.variation_attributes ?? []).map((a: any) => `${a.name}: ${a.value_name}`).join(' · ') || null;
      lines.push({ externalLineId: `${o.id}-${item.id}-${item.variation_id ?? 0}`, commercialSku: String(item.seller_sku || item.seller_custom_field || `${item.id}${item.variation_id ? '-' + item.variation_id : ''}`),
        name: item.title ?? item.id, variant, imageUrl: null, qty: Number(it.quantity ?? 0) });
    }
    const cancelled = orders.some(o => o.status === 'cancelled');
    // Em cross docking/drop off, o ML mantém status=ready_to_ship após a entrega
    // à transportadora; o substatus indica que o pacote já está a caminho.
    const carrierReceived = ['dropped_off', 'picked_up', 'authorized_by_carrier', 'in_hub'].includes(ship.substatus ?? '');
    const status = cancelled ? 'cancelado'
      : ship.status === 'ready_to_ship' && carrierReceived ? 'expedido'
      : ship.status === 'ready_to_ship' ? 'pronto'
      : ['shipped', 'delivered'].includes(ship.status) ? 'expedido' : 'fora_escopo';
    const packId = orders.find(o => o.pack_id)?.pack_id;
    return {
      externalId: `ml:${acc.name}:${shipmentId}`, orderNumber: String(packId ?? orders[0].id),
      shop: { externalId: `mercadolivre:${acc.name}`, name: acc.name, platform: 'mercado' },
      status, sourceStatus: `${ship.status}/${ship.substatus ?? ''}/${ship.logistic ?? ''}`,
      fulfillExternal: ship.logistic === 'fulfillment', deadlineAt: ship.deadline,
      lines, packages: [{ volumeNo: 1, trackingCode: ship.tracking, labelRef: shipmentId, lines: lines.map(l => ({ externalLineId: l.externalLineId, qty: l.qty })) }],
    };
  }

  async listOrders(acc: Account): Promise<SourceOrder[]> {
    const byShip = new Map<string, any[]>();
    for (let offset = 0; offset < this.maxOrdersPerAccount; offset += 50) {
      const r = await this.get(acc, '/orders/search', { seller: acc.external_id, 'shipping.status': 'ready_to_ship', sort: 'date_desc', offset, limit: 50 });
      for (const o of r.results ?? []) { const sid = o.shipping?.id; if (!sid) continue; const k = String(sid); byShip.set(k, [...(byShip.get(k) ?? []), o]); }
      if (offset + 50 >= (r.paging?.total ?? 0)) break;
    }
    // Consulta os envios em paralelo (8 por vez); envios do Full ficam em cache permanente
    const entries = [...byShip.entries()];
    const out: SourceOrder[] = new Array(entries.length);
    let next = 0;
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (next < entries.length) { const i = next++; const [sid, orders] = entries[i]; out[i] = this.toSource(acc, sid, orders, await this.shipment(acc, sid)); }
    }));
    return out;
  }

  /**
   * Pedidos antigos (aba Pedidos antigos): qualquer situação, por data da compra. Só leitura e sem consultar o envio de
   * cada pedido (seria uma chamada por pedido); a situação vem do pedido (pago/cancelado e tags entregue/não entregue).
   */
  private oldRow(acc: Account, key: string, orders: any[]): SourceOrder {
    const o0 = orders[0];
    const sid = o0.shipping?.id ? String(o0.shipping.id) : null;
    const lines: SourceOrderLine[] = [];
    for (const o of orders) for (const it of o.order_items ?? []) {
      const item = it.item ?? {};
      const variant = (item.variation_attributes ?? []).map((a: any) => `${a.name}: ${a.value_name}`).join(' · ') || null;
      lines.push({ externalLineId: `${o.id}-${item.id}-${item.variation_id ?? 0}`, commercialSku: String(item.seller_sku || item.seller_custom_field || `${item.id}${item.variation_id ? '-' + item.variation_id : ''}`),
        name: item.title ?? item.id, variant, imageUrl: null, qty: Number(it.quantity ?? 0) });
    }
    const tags: string[] = orders.flatMap(o => o.tags ?? []);
    const cancelled = orders.some(o => o.status === 'cancelled');
    const status = cancelled ? 'cancelado' : tags.includes('delivered') ? 'expedido' : 'pronto';
    const statusText = cancelled ? 'Cancelado' : tags.includes('delivered') ? 'Entregue' : o0.status === 'paid' ? 'Pago (não entregue)' : String(o0.status ?? '');
    return {
      externalId: sid ? `ml:${acc.name}:${sid}` : `ml:${acc.name}:pedido-${o0.id}`, orderNumber: String(o0.pack_id ?? o0.id),
      shop: { externalId: `mercadolivre:${acc.name}`, name: acc.name, platform: 'mercado' },
      status, sourceStatus: o0.status ?? null, statusText, fulfillExternal: false, deadlineAt: null,
      createdAt: o0.date_created ?? null, lines,
      packages: [{ volumeNo: 1, trackingCode: null, labelRef: sid, lines: lines.map(l => ({ externalLineId: l.externalLineId, qty: l.qty })) }],
    };
  }

  private groupOld(acc: Account, results: any[]): SourceOrder[] {
    const groups = new Map<string, any[]>();
    for (const o of results) { const k = o.shipping?.id ? `s${o.shipping.id}` : o.pack_id ? `p${o.pack_id}` : `o${o.id}`; groups.set(k, [...(groups.get(k) ?? []), o]); }
    return [...groups.entries()].map(([k, os]) => this.oldRow(acc, k, os));
  }

  async searchOrders(acc: Account, fromIso: string, toIso: string, cap: number): Promise<{ orders: SourceOrder[]; capped: boolean }> {
    const results: any[] = [];
    let capped = false;
    for (let offset = 0; ; offset += 50) {
      const r = await this.get(acc, '/orders/search', { seller: acc.external_id, 'order.date_created.from': mlDate(fromIso), 'order.date_created.to': mlDate(toIso), sort: 'date_desc', offset, limit: 50 });
      results.push(...(r.results ?? []));
      const total = r.paging?.total ?? 0;
      if (offset + 50 >= total) break;
      if (results.length >= cap) { capped = true; break; }
    }
    return { orders: this.groupOld(acc, results.slice(0, cap)), capped };
  }

  /** Pedido antigo pelo número (pedido ou pacote/pack). */
  async findByNumber(acc: Account, num: string): Promise<SourceOrder[]> {
    if (!/^\d{6,}$/.test(num)) return [];
    // 1) número do pedido direto; 2) busca q; 3) número do pacote (pack)
    const direct = await this.get(acc, `/orders/${num}`).catch(() => null);
    let results: any[] = direct?.id && String(direct.seller?.id ?? acc.external_id) === String(acc.external_id) ? [direct] : [];
    if (!results.length) results = (await this.get(acc, '/orders/search', { seller: acc.external_id, q: num, limit: 50 }).catch(() => null))?.results ?? [];
    if (!results.length) {
      const pack = await this.get(acc, `/packs/${num}`).catch(() => null);
      if (pack?.orders?.length) results = (await Promise.all(pack.orders.map((x: any) => this.get(acc, `/orders/${x.id}`).catch(() => null)))).filter(Boolean);
    }
    return this.groupOld(acc, results);
  }

  async getOrder(acc: Account, shipmentId: string): Promise<SourceOrder | null> {
    try {
      const ship = await this.shipment(acc, shipmentId, true);
      const s = await this.get(acc, `/shipments/${shipmentId}`);
      const first = await this.get(acc, `/orders/${s.order_id}`);
      let orders = [first];
      if (first.pack_id) {
        const pack = await this.get(acc, `/packs/${first.pack_id}`);
        orders = await Promise.all((pack.orders ?? []).map((x: any) => this.get(acc, `/orders/${x.id}`)));
      }
      return this.toSource(acc, shipmentId, orders, ship);
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) return null;
      if (e instanceof HttpError) throw new ProviderUnavailableError(`Mercado Livre: ${e.message}`);
      throw new ProviderUnavailableError(`Mercado Livre indisponível: ${(e as Error).message}`);
    }
  }

  /** ATENÇÃO: baixar a etiqueta muda o envio no ML de "pronto para imprimir" para "impresso". Só com trava liberada. */
  async getShippingLabel(acc: Account, shipmentId: string, format: 'pdf' | 'zpl') {
    // Trava dupla: envio Full (fulfillment) nunca tem etiqueta baixada pelo Checkout, mesmo que o pedido esteja gravado errado.
    if ((await this.shipment(acc, shipmentId, true)).logistic === 'fulfillment') {
      throw new Error('Envio do Mercado Envios Full: a etiqueta é do Mercado Livre e não é baixada pelo Checkout.');
    }
    const t = await this.broker.getToken('mercadolivre', acc.name);
    let r;
    try {
      r = await httpBinary(`${API}/shipment_labels?shipment_ids=${encodeURIComponent(shipmentId)}&response_type=${format === 'zpl' ? 'zpl2' : 'pdf'}`, { headers: { Authorization: `Bearer ${t.access_token}` } });
    } catch (error: any) {
      if (error instanceof HttpError && error.status === 400 && /status is dropped|not_printable_status/i.test(error.message)) {
        throw new Error('O Mercado Livre informa que este envio já saiu do estado imprimível (dropped). O Checkout tentou usar uma cópia oficial salva, mas não encontrou uma. Baixe a etiqueta no painel do Mercado Livre; etiqueta interna não serve para transporte.');
      }
      throw error;
    }
    if (format === 'zpl') return { format: 'zpl' as const, data: r.contentType.includes('zip') || r.data.subarray(0, 2).toString() === 'PK' ? unzipFirst(r.data) : r.data };
    return { format: 'pdf' as const, data: r.data };
  }
}
