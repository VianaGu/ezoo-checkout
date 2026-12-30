// Shopee — Open Platform v2 (API oficial). Leitura de pedidos; etiqueta só para pedidos já "organizados" (PROCESSED).
import { createHmac } from 'node:crypto';
import type { SourceOrder, SourceOrderLine, SourcePackage, NormalizedStatus } from './types.ts';
import { ProviderUnavailableError } from './types.ts';
import type { TokenBroker, Account } from '../channels/broker.ts';
import { httpJson, httpBinary } from '../channels/http.ts';
import { unzipFirst } from '../channels/unzip.ts';

const STATUS: Record<string, NormalizedStatus> = {
  READY_TO_SHIP: 'pronto', PROCESSED: 'pronto', RETRY_SHIP: 'pronto',
  SHIPPED: 'expedido', TO_CONFIRM_RECEIVE: 'expedido', COMPLETED: 'expedido',
  IN_CANCEL: 'cancelado', CANCELLED: 'cancelado', TO_RETURN: 'fora_escopo', UNPAID: 'fora_escopo', INVOICE_PENDING: 'fora_escopo', PENDING_INVOICE: 'fora_escopo',
};

const SHOPEE_TEXT: Record<string, string> = {
  UNPAID: 'Não pago', READY_TO_SHIP: 'A enviar', PROCESSED: 'Organizado (etiqueta)', RETRY_SHIP: 'Reenviar', SHIPPED: 'Enviado',
  TO_CONFIRM_RECEIVE: 'Entregue (aguardando confirmação)', COMPLETED: 'Concluído', IN_CANCEL: 'Cancelando', CANCELLED: 'Cancelado',
  TO_RETURN: 'Devolução', INVOICE_PENDING: 'Aguardando NF-e', PENDING_INVOICE: 'Aguardando NF-e',
};

export class ShopeeChannel {
  readonly channel = 'shopee' as const;
  private broker: TokenBroker;
  constructor(broker: TokenBroker) { this.broker = broker; }

  async call(acc: Account, method: 'GET' | 'POST', path: string, params: Record<string, unknown> = {}, body?: unknown, retry = true): Promise<any> {
    const app = this.broker.app('shopee'); if (!app) throw new ProviderUnavailableError('App da Shopee não configurado.');
    const t = await this.broker.getToken('shopee', acc.name);
    const full = `/api/v2/${path}`;
    const ts = Math.floor(Date.now() / 1000);
    const sign = createHmac('sha256', String(app.partner_key)).update(`${app.partner_id}${full}${ts}${t.access_token}${acc.external_id}`).digest('hex');
    const q = new URLSearchParams({ partner_id: String(app.partner_id), timestamp: String(ts), access_token: t.access_token!, shop_id: String(acc.external_id), sign });
    for (const [k, v] of Object.entries(params)) if (v != null) q.set(k, Array.isArray(v) ? v.join(',') : String(v));
    const r = await httpJson(`${app.host}${full}?${q}`, { method, headers: body instanceof FormData ? {} : { 'Content-Type': 'application/json' }, body: body instanceof FormData ? body : method === 'POST' ? JSON.stringify(body ?? {}) : undefined, ...(path === 'order/upload_invoice_doc' || path === 'sellerchat/send_message' ? { retries: 0, redirect: 'error' } : {}) });
    if (r.error) {
      if (retry && /invalid_access_token|invalid_acceess_token|error_auth/i.test(r.error)) { await this.broker.getToken('shopee', acc.name, true); return this.call(acc, method, path, params, body, false); }
      const detail = (r.response?.result_list ?? []).map((x: any) => [x.fail_error, x.fail_message].filter(Boolean).join(': ')).filter(Boolean).join(' | ');
      throw new ProviderUnavailableError(`Shopee ${path}: ${detail || `${r.error} ${r.message ?? ''}`}`);
    }
    return r.response ?? r;
  }

  private toSource(acc: Account, o: any): SourceOrder {
    const lineId = (i: any) => `${i.item_id}-${i.model_id ?? 0}`;
    const lines: SourceOrderLine[] = (o.item_list ?? []).map((i: any) => ({
      externalLineId: lineId(i), commercialSku: String(i.model_sku || i.item_sku || lineId(i)), name: i.item_name, variant: i.model_name || null,
      imageUrl: i.image_info?.image_url ?? null, qty: Number(i.model_quantity_purchased ?? 0),
    }));
    let packages: SourcePackage[] = (o.package_list ?? []).map((p: any, idx: number) => ({
      volumeNo: idx + 1, trackingCode: null, labelRef: p.package_number,
      lines: (p.item_list ?? []).map((i: any) => ({ externalLineId: lineId(i), qty: Number(i.model_quantity ?? 0) })),
    }));
    if (!packages.length) packages = [{ volumeNo: 1, trackingCode: null, labelRef: null, lines: lines.map(l => ({ externalLineId: l.externalLineId, qty: l.qty })) }];
    return {
      externalId: `sp:${acc.name}:${o.order_sn}`, orderNumber: o.order_sn,
      shop: { externalId: `shopee:${acc.name}`, name: acc.name, platform: 'shopee' },
      status: STATUS[o.order_status] ?? 'fora_escopo', sourceStatus: o.order_status,
      fulfillExternal: o.fulfillment_flag === 'fulfilled_by_shopee', deadlineAt: o.ship_by_date ? new Date(o.ship_by_date * 1000).toISOString() : null,
      lines, packages,
    };
  }

  private async details(acc: Account, sns: string[]): Promise<any[]> {
    const out: any[] = [];
    for (let i = 0; i < sns.length; i += 50) {
      const r = await this.call(acc, 'GET', 'order/get_order_detail', { order_sn_list: sns.slice(i, i + 50), response_optional_fields: 'item_list,package_list,fulfillment_flag,ship_by_date' });
      out.push(...(r.order_list ?? []));
    }
    return out; // recipient_address/buyer_* não são lidos para o banco
  }

  async listOrders(acc: Account): Promise<SourceOrder[]> {
    const now = Math.floor(Date.now() / 1000);
    const sns = new Set<string>();
    const pending = new Set<string>();
    for (const status of ['INVOICE_PENDING', 'READY_TO_SHIP', 'PROCESSED']) {
      for (const [from, to] of [[now - 15 * 86400, now], [now - 30 * 86400, now - 15 * 86400]]) { // API aceita no máx. 15 dias por consulta
        let cursor = '';
        for (let page = 0; page < 20; page++) {
          const r = await this.call(acc, 'GET', 'order/get_order_list', { time_range_field: 'create_time', time_from: from, time_to: to, page_size: 100, cursor, order_status: status });
          for (const x of r.order_list ?? []) {
            sns.add(x.order_sn);
            if (status === 'INVOICE_PENDING') pending.add(x.order_sn);
            else pending.delete(x.order_sn);
          }
          if (!r.more) break; cursor = r.next_cursor;
        }
      }
    }
    return (await this.details(acc, [...sns])).map(o => {
      const fiscalPending = pending.has(o.order_sn) && (!o.order_status || o.order_status === 'READY_TO_SHIP');
      return this.toSource(acc, fiscalPending ? { ...o, order_status: 'INVOICE_PENDING' } : o);
    });
  }

  /** Pedidos antigos (aba Pedidos antigos): qualquer situação, por data da compra, em janelas de 15 dias (limite da API). Só leitura. */
  async searchOrders(acc: Account, fromSec: number, toSec: number, cap: number): Promise<{ orders: SourceOrder[]; capped: boolean }> {
    const sns: string[] = [];
    let capped = false;
    outer: for (let to = toSec; to > fromSec; to -= 15 * 86400) {
      const from = Math.max(fromSec, to - 15 * 86400);
      let cursor = '';
      for (let page = 0; page < 50; page++) {
        const r = await this.call(acc, 'GET', 'order/get_order_list', { time_range_field: 'create_time', time_from: from, time_to: to, page_size: 100, cursor });
        for (const x of r.order_list ?? []) { if (!sns.includes(x.order_sn)) sns.push(x.order_sn); if (sns.length >= cap) { capped = true; break outer; } }
        if (!r.more) break; cursor = r.next_cursor;
      }
    }
    return { orders: (await this.details(acc, sns)).map(o => this.oldRow(acc, o)), capped };
  }

  async findByNumber(acc: Account, sn: string): Promise<SourceOrder[]> {
    if (!/^[0-9A-Z]{10,20}$/i.test(sn)) return [];
    const d = await this.details(acc, [sn.toUpperCase()]).catch(() => []);
    return d.map(o => this.oldRow(acc, o));
  }

  private oldRow(acc: Account, o: any): SourceOrder {
    return { ...this.toSource(acc, o), statusText: SHOPEE_TEXT[o.order_status] ?? o.order_status ?? null, createdAt: o.create_time ? new Date(o.create_time * 1000).toISOString() : null };
  }

  async getOrder(acc: Account, orderSn: string): Promise<SourceOrder | null> {
    try { const d = await this.details(acc, [orderSn]); return d[0] ? this.toSource(acc, d[0]) : null; }
    catch (e) { throw e instanceof ProviderUnavailableError ? e : new ProviderUnavailableError(`Shopee indisponível: ${(e as Error).message}`); }
  }

  /**
   * "Organizar envio" como COLETA (ship_order). Compromete o envio na Shopee: chamado ao imprimir ou pelo automático (domain/organizar.ts),
   * em conta com etiqueta oficial ligada (autorizado pelo usuário). Escolhe o endereço de coleta da loja e o horário recomendado.
   */
  async arrangePickup(acc: Account, orderSn: string, packageNumber: string | null) {
    const q: Record<string, unknown> = { order_sn: orderSn, ...(packageNumber ? { package_number: packageNumber } : {}) };
    const par = await this.call(acc, 'GET', 'logistics/get_shipping_parameter', q);
    const need = par.info_needed ?? {};
    if (!need.pickup) throw new Error(`A Shopee não oferece coleta para este pedido (opções: ${Object.keys(need).join(', ') || 'nenhuma'}).`);
    const pickup: Record<string, unknown> = {};
    const fields: string[] = need.pickup;
    if (fields.includes('address_id') || fields.includes('pickup_time_id')) {
      const addrs: any[] = par.pickup?.address_list ?? [];
      const addr = addrs.find(a => a.address_flag?.includes('pickup_address')) ?? addrs.find(a => a.address_flag?.includes('default_address')) ?? addrs[0];
      if (!addr) throw new Error('Nenhum endereço de coleta cadastrado na Shopee.');
      if (fields.includes('address_id')) pickup.address_id = addr.address_id;
      if (fields.includes('pickup_time_id')) {
        const slots: any[] = addr.time_slot_list ?? [];
        const slot = slots.find(x => x.flags?.includes('recommended')) ?? slots[0];
        if (!slot) throw new Error('A Shopee não tem horário de coleta disponível agora.');
        pickup.pickup_time_id = slot.pickup_time_id;
      }
    }
    try {
      await this.call(acc, 'POST', 'logistics/ship_order', {}, { ...q, pickup });
    } catch (e) {
      // Pedido não dividido em pacotes: a Shopee recusa o package_number no ship_order (erro de 21/12/2026). Repete só com o order_sn.
      if (!packageNumber || !/not_need_pa\w*_number/i.test(String((e as Error).message))) throw e;
      await this.call(acc, 'POST', 'logistics/ship_order', {}, { order_sn: orderSn, pickup });
      return 'sem_pacote' as const;
    }
    return 'ok' as const;
  }

  sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
  /** Marca a coleta sem baixar etiqueta. Já organizado = nada a fazer. */
  async arrangeShipment(acc: Account, orderSn: string, packageNumber: string | null) {
    const situacao = async () => (await this.details(acc, [orderSn]))[0]?.order_status as string | undefined;
    let st = await situacao();
    if (['PROCESSED', 'SHIPPED', 'TO_CONFIRM_RECEIVE', 'COMPLETED'].includes(st ?? '')) return { arranged: false };
    if (st !== 'READY_TO_SHIP') throw new Error(`A Shopee não deixa organizar agora (situação do pedido: ${st ?? 'não encontrado'}).`);
    await this.arrangePickup(acc, orderSn, packageNumber);
    for (let i = 0; i < 6 && st !== 'PROCESSED'; i++) { await this.sleep(1500); st = await situacao().catch(() => st); }
    return { arranged: true };
  }

  private lastTrackingError: string | null = null;
  private async trackingNumber(acc: Account, orderSn: string, packageNumber: string | null) {
    try { const tr = await this.call(acc, 'GET', 'logistics/get_tracking_number', { order_sn: orderSn, ...(packageNumber ? { package_number: packageNumber } : {}) }); return tr.tracking_number || null; }
    catch (e) { this.lastTrackingError = String((e as Error).message).slice(0, 200); return null; }
  }

  /** Etiqueta oficial. Pedido ainda não organizado (READY_TO_SHIP) é organizado como coleta antes. */
  async getShippingLabel(acc: Account, orderSn: string, packageNumber: string | null, opts: { noArrange?: boolean } = {}) {
    let d = (await this.details(acc, [orderSn]))[0];
    if (!d) throw new Error('Pedido não encontrado na Shopee.');
    let arranged = false;
    if (d.order_status === 'READY_TO_SHIP' || d.order_status === 'RETRY_SHIP') {
      if (opts.noArrange) throw new Error('Pedido Shopee ainda não organizado: não tem etiqueta para baixar de novo.');
      // pedido não dividido: as chamadas seguintes (rastreio, etiqueta) também vão sem o package_number
      if (await this.arrangePickup(acc, orderSn, packageNumber) === 'sem_pacote') packageNumber = null;
      arranged = true;
      for (let i = 0; i < 10; i++) { await new Promise(r => setTimeout(r, 1500)); d = (await this.details(acc, [orderSn]))[0]; if (d?.order_status === 'PROCESSED') break; }
    }
    if (d.order_status !== 'PROCESSED') throw new Error(`Pedido Shopee em ${d.order_status}: não dá para gerar etiqueta.`);
    // Já estava PROCESSED (organizado antes, aqui ou no UpSeller): só pega a etiqueta pronta, sem esperar rastreio nem gerar de novo.
    if (!arranged) {
      const ready = await this.readyLabel(acc, orderSn, packageNumber);
      if (ready) {
        const trackingCode = await this.trackingNumber(acc, orderSn, ready.packageNumber); // uma tentativa só, para guardar o rastreio
        return { format: 'pdf' as const, data: await this.downloadLabel(acc, ready.ref, ready.type), trackingCode, arranged };
      }
    }
    // a etiqueta só sai depois que a Shopee gera o rastreio
    let trackingCode: string | null = null;
    this.lastTrackingError = null;
    for (let i = 0; i < 12 && !trackingCode; i++) {
      trackingCode = await this.trackingNumber(acc, orderSn, packageNumber);
      // pedido não dividido já organizado: a Shopee pode recusar o package_number também aqui — tenta só com o order_sn
      if (!trackingCode && packageNumber) { const alt = await this.trackingNumber(acc, orderSn, null); if (alt) { trackingCode = alt; packageNumber = null; } }
      if (!trackingCode) await new Promise(r => setTimeout(r, 2000));
    }
    if (!trackingCode) throw new Error(`A Shopee ainda não gerou o rastreio${arranged ? ' (coleta já organizada)' : ''}. Tente imprimir de novo em alguns minutos.${this.lastTrackingError ? ` (Shopee: ${this.lastTrackingError})` : ''}`);
    let ref: any = { order_sn: orderSn, ...(packageNumber ? { package_number: packageNumber } : {}) };
    const docParam = () => this.call(acc, 'POST', 'logistics/get_shipping_document_parameter', {}, { order_list: [ref] });
    let par: any;
    try { par = await docParam(); } catch (e) {
      if (!packageNumber || !/not_need_pa\w*_number/i.test(String((e as Error).message))) throw e;
      packageNumber = null; ref = { order_sn: orderSn }; par = await docParam();
    }
    let pr = par.result_list?.[0] ?? {};
    if (pr.fail_error && packageNumber && /not_need_pa\w*_number/i.test(`${pr.fail_error} ${pr.fail_message ?? ''}`)) {
      packageNumber = null; ref = { order_sn: orderSn }; pr = (await docParam()).result_list?.[0] ?? {};
    }
    if (pr.fail_error) throw new Error(`Shopee: ${pr.fail_error} ${pr.fail_message ?? ''}`);
    // PDF "normal": a etiqueta 10x15 vem em tamanho real no canto de uma folha A4 e o sistema recorta.
    // (A "térmica" da Shopee Brasil vem em ZPL dentro de um ZIP — só serve com agente de impressão direta na Zebra.)
    const sel: string[] = pr.selectable_shipping_document_type ?? [];
    const type = sel.includes('NORMAL_AIR_WAYBILL') ? 'NORMAL_AIR_WAYBILL' : (pr.suggest_shipping_document_type ?? 'NORMAL_AIR_WAYBILL');
    const docRef = { ...ref, tracking_number: trackingCode, shipping_document_type: type }; // a Shopee exige o rastreio aqui
    const created = await this.call(acc, 'POST', 'logistics/create_shipping_document', {}, { order_list: [docRef] });
    const cr = created.result_list?.[0];
    if (cr?.fail_error) throw new Error(`Shopee não gerou a etiqueta: ${cr.fail_error} ${cr.fail_message ?? ''}`);
    let ready = false;
    for (let i = 0; i < 15 && !ready; i++) {
      const st = await this.call(acc, 'POST', 'logistics/get_shipping_document_result', {}, { order_list: [{ ...ref, shipping_document_type: type }] });
      const r0 = st.result_list?.[0] ?? {};
      if (r0.status === 'READY') ready = true;
      else if (r0.status === 'FAILED' || r0.fail_error) throw new Error(`Shopee não conseguiu gerar a etiqueta: ${r0.fail_error ?? ''} ${r0.fail_message ?? ''}`);
      else await new Promise(r => setTimeout(r, 1500));
    }
    if (!ready) throw new Error('A Shopee está demorando para gerar a etiqueta. Tente imprimir de novo em 1 minuto.');
    return { format: 'pdf' as const, data: await this.downloadLabel(acc, ref, type), trackingCode, arranged };
  }

  /** Etiqueta que a Shopee já gerou (status READY): devolve a referência para baixar, ou null se ainda não existe. */
  private async readyLabel(acc: Account, orderSn: string, packageNumber: string | null) {
    const refs = packageNumber ? [{ order_sn: orderSn, package_number: packageNumber }, { order_sn: orderSn }] : [{ order_sn: orderSn }];
    const type = 'NORMAL_AIR_WAYBILL'; // só o PDF; a "térmica" vem em ZPL (ver abaixo)
    for (const ref of refs) {
      try {
        const st = await this.call(acc, 'POST', 'logistics/get_shipping_document_result', {}, { order_list: [{ ...ref, shipping_document_type: type }] });
        if (st.result_list?.[0]?.status === 'READY') return { ref, type, packageNumber: (ref as any).package_number ?? null };
      } catch { /* sem etiqueta pronta com essa referência: tenta a próxima */ }
    }
    return null;
  }

  private async downloadLabel(acc: Account, ref: any, type: string) {
    const app = this.broker.app('shopee'); const t = await this.broker.getToken('shopee', acc.name);
    const path = '/api/v2/logistics/download_shipping_document'; const ts = Math.floor(Date.now() / 1000);
    const sign = createHmac('sha256', String(app.partner_key)).update(`${app.partner_id}${path}${ts}${t.access_token}${acc.external_id}`).digest('hex');
    const r = await httpBinary(`${app.host}${path}?partner_id=${app.partner_id}&timestamp=${ts}&access_token=${t.access_token}&shop_id=${acc.external_id}&sign=${sign}`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ shipping_document_type: type, order_list: [ref] }) });
    if (r.contentType.includes('json')) throw new Error(`Shopee não devolveu o PDF da etiqueta: ${r.data.toString('utf8').slice(0, 200)}`);
    let data = r.data;
    if (data.subarray(0, 2).toString() === 'PK') data = unzipFirst(data);
    if (data.subarray(0, 4).toString() !== '%PDF') throw new Error('A Shopee devolveu a etiqueta em formato de impressora (ZPL), não em PDF.');
    return data;
  }
}
