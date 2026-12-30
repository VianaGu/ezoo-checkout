// SHEIN Open Platform: assinatura, autorização (tempToken → openKeyId + secretKey) e chamada assinada.
// Regras: https://open.sheincorp.com/documents/system/passwdrule e o SDK oficial (github.com/sheinsight/open-sdk-java).
// A chave da loja não expira: só muda se a loja autorizar o app de novo. Segredos ficam só no cofre (credenciais.db).
import { createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { HttpError, httpJson } from './http.ts';

export type SheinApp = { appid: string; app_secret: string; api_host?: string; auth_host?: string };
export type SheinKeys = { openKeyId: string; secretKey: string; supplierId: string };
type Send = (url: string, init: RequestInit) => Promise<any>;
// Os ids de item (goodsId) passam de 2^53: sem bigIntText, itens diferentes ficariam com o mesmo id.
const defaultSend: Send = (u, i) => httpJson(u, { ...i, retries: 2, bigIntText: true });

export const sheinApiHost = (app: Partial<SheinApp>) => (app.api_host || 'https://openapi.sheincorp.com').replace(/\/$/, '');

/** 5 caracteres aleatórios + Base64(hex(HMAC-SHA256(id&timestamp&path, segredo+aleatório))). */
export function sheinSign(id: string, secret: string, path: string, timestamp: string, rnd = randomBytes(4).toString('hex').slice(0, 5)) {
  const hex = createHmac('sha256', secret + rnd).update(`${id}&${timestamp}&${path}`).digest('hex');
  return rnd + Buffer.from(hex).toString('base64');
}

/** A secretKey da loja vem cifrada com o App secret (AES-128-CBC, chave = 16 primeiros bytes, IV fixo do SDK). */
export function sheinDecrypt(content: string, appSecret: string) {
  const d = createDecipheriv('aes-128-cbc', Buffer.from(appSecret, 'utf8').subarray(0, 16), Buffer.from('space-station-de'));
  return Buffer.concat([d.update(Buffer.from(content, 'base64')), d.final()]).toString('utf8');
}

export class SheinApiError extends Error { code: string; constructor(code: string, msg: string) { super(msg); this.code = code; } }

function explain(code: string, msg: string, path: string) {
  if (code === 'openapi00002') return 'Shein: o IP deste servidor não está na lista de IPs permitidos do app. Cadastre em open.sheincorp.com → app → lista de permissões de IP.';
  if (code === 'openapi00003') return `Shein: o app não tem permissão para ${path}. Libere no painel da Shein.`;
  if (code === 'openapi00004' || code === 'openapi00001') return `Shein: a chave da loja não vale mais ou a assinatura foi recusada (${msg}). Conecte a loja de novo em Lojas conectadas.`;
  return `Shein ${path}: ${code} ${msg}`;
}

async function post(host: string, path: string, headers: Record<string, string>, body: unknown, send: Send) {
  let r: any;
  try {
    r = await send(host + path, { method: 'POST', headers: { 'Content-Type': 'application/json;charset=UTF-8', language: 'pt-br', ...headers }, body: JSON.stringify(body ?? {}) });
  } catch (e) {
    if (!(e instanceof HttpError) || !(e.body as any)?.code) throw e;
    r = e.body; // erro da Shein com status HTTP diferente de 200
  }
  const code = String(r?.code ?? '');
  if (code !== '0') { const msg = String(r?.msg ?? 'resposta inesperada').slice(0, 240); throw new SheinApiError(code, explain(code, msg, path)); }
  return r.info ?? {};
}

export async function sheinCall(app: Partial<SheinApp>, keys: { openKeyId: string; secretKey: string }, path: string, body: unknown = {}, send: Send = defaultSend) {
  const ts = String(Date.now());
  return post(sheinApiHost(app), path, { 'x-lt-openKeyId': keys.openKeyId, 'x-lt-timestamp': ts, 'x-lt-signature': sheinSign(keys.openKeyId, keys.secretKey, path, ts) }, body, send);
}

/** Troca o tempToken (vale poucos minutos, uso único) pela chave permanente da loja. Assina com o app, não com a loja. */
export async function sheinExchange(app: SheinApp, tempToken: string, send: Send = (u, i) => httpJson(u, { ...i, retries: 0, bigIntText: true })): Promise<SheinKeys> {
  const path = '/open-api/auth/get-by-token'; const ts = String(Date.now());
  const i = await post(sheinApiHost(app), path, { 'x-lt-appid': app.appid, 'x-lt-timestamp': ts, 'x-lt-signature': sheinSign(app.appid, app.app_secret, path, ts) }, { tempToken }, send);
  if (!i.openKeyId || !i.secretKey || !i.supplierId) throw new Error('A Shein não devolveu a chave da loja.');
  let secretKey: string;
  try { secretKey = sheinDecrypt(String(i.secretKey), app.app_secret); } catch { throw new Error('Não consegui abrir a chave da loja: confira o App secret.'); }
  return { openKeyId: String(i.openKeyId), secretKey, supplierId: String(i.supplierId) };
}

/** Página da Shein onde a CONTA PRINCIPAL da loja autoriza o app. Os parâmetros ficam depois do # (formato da Shein). */
export function sheinAuthLink(app: SheinApp, redirectUrl: string, state: string) {
  const host = (app.auth_host || 'https://openapi-sem.sheincorp.com').replace(/\/$/, '');
  const e = encodeURIComponent;
  return `${host}/#/empower?appid=${e(app.appid)}&redirectUrl=${e(Buffer.from(redirectUrl).toString('base64'))}&state=${e(state)}`;
}

export function sheinAppFromForm(f: { appid?: unknown; app_secret?: unknown }): SheinApp {
  const appid = String(f.appid ?? '').trim(), app_secret = String(f.app_secret ?? '').trim();
  if (!/^[A-Za-z0-9]{8,64}$/.test(appid)) throw new Error('App ID inválido. Copie do painel da Shein (open.sheincorp.com → seu app).');
  if (!/^[\x21-\x7e]{16,200}$/.test(app_secret)) throw new Error('App secret inválido. Copie inteiro do painel da Shein.');
  return { appid, app_secret };
}

/** Aceita o endereço inteiro da página de retorno ou só o tempToken. */
export function sheinTempToken(input: string): { tempToken: string; state: string | null } {
  const s = String(input ?? '').trim();
  const grab = (k: string) => { const m = s.match(new RegExp(`[?&]${k}=([^&#]+)`)); return m ? decodeURIComponent(m[1]) : null; };
  const tempToken = /^https?:/i.test(s) ? grab('tempToken') ?? '' : s;
  if (!/^[A-Za-z0-9-]{16,100}$/.test(tempToken)) throw new Error('Não achei o código de autorização. Copie o endereço inteiro da página que abriu depois de autorizar.');
  return { tempToken, state: grab('state') };
}
