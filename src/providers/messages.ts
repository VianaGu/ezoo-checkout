// Mensagens dos marketplaces para a resposta automática (contrato Source de domain/autoreply.ts).
//  - ML perguntas: GET /questions/search (UNANSWERED) → POST /answers. A resposta fica PÚBLICA no anúncio e a pergunta
//    passa a "respondida" (o ML aceita uma única resposta; não existe "deixar como não lida").
//  - ML pós-venda: GET /messages/unread → GET /messages/packs/.. com mark_as_read=false (ler NÃO marca como lida) →
//    POST /messages/packs/..; conversa bloqueada por mediação/reclamação (conversation_status) é pulada.
//  - Shopee chat: sellerchat/get_conversation_list (unread) → sellerchat/send_message → sellerchat/unread_conversation
//    (volta a ficar não lida). Comprador com devolução/disputa em andamento (returns, 30 dias) é pulado.
// Envio usa retries: 0 (repetir um POST de mensagem pode mandar duas vezes).
import type { TokenBroker, Account } from '../channels/broker.ts';
import { httpJson, HttpError } from '../channels/http.ts';
import { isOwner } from '../channels/owner.ts';
import type { ShopeeChannel } from './shopee.ts';
import type { MercadoLivreChannel } from './mercadolivre.ts';
import type { Incoming, Kind, Source } from '../domain/autoreply.ts';

const ML = 'https://api.mercadolibre.com';
// Devolução/disputa que ainda não terminou = "mediação aberta" para a Shopee
const SHOPEE_RETURN_DONE = new Set(['CANCELLED', 'CLOSED', 'REFUND_PAID']);

export class MarketplaceMessages implements Source {
  private broker: TokenBroker; private ml: MercadoLivreChannel; private sp: ShopeeChannel;
  private returnsCache = new Map<string, { at: number; users: Set<string> }>();
  constructor(broker: TokenBroker, ml: MercadoLivreChannel, sp: ShopeeChannel) { this.broker = broker; this.ml = ml; this.sp = sp; }

  private acc(channel: string, name: string) { return this.broker.account(channel as any, name) as Account | null; }

  ready(channel: string, account: string) {
    const a = this.acc(channel, account);
    if (!a) return 'conta não conectada';
    if (!isOwner(this.broker)) return 'este sistema ainda não é o responsável pelos tokens';
    return null;
  }

  async list(channel: string, account: string, kind: Kind, sinceMs: number): Promise<Incoming[]> {
    const a = this.acc(channel, account)!;
    if (kind === 'ml_pergunta') return this.mlQuestions(a, sinceMs);
    if (kind === 'ml_posvenda') return this.mlPostSale(a, sinceMs);
    return this.shopeeChats(a, sinceMs);
  }

  async reply(inc: Incoming, text: string): Promise<string | null> {
    const a = this.acc(inc.channel, inc.account)!;
    if (inc.kind === 'ml_pergunta') { await this.mlPost(a, '/answers', { question_id: Number(inc.replyTo), text }); return 'resposta pública no anúncio'; }
    if (inc.kind === 'ml_posvenda') {
      await this.mlPost(a, `/messages/packs/${inc.replyTo}/sellers/${a.external_id}?tag=post_sale`, { from: { user_id: String(a.external_id) }, to: { user_id: String(inc.buyerId) }, text });
      return 'o ML marca a conversa como lida ao responder (não há como desfazer pela API)';
    }
    await this.sp.call(a, 'POST', 'sellerchat/send_message', {}, { to_id: Number(inc.buyerId), message_type: 'text', content: { text } }, true);
    try { await this.sp.call(a, 'POST', 'sellerchat/unread_conversation', {}, { conversation_id: inc.replyTo }); return 'deixada como não lida'; }
    catch (e: any) { return `enviada; não deu para deixar como não lida (${String(e?.message ?? e).slice(0, 120)})`; }
  }

  // ------------------------------------------------------------ Mercado Livre
  private async mlPost(a: Account, path: string, body: unknown, retry = true): Promise<any> {
    const t = await this.broker.getToken('mercadolivre', a.name);
    try {
      return await httpJson(ML + path, { method: 'POST', headers: { Authorization: `Bearer ${t.access_token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body), retries: 0 });
    } catch (e) {
      // 401 = token recusado antes de processar: renova e tenta uma vez
      if (e instanceof HttpError && e.status === 401 && retry) { await this.broker.getToken('mercadolivre', a.name, true); return this.mlPost(a, path, body, false); }
      throw e;
    }
  }

  private async mlQuestions(a: Account, sinceMs: number): Promise<Incoming[]> {
    const r = await this.ml.get(a, '/questions/search', { seller_id: a.external_id, status: 'UNANSWERED', api_version: 4, sort_fields: 'date_created', sort_types: 'DESC', limit: 50 });
    return (r.questions ?? []).map((q: any): Incoming => ({
      kind: 'ml_pergunta', channel: 'mercadolivre', account: a.name,
      ref: `comprador:${q.from?.id ?? q.id}`, replyTo: String(q.id), buyer: q.from?.nickname ?? (q.from?.id ? `ID ${q.from.id}` : null), buyerId: q.from?.id ? String(q.from.id) : null,
      text: `${q.text ?? ''} (anúncio ${q.item_id ?? ''})`, at: Date.parse(q.date_created),
    })).filter((i: Incoming) => i.at >= sinceMs);
  }

  private async mlPostSale(a: Account, sinceMs: number): Promise<Incoming[]> {
    const u = await this.ml.get(a, '/messages/unread', { role: 'seller', tag: 'post_sale' });
    const out: Incoming[] = [];
    for (const r of (u.results ?? []).slice(0, 50)) {
      const pack = String(r.resource ?? '').match(/\/packs\/(\d+)\//)?.[1];
      if (!pack) continue;
      const m = await this.ml.get(a, `/messages/packs/${pack}/sellers/${a.external_id}`, { tag: 'post_sale', mark_as_read: 'false', limit: 5 });
      const last = (m.messages ?? []).slice().sort((x: any, y: any) => Date.parse(y.message_date?.created) - Date.parse(x.message_date?.created))[0];
      if (!last || String(last.from?.user_id) === String(a.external_id)) continue; // última mensagem já é da loja
      const at = Date.parse(last.message_date?.created ?? last.message_date?.received);
      if (!(at >= sinceMs)) continue;
      const cs = m.conversation_status ?? {};
      const blocked = cs.status === 'blocked' || (cs.claim_ids ?? []).length > 0;
      out.push({ kind: 'ml_posvenda', channel: 'mercadolivre', account: a.name, ref: `pack:${pack}`, replyTo: pack,
        buyer: `ID ${last.from?.user_id}`, buyerId: String(last.from?.user_id), text: last.text ?? '', at,
        skip: blocked ? `mediação/reclamação aberta (${cs.substatus ?? cs.status ?? 'bloqueada'})` : null });
    }
    return out;
  }

  // ------------------------------------------------------------ Shopee
  private async openReturns(a: Account): Promise<Set<string>> {
    const c = this.returnsCache.get(a.name);
    if (c && Date.now() - c.at < 10 * 60_000) return c.users;
    const users = new Set<string>();
    const nowS = Math.floor(Date.now() / 1000);
    for (const [from, to] of [[nowS - 15 * 86400, nowS], [nowS - 30 * 86400, nowS - 15 * 86400]]) { // a API aceita até 15 dias por consulta
      for (let page = 0; page < 10; page++) {
        const r = await this.sp.call(a, 'GET', 'returns/get_return_list', { page_no: page, page_size: 50, create_time_from: from, create_time_to: to });
        for (const x of r.return ?? []) if (!SHOPEE_RETURN_DONE.has(String(x.status)) && x.user?.username) users.add(String(x.user.username));
        if (!r.more) break;
      }
    }
    this.returnsCache.set(a.name, { at: Date.now(), users });
    return users;
  }

  private async shopeeChats(a: Account, sinceMs: number): Promise<Incoming[]> {
    const out: Incoming[] = [];
    let returns: Set<string> | null = null;
    let cursor: any = null;
    for (let page = 0; page < 3; page++) {
      const r = await this.sp.call(a, 'GET', 'sellerchat/get_conversation_list', { direction: 'latest', type: 'unread', page_size: 50,
        ...(cursor ? { next_timestamp_nano: cursor.next_message_time_nano } : {}) });
      for (const c of r.conversations ?? []) {
        if (String(c.latest_message_from_id) !== String(c.to_id)) continue; // última mensagem é da loja (ou do sistema)
        const at = Math.floor(Number(c.last_message_timestamp) / 1e6); // vem em nanossegundos
        if (!(at >= sinceMs)) continue;
        returns ??= await this.openReturns(a);
        let text = '';
        try {
          const msgs = await this.sp.call(a, 'GET', 'sellerchat/get_message', { conversation_id: c.conversation_id, page_size: 5 });
          const mine = (msgs.messages ?? []).find((m: any) => String(m.from_id) === String(c.to_id));
          text = mine?.content?.text ?? (mine ? `[${mine.message_type}]` : '');
        } catch { text = `[${c.latest_message_type ?? 'mensagem'}]`; }
        out.push({ kind: 'shopee_chat', channel: 'shopee', account: a.name, ref: `conversa:${c.conversation_id}`, replyTo: String(c.conversation_id),
          buyer: c.to_name ?? `ID ${c.to_id}`, buyerId: String(c.to_id), text, at,
          skip: c.to_name && returns.has(String(c.to_name)) ? 'devolução/disputa em andamento' : null });
      }
      if (!r.page_result?.more) break;
      cursor = r.page_result.next_cursor;
    }
    return out;
  }
}
