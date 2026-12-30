// Shein — Open Platform (oficial). Leitura de pedidos e etiqueta oficial da logística da Shein (mercado brasileiro).
// No Brasil a etiqueta só sai depois que a NF-e chega à Shein e o CT-e é emitido (printOrderStatus = 1).
import type { SourceOrder, SourceOrderLine, SourcePackage, NormalizedStatus } from './types.ts';
import { ProviderUnavailableError } from './types.ts';
import type { TokenBroker, Account } from '../channels/broker.ts';
import { sheinCall } from '../channels/shein-api.ts';
import { httpBinary } from '../channels/http.ts';

/** orderStatus → [situação no Checkout, código guardado em source_status, texto]. */
const STATUS: Record<number, [NormalizedStatus, string, string]> = {
  1: ['pronto', 'PENDENTE', 'Pendente'],
  2: ['pronto', 'AGUARDANDO_ENVIO', 'Aguardando envio'],
  3: ['fora_escopo', 'ENVIO_PELA_SHEIN', 'Aguardando envio pela Shein'],
  4: ['expedido', 'ENVIADO', 'Enviado'],
  5: ['expedido', 'ENTREGUE', 'Entregue'],
  6: ['cancelado', 'REEMBOLSADO', 'Reembolsado'],
  7: ['pronto', 'AGUARDANDO_COLETA', 'Aguardando coleta (etiqueta impressa)'],
  8: ['expedido', 'DANIFICADO', 'Danificado ou perdido'],
  9: ['expedido', 'RECUSADO', 'Recusado pelo comprador'],
};
const OPEN = [1, 2, 7];

const UNPROCESS: Record<number, string> = {
  1: 'a Shein está processando o pedido', 2: 'o atendimento da Shein está verificando o pedido', 3: 'falta enviar a NF-e do pedido para a Shein',
  4: 'a Shein ainda não gerou o pacote', 5: 'a Shein está processando o pedido', 6: 'há item sem estoque na Shein', 7: 'a Shein está processando o pedido',
  8: 'a Shein está processando o pedido', 9: 'há item sem estoque na Shein', 10: 'o armazém da loja não está configurado na Shein', 11: 'o armazém da loja não está configurado na Shein',
  12: 'é preciso confirmar a divisão do pacote no painel da Shein', 13: 'o CT-e está sendo emitido (tente de novo em alguns minutos)',
};

const HOUR = 3600_000, WINDOW = 48 * HOUR;
/** A Shein usa horário de Pequim (UTC+8) nas consultas. */
const beijing = (ms: number) => new Date(ms + 8 * HOUR).toISOString().slice(0, 19).replace('T', ' ');
/** "2026-12-18T10:59:58.000+0800" (ou sem fuso = Pequim) → ISO. */
export function sheinTime(v: unknown): string | null {
  let s = String(v ?? '').trim(); if (!s) return null;
  s = s.replace(' ', 'T').replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(s)) s += '+08:00';
  const t = Date.parse(s); return Number.isNaN(t) ? null : new Date(t).toISOString();
}

export class SheinChannel {
  readonly channel = 'shein' as const;
  private broker: TokenBroker;
  /** Permite injetar respostas falsas nos testes. */
  send?: (url: string, init: RequestInit) => Promise<any>;
  fetchBinary: (url: string) => Promise<{ contentType: string; data: Buffer }> = url => httpBinary(url);
  constructor(broker: TokenBroker) { this.broker = broker; }

  async call(acc: Account, path: string, body: unknown = {}): Promise<any> {
    const app = this.broker.sheinApp(acc.name);
    if (!app?.openKeyId || !acc.access_token) throw new ProviderUnavailableError(`Loja Shein ${acc.name} sem autorização. Conecte de novo em Lojas conectadas.`);
    try { return await sheinCall(app, { openKeyId: app.openKeyId, secretKey: acc.access_token }, path, body, this.send); }
    catch (e) { throw e instanceof ProviderUnavailableError ? e : new ProviderUnavailableError((e as Error).message); }
  }

  async storeInfo(acc: Account) { return (await this.call(acc, '/open-api/openapi-business-backend/query-store-info')).storeInfo ?? {}; }

  toSource(acc: Account, o: any): SourceOrder {
    // Cada item de orderGoodsInfoList é UMA unidade (goodsId próprio): agrupa por SKU.
    const all: any[] = o.orderGoodsInfoList ?? [];
    // 6 = reembolsado; troca 2/4 = item que saiu do pedido
    const goods = all.filter(g => Number(g.newGoodsStatus) !== 6 && ![2, 4].includes(Number(g.goodsExchangeTag)));
    const lines = new Map<string, SourceOrderLine>(); const skuOf = new Map<string, string>();
    for (const g of goods) {
      const key = String(g.skuCode || g.sellerSku || g.goodsId);
      skuOf.set(String(g.goodsId), key);
      const cur = lines.get(key); if (cur) { cur.qty += 1; continue; }
      const attr = (l: string) => { const v = String((g.skuAttribute ?? []).find((a: any) => a.language === l)?.attrName ?? '').trim(); return v && v !== '-' ? v : null; };
      lines.set(key, { externalLineId: key, commercialSku: String(g.sellerSku || g.skuCode || g.goodsSn || g.goodsId).trim(), name: String(g.goodsTitle ?? ''),
        variant: attr('PT') ?? attr('US'), imageUrl: g.spuPicURL ? String(g.spuPicURL).replace(/^http:/, 'https:') : null, qty: 1 });
    }
    const packages: SourcePackage[] = []; const placed = new Set<string>();
    for (const p of o.packageWaybillList ?? []) {
      if (!p.packageNo) continue;
      const m = new Map<string, number>();
      for (const x of p.productInventoryList ?? []) {
        const gid = String(x.productId), key = skuOf.get(gid);
        if (!key || placed.has(gid)) continue;
        placed.add(gid); m.set(key, (m.get(key) ?? 0) + 1);
      }
      if (m.size) packages.push({ volumeNo: packages.length + 1, trackingCode: p.waybillNo || null, labelRef: String(p.packageNo), lines: [...m].map(([externalLineId, qty]) => ({ externalLineId, qty })) });
    }
    if (!packages.length) packages.push({ volumeNo: 1, trackingCode: null, labelRef: (o.packageWaybillList ?? []).find((p: any) => p.packageNo)?.packageNo ?? null, lines: [...lines.values()].map(l => ({ externalLineId: l.externalLineId, qty: l.qty })) });
    else for (const g of goods) if (!placed.has(String(g.goodsId))) {
      // item ainda sem pacote: entra no primeiro volume para não passar sem conferência
      const key = skuOf.get(String(g.goodsId))!, l = packages[0].lines.find(x => x.externalLineId === key);
      if (l) l.qty += 1; else packages[0].lines.push({ externalLineId: key, qty: 1 });
    }
    const st = STATUS[Number(o.orderStatus)];
    // Antes de imprimir vale o prazo de impressão; depois, o de coleta.
    const deadline = Number(o.orderStatus) === 7 ? o.requestHandoverTime || o.needDeliveryTime : o.requestPrintTime || o.requestHandoverTime || o.needDeliveryTime;
    return {
      externalId: `sh:${acc.name}:${o.orderNo}`, orderNumber: String(o.orderNo),
      // externalId = canal:conta: é por ele que a sincronização sabe qual conta falhou
      shop: { externalId: `shein:${acc.name}`, name: acc.name, platform: 'shein' },
      status: all.length && !goods.length ? 'cancelado' : st?.[0] ?? 'fora_escopo', sourceStatus: st?.[1] ?? String(o.orderStatus ?? ''),
      fulfillExternal: [1, 2].includes(Number(o.stockMode)) || Number(o.orderType) === 5, // estoque da Shein / armazém certificado
      deadlineAt: sheinTime(deadline),
      lines: [...lines.values()], packages,
    };
  }

  /** Números dos pedidos do período. A Shein aceita no máximo 48 h por consulta e 30 por página. */
  private async numbers(acc: Account, from: number, to: number, status: number | null, cap = Infinity) {
    const out = new Set<string>();
    for (let end = to; end > from && out.size < cap; end -= WINDOW) {
      const start = Math.max(from, end - WINDOW);
      for (let page = 1; page <= 333; page++) { // limite da Shein: 10.000 por consulta
        const d = await this.call(acc, '/open-api/order/order-list', { queryType: 1, startTime: beijing(start), endTime: beijing(end), page, pageSize: 30, ...(status ? { orderStatus: status } : {}) });
        const list: any[] = d.orderList ?? [];
        for (const o of list) out.add(String(o.orderNo));
        if (list.length < 30 || out.size >= cap) break;
      }
    }
    return [...out];
  }

  private async details(acc: Account, numbers: string[]) {
    const out: any[] = [];
    for (let i = 0; i < numbers.length; i += 30) {
      const d = await this.call(acc, '/open-api/order/order-detail', { orderNoList: numbers.slice(i, i + 30) });
      out.push(...(Array.isArray(d) ? d : []));
    }
    return out;
  }

  /** Pedidos a expedir dos últimos 30 dias. Lista sempre completa: qualquer falha derruba a conta inteira (o Checkout mantém o que já tinha). */
  async listOrders(acc: Account): Promise<SourceOrder[]> {
    const now = Date.now();
    const sets = await Promise.all(OPEN.map(s => this.numbers(acc, now - 30 * 24 * HOUR, now, s)));
    return (await this.details(acc, [...new Set(sets.flat())])).map(o => this.toSource(acc, o));
  }

  private oldRow(acc: Account, o: any): SourceOrder {
    return { ...this.toSource(acc, o), statusText: STATUS[Number(o.orderStatus)]?.[2] ?? null, createdAt: sheinTime(o.orderTime) };
  }
  /** Pedidos antigos: qualquer situação, por data da compra. Só leitura. */
  async searchOrders(acc: Account, fromSec: number, toSec: number, cap: number) {
    const nums = await this.numbers(acc, fromSec * 1000, toSec * 1000, null, cap);
    return { orders: (await this.details(acc, nums.slice(0, cap))).map(o => this.oldRow(acc, o)), capped: nums.length >= cap };
  }
  async findByNumber(acc: Account, n: string): Promise<SourceOrder[]> {
    if (!/^[A-Z0-9]{10,30}$/i.test(n) || /^\d+$/.test(n)) return [];
    const list = await this.details(acc, [n.toUpperCase()]).catch(() => []);
    return list.map(o => this.oldRow(acc, o));
  }
  async getOrder(acc: Account, id: string): Promise<SourceOrder | null> {
    const o = (await this.details(acc, [id]))[0];
    return o ? this.toSource(acc, o) : null;
  }

  /**
   * Etiqueta oficial (PDF). Imprimir passa o pedido para "Aguardando coleta" na Shein; com noArrange só baixa a de quem já está lá.
   * O pacote é lido na hora: o número guardado pode ser anterior à criação do pacote.
   */
  async getShippingLabel(acc: Account, orderNo: string, packageNo: string | null, opts: { noArrange?: boolean } = {}) {
    const o = (await this.details(acc, [orderNo]))[0];
    if (!o) throw new Error('Pedido não encontrado na Shein.');
    const st = Number(o.orderStatus);
    if (st === 6) throw new Error('Pedido Shein reembolsado: não dá para gerar etiqueta.');
    if (!OPEN.includes(st)) throw new Error(`Pedido Shein em "${STATUS[st]?.[2] ?? st}": a etiqueta só sai antes da coleta.`);
    if (opts.noArrange && st !== 7) throw new Error('Pedido Shein ainda sem etiqueta impressa: não tem etiqueta para baixar de novo.');
    if (Number(o.orderType) === 5 || [1, 2].includes(Number(o.stockMode))) throw new Error('Pedido enviado pelo armazém da Shein: a etiqueta é dela.');
    const log = (o.optionalLogisticsList ?? []).map(Number);
    if (!log.includes(1) || (log.includes(2) && Number(o.orderLogisticsType) !== 1)) throw new Error('Pedido com envio pelo vendedor: a Shein não emite etiqueta para ele.');
    if (Number(o.orderPlaceType) !== 1) throw new Error('Este pedido usa a contratação de frete online da Shein, que o Checkout não faz. Imprima pelo painel da Shein.');
    if (Number(o.printOrderStatus) !== 1) {
      const why = [...new Set((o.unProcessReason ?? []).map((r: any) => UNPROCESS[Number(r)] ?? `motivo ${r}`))].join('; ');
      throw new Error(`A Shein ainda não liberou a etiqueta: ${why || 'pedido em processamento'}.`);
    }
    const pkgs: any[] = (o.packageWaybillList ?? []).filter((p: any) => p.packageNo);
    const pkg = pkgs.find(p => String(p.packageNo) === packageNo) ?? (pkgs.length === 1 ? pkgs[0] : null);
    if (!pkg) throw new Error(pkgs.length ? 'Os pacotes deste pedido mudaram na Shein. Sincronize e imprima de novo.' : 'A Shein ainda não criou o pacote deste pedido. Tente de novo em alguns minutos.');
    const r = await this.call(acc, '/open-api/order/print-express-info', { orderNo, packageNo: [String(pkg.packageNo)] });
    const url = (Array.isArray(r) ? r : []).find((x: any) => !x.packageNo || String(x.packageNo) === String(pkg.packageNo))?.filePdfUrl;
    if (!url || !/^https:\/\//.test(url)) throw new Error('A Shein não devolveu o arquivo da etiqueta. Tente de novo em alguns minutos.');
    const f = await this.fetchBinary(url);
    if (f.data.subarray(0, 4).toString() !== '%PDF') throw new Error('A Shein não devolveu o PDF da etiqueta.');
    return { format: 'pdf' as const, data: f.data, trackingCode: pkg.waybillNo || null, arranged: st !== 7 };
  }
}
