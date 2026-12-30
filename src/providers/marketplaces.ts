// Agrega as contas conectadas (ML, Shopee, Amazon, TikTok Shop, Shein) num único OrderProvider.
import type { OrderProvider, SourceOrder } from './types.ts';
import { ProviderUnavailableError } from './types.ts';
import type { TokenBroker, Account, Channel } from '../channels/broker.ts';
import { isOwner } from '../channels/owner.ts';
import { MercadoLivreChannel } from './mercadolivre.ts';
import { ShopeeChannel } from './shopee.ts';
import { AmazonChannel } from './amazon.ts';
import { TikTokChannel } from './tiktok.ts';
import { SheinChannel } from './shein.ts';

const PREFIX: Record<string, Channel> = { ml: 'mercadolivre', sp: 'shopee', az: 'amazon', tt: 'tiktok', sh: 'shein' };
// Intervalo mínimo entre sincronizações por canal (Amazon limita muito as chamadas)
const MIN_INTERVAL_MS: Record<Channel, number> = { mercadolivre: 2 * 60_000, shopee: 2 * 60_000, amazon: 10 * 60_000, tiktok: 2 * 60_000, shein: 5 * 60_000 };

export class MarketplacesProvider implements OrderProvider {
  readonly name = 'marketplaces';
  readonly readEnabled = true;
  broker: TokenBroker;
  ml: MercadoLivreChannel; sp: ShopeeChannel; az: AmazonChannel; tt: TikTokChannel; sh: SheinChannel;
  lastErrors: string[] = [];
  private lastRun = new Map<string, number>();
  private cache = new Map<string, SourceOrder[]>();

  constructor(broker: TokenBroker) {
    this.broker = broker;
    this.ml = new MercadoLivreChannel(broker); this.sp = new ShopeeChannel(broker); this.az = new AmazonChannel(broker); this.tt = new TikTokChannel(broker); this.sh = new SheinChannel(broker);
  }

  private impl(ch: Channel) { return ch === 'mercadolivre' ? this.ml : ch === 'shopee' ? this.sp : ch === 'amazon' ? this.az : ch === 'tiktok' ? this.tt : ch === 'shein' ? this.sh : null; }
  private parse(externalId: string) {
    const [p, account, ...rest] = externalId.split(':');
    const ch = PREFIX[p]; const acc = ch ? this.broker.account(ch, account) : null;
    if (!ch || !acc) throw new ProviderUnavailableError(`Conta da fonte não encontrada para ${p}:${account}.`);
    return { ch, acc, id: rest.join(':') };
  }

  /** Lista de todas as contas habilitadas. Falha de uma conta não derruba as outras (erro vai para lastErrors). */
  async listOrders(opts: { force?: boolean } = {}): Promise<SourceOrder[]> {
    this.lastErrors = [];
    const owner = isOwner(this.broker);
    const all: SourceOrder[] = [];
    let okCount = 0, tried = 0;
    for (const acc of this.broker.accounts().filter(a => a.sync_enabled && !a.disconnected_at)) {
      const impl = this.impl(acc.channel); if (!impl) continue;
      if ((acc.channel === 'mercadolivre' || acc.channel === 'shopee') && !owner) { this.lastErrors.push(`${acc.channel}/${acc.name}: este sistema ainda não é o responsável pelos tokens`); continue; }
      if (acc.channel === 'tiktok' && (!owner || !this.broker.tiktokOwned() || !acc.refresh_token)) { this.lastErrors.push(`tiktok/${acc.name}: o Checkout ainda não é o responsável pelos tokens do TikTok`); continue; }
      const key = `${acc.channel}:${acc.name}`;
      if (!opts.force && Date.now() - (this.lastRun.get(key) ?? 0) < MIN_INTERVAL_MS[acc.channel]) { all.push(...(this.cache.get(key) ?? [])); okCount++; continue; }
      tried++;
      try {
        const list = await impl.listOrders(acc as Account);
        this.cache.set(key, list); this.lastRun.set(key, Date.now()); all.push(...list); okCount++;
      } catch (e: any) {
        this.lastErrors.push(`${acc.channel}/${acc.name}: ${String(e?.message ?? e).slice(0, 200)}`);
        all.push(...(this.cache.get(key) ?? []));
      }
    }
    if (tried > 0 && okCount === 0) throw new ProviderUnavailableError(this.lastErrors.join(' | ') || 'Nenhuma conta respondeu.');
    return all;
  }

  /** Contas que entram na busca de Pedidos antigos (mesmas regras da sincronização: conectadas e com token deste sistema). */
  oldSearchAccounts() {
    const owner = isOwner(this.broker);
    return this.broker.accounts().filter(a => !a.disconnected_at && this.impl(a.channel)
      && ((a.channel !== 'mercadolivre' && a.channel !== 'shopee') || owner)
      && (a.channel !== 'tiktok' || (owner && this.broker.tiktokOwned() && !!a.refresh_token))
      && (a.channel !== 'shein' || !!a.access_token))
      .map(a => ({ key: `${a.channel}:${a.name}`, channel: a.channel, name: a.name, labels: !!a.labels_enabled && a.channel !== 'amazon' }));
  }

  /**
   * Aba Pedidos antigos: busca na loja, por período (qualquer situação) ou pelo número do pedido. SÓ LEITURA e nada é
   * gravado no banco (os pedidos não entram nas outras abas). Falha de uma conta não derruba as outras.
   */
  async searchOld(opts: { from: Date; to: Date; accounts?: string[]; number?: string; cap: number }) {
    const errors: string[] = []; const capped: string[] = [];
    const orders: SourceOrder[] = [];
    const accs = this.oldSearchAccounts().filter(a => !opts.accounts?.length || opts.accounts.includes(a.key));
    for (const a of accs) {
      const acc = this.broker.account(a.channel, a.name) as Account;
      try {
        if (opts.number) {
          const n = opts.number.trim();
          const list = a.channel === 'mercadolivre' ? await this.ml.findByNumber(acc, n) : a.channel === 'shopee' ? await this.sp.findByNumber(acc, n)
            : a.channel === 'tiktok' ? await this.tt.findByNumber(acc, n) : a.channel === 'shein' ? await this.sh.findByNumber(acc, n) : await this.az.findByNumber(acc, n);
          orders.push(...list);
          continue;
        }
        const fromS = Math.floor(opts.from.getTime() / 1000), toS = Math.floor(opts.to.getTime() / 1000);
        const r = a.channel === 'mercadolivre' ? await this.ml.searchOrders(acc, opts.from.toISOString(), opts.to.toISOString(), opts.cap)
          : a.channel === 'shopee' ? await this.sp.searchOrders(acc, fromS, toS, opts.cap)
          : a.channel === 'tiktok' ? await this.tt.searchOrders(acc, fromS, toS, opts.cap)
          : a.channel === 'shein' ? await this.sh.searchOrders(acc, fromS, toS, opts.cap)
          : await this.az.searchOrders(acc, opts.from.toISOString(), opts.to.toISOString(), opts.cap);
        orders.push(...r.orders);
        if (r.capped) capped.push(a.key);
      } catch (e: any) { errors.push(`${a.key}: ${String(e?.message ?? e).slice(0, 200)}`); }
    }
    return { orders, errors, capped, searched: accs.map(a => a.key) };
  }

  async getOrder(externalId: string): Promise<SourceOrder | null> {
    const { ch, acc, id } = this.parse(externalId);
    try {
      if (ch === 'mercadolivre') return await this.ml.getOrder(acc, id);
      if (ch === 'shopee') return await this.sp.getOrder(acc, id);
      if (ch === 'tiktok') return await this.tt.getOrder(acc, id);
      if (ch === 'shein') return await this.sh.getOrder(acc, id);
      return await this.az.getOrder(acc, id);
    } catch (e) { throw e instanceof ProviderUnavailableError ? e : new ProviderUnavailableError((e as Error).message); }
  }

  /** Etiqueta oficial liberada? (por conta, desligada por padrão). */
  labelsEnabled(externalId: string): boolean {
    try { const { ch, acc } = this.parse(externalId); return !!acc.labels_enabled && !acc.disconnected_at && ch !== 'amazon' && (ch === 'tiktok' ? isOwner(this.broker) && this.broker.tiktokOwned() : ch !== 'mercadolivre' && ch !== 'shopee' ? true : isOwner(this.broker)); } catch { return false; }
  }

  /** Imprimir e organizar sozinho nunca mexem no mesmo pedido ao mesmo tempo (os dois podem marcar a coleta). */
  private emUso = new Map<string, Promise<unknown>>();
  envioOcupado(externalId: string) { return this.emUso.has(externalId); }
  private async umPorVez<T>(externalId: string, fn: () => Promise<T>): Promise<T> {
    while (this.emUso.has(externalId)) await this.emUso.get(externalId)!.catch(() => {});
    const p = fn(); this.emUso.set(externalId, p);
    try { return await p; } finally { this.emUso.delete(externalId); }
  }

  /** Só marca a coleta (Shopee/TikTok), sem baixar etiqueta. Lê a situação na loja antes: já organizado não marca de novo. */
  async arrangeShipment(externalId: string, labelRef: string | null): Promise<{ arranged: boolean }> {
    const { ch, acc, id } = this.parse(externalId);
    if (!acc.labels_enabled) throw new Error(`Etiqueta oficial desligada para ${ch}/${acc.name}. Ligue em Conexões.`);
    if (ch === 'shopee') return this.umPorVez(externalId, () => this.sp.arrangeShipment(acc, id, labelRef));
    if (ch === 'tiktok') return this.umPorVez(externalId, () => this.tt.arrangeShipment(acc, id, labelRef));
    throw new Error('Este marketplace não tem a etapa de organizar o envio.');
  }

  async getShippingLabel(externalId: string, _volumeNo: number, opts: { format?: 'pdf' | 'zpl'; labelRef?: string | null; noArrange?: boolean } = {}) {
    const { ch, acc, id } = this.parse(externalId);
    if (!acc.labels_enabled) throw new Error(`Etiqueta oficial desligada para ${ch}/${acc.name}. Ligue em Conexões.`);
    if (ch === 'mercadolivre') return this.ml.getShippingLabel(acc, id, opts.format ?? 'pdf');
    if (ch === 'shopee') return this.umPorVez(externalId, () => this.sp.getShippingLabel(acc, id, opts.labelRef ?? null, { noArrange: opts.noArrange }));
    if (ch === 'tiktok') return this.umPorVez(externalId, () => this.tt.getShippingLabel(acc, id, opts.labelRef ?? null, { noArrange: opts.noArrange }));
    if (ch === 'shein') return this.sh.getShippingLabel(acc, id, opts.labelRef ?? null, { noArrange: opts.noArrange });
    throw new Error('Etiqueta da Amazon ainda não disponível neste sistema.');
  }
}
