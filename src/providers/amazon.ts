// Amazon — SP-API (oficial). Leitura de pedidos MFN (envio pelo vendedor). AFN (FBA) = fulfillment externo.
// O refresh token da Amazon não muda a cada renovação e fica no cofre do Windows; o access token é pedido
// ao cliente já existente (C:\amazon-mcp\amz_client.py), sem copiar o segredo para este sistema.
import { execFile } from 'node:child_process';
import type { SourceOrder, NormalizedStatus } from './types.ts';
import { ProviderUnavailableError } from './types.ts';
import type { TokenBroker, Account } from '../channels/broker.ts';
import { httpJson, HttpError } from '../channels/http.ts';

const STATUS: Record<string, NormalizedStatus> = { Unshipped: 'pronto', PartiallyShipped: 'pronto', Shipped: 'expedido', Canceled: 'cancelado', Pending: 'fora_escopo', Unfulfillable: 'fora_escopo' };

const ITENS_ANTIGOS = 30;

export class AmazonChannel {
  readonly channel = 'amazon' as const;
  private broker: TokenBroker;
  private tokens = new Map<string, { token: string; exp: number }>();
  private itemsCache = new Map<string, any[]>();
  python = process.env.AMAZON_PYTHON || 'C:\\Users\\USUARIO\\AppData\\Local\\Python\\bin\\python.exe';
  connectorDir = process.env.AMAZON_MCP_DIR || 'C:\\amazon-mcp';
  constructor(broker: TokenBroker) { this.broker = broker; }

  private token(acc: Account): Promise<string> {
    const c = this.tokens.get(acc.name);
    if (c && c.exp > Date.now() + 60_000) return Promise.resolve(c.token);
    const code = 'import sys,json\nsys.path.insert(0, sys.argv[1])\nfrom amz_client import Amazon\nc = Amazon().conta(sys.argv[2])\nprint(json.dumps({"t": c["access_token"], "e": c.get("expira_em", 0)}))';
    return new Promise((resolve, reject) => {
      execFile(this.python, ['-c', code, this.connectorDir, acc.name], { timeout: 30_000, windowsHide: true }, (err, stdout) => {
        if (err) return reject(new ProviderUnavailableError(`Amazon: não consegui obter o token pelo conector (${err.message.split('\n')[0]}).`));
        try { const j = JSON.parse(stdout.trim().split('\n').pop()!); this.tokens.set(acc.name, { token: j.t, exp: Number(j.e) * 1000 || Date.now() + 50 * 60_000 }); resolve(j.t); }
        catch { reject(new ProviderUnavailableError('Amazon: resposta inesperada do conector.')); }
      });
    });
  }

  private async get(acc: Account, path: string, params: Record<string, string> = {}) {
    const app = this.broker.app('amazon') ?? {};
    const endpoint = app.endpoint || 'https://sellingpartnerapi-na.amazon.com';
    const qs = new URLSearchParams(params).toString();
    try {
      return await httpJson(`${endpoint}${path}${qs ? '?' + qs : ''}`, { headers: { 'x-amz-access-token': await this.token(acc), 'user-agent': 'Checkout/0.2 (Language=Node)' }, retries: 4 });
    } catch (e) {
      if (e instanceof HttpError) throw new ProviderUnavailableError(`Amazon: ${e.message}`);
      throw e;
    }
  }

  private async items(acc: Account, orderId: string, fresh = false) {
    if (!fresh && this.itemsCache.has(orderId)) return this.itemsCache.get(orderId)!;
    const r = await this.get(acc, `/orders/v0/orders/${orderId}/orderItems`);
    const list = r.payload?.OrderItems ?? [];
    this.itemsCache.set(orderId, list);
    return list;
  }

  private toSource(acc: Account, o: any, items: any[]): SourceOrder {
    const lines = items.map((i: any) => ({ externalLineId: String(i.OrderItemId), commercialSku: String(i.SellerSKU ?? i.ASIN), name: i.Title ?? i.ASIN, variant: null, imageUrl: null,
      qty: Math.max(0, Number(i.QuantityOrdered ?? 0) - Number(i.QuantityShipped ?? 0)) }));
    return {
      externalId: `az:${acc.name}:${o.AmazonOrderId}`, orderNumber: o.AmazonOrderId,
      shop: { externalId: `amazon:${acc.name}`, name: acc.name, platform: 'amazon' },
      status: STATUS[o.OrderStatus] ?? 'fora_escopo', sourceStatus: o.OrderStatus, fulfillExternal: o.FulfillmentChannel === 'AFN',
      deadlineAt: o.LatestShipDate ?? null, lines,
      packages: [{ volumeNo: 1, trackingCode: null, labelRef: o.AmazonOrderId, lines: lines.map(l => ({ externalLineId: l.externalLineId, qty: l.qty })) }],
    };
  }

  async listOrders(acc: Account): Promise<SourceOrder[]> {
    const app = this.broker.app('amazon') ?? {};
    const params: Record<string, string> = { MarketplaceIds: app.marketplace_id || 'A2Q3Y263D00KWC', OrderStatuses: 'Unshipped,PartiallyShipped', FulfillmentChannels: 'MFN',
      CreatedAfter: new Date(Date.now() - 30 * 86400_000).toISOString(), MaxResultsPerPage: '100' };
    const out: SourceOrder[] = [];
    let next: string | undefined;
    for (let page = 0; page < 5; page++) {
      const r = await this.get(acc, '/orders/v0/orders', next ? { MarketplaceIds: params.MarketplaceIds, NextToken: next } : params);
      for (const o of r.payload?.Orders ?? []) out.push(this.toSource(acc, o, await this.items(acc, o.AmazonOrderId)));
      next = r.payload?.NextToken; if (!next) break;
    }
    return out;
  }

  /** Pedidos antigos (aba Pedidos antigos): qualquer situação, por data da compra. A Amazon limita muito a consulta de
   *  itens, então só os primeiros ITENS_ANTIGOS pedidos vêm com itens. Só leitura. */
  async searchOrders(acc: Account, fromIso: string, toIso: string, cap: number): Promise<{ orders: SourceOrder[]; capped: boolean }> {
    const app = this.broker.app('amazon') ?? {};
    const mk = app.marketplace_id || 'A2Q3Y263D00KWC';
    // a Amazon recusa CreatedBefore a menos de 2 minutos de agora
    const before = new Date(Math.min(Date.parse(toIso), Date.now() - 3 * 60_000)).toISOString();
    const params: Record<string, string> = { MarketplaceIds: mk, CreatedAfter: fromIso, CreatedBefore: before, MaxResultsPerPage: '100' };
    const raw: any[] = [];
    let next: string | undefined, capped = false;
    for (let page = 0; page < 20; page++) {
      const r = await this.get(acc, '/orders/v0/orders', next ? { MarketplaceIds: mk, NextToken: next } : params);
      raw.push(...(r.payload?.Orders ?? []));
      next = r.payload?.NextToken;
      if (raw.length >= cap) { capped = !!next || raw.length > cap; break; }
      if (!next) break;
    }
    const out: SourceOrder[] = [];
    for (const [i, o] of raw.slice(0, cap).entries()) out.push(this.oldRow(acc, o, i < ITENS_ANTIGOS ? await this.items(acc, o.AmazonOrderId).catch(() => []) : []));
    return { orders: out, capped };
  }

  async findByNumber(acc: Account, id: string): Promise<SourceOrder[]> {
    if (!/^\d{3}-\d{7}-\d{7}$/.test(id)) return [];
    const r = await this.get(acc, `/orders/v0/orders/${id}`).catch(() => null);
    return r?.payload ? [this.oldRow(acc, r.payload, await this.items(acc, id).catch(() => []))] : [];
  }

  private oldRow(acc: Account, o: any, items: any[]): SourceOrder {
    const src = this.toSource(acc, o, items);
    // na consulta antiga vale a quantidade comprada (a lista normal mostra só o que falta enviar)
    const lines = src.lines.map((l, i) => ({ ...l, qty: Number(items[i]?.QuantityOrdered ?? l.qty) }));
    return { ...src, lines, packages: src.packages.map(p => ({ ...p, lines: lines.map(l => ({ externalLineId: l.externalLineId, qty: l.qty })) })),
      statusText: o.OrderStatus ?? null, createdAt: o.PurchaseDate ?? null };
  }

  async getOrder(acc: Account, orderId: string): Promise<SourceOrder | null> {
    const r = await this.get(acc, `/orders/v0/orders/${orderId}`);
    if (!r.payload) return null;
    return this.toSource(acc, r.payload, await this.items(acc, orderId, true));
  }
}
