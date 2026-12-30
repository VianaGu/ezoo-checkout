// TikTok Shop Open API (2023-09+): assinatura, troca/renovação de token e chamada assinada.
// O app_secret e os tokens ficam só no cofre (credenciais.db). Nada aqui grava em log com segredo.
import { createHmac } from 'node:crypto';
import { HttpError, httpJson } from './http.ts';

export type TikTokApp = { app_key: string; app_secret: string; auth_host?: string; api_host?: string; service_id?: string; link_autorizacao?: string; authorize_url?: string };
export type TikTokShop = { id: string; name: string; region: string; cipher: string; code?: string };
export type TikTokTokens = { accessToken: string; refreshToken: string; expiresAt: number; refreshExpiresAt: number; openId: string; sellerName: string; region: string };

export const authHost = (app: TikTokApp) => (app.auth_host || 'https://auth.tiktok-shops.com').replace(/\/$/, '');
export const apiHost = (app: TikTokApp) => (app.api_host || 'https://open-api.tiktokglobalshop.com').replace(/\/$/, '');

/** sign = HMAC-SHA256(secret, secret + path + k1v1k2v2… (ordenado, sem sign/access_token) + corpo + secret) */
export function tiktokSign(secret: string, path: string, params: Record<string, string>, body = '') {
  const base = Object.keys(params).filter(k => k !== 'sign' && k !== 'access_token').sort().map(k => `${k}${params[k]}`).join('');
  return createHmac('sha256', secret).update(`${secret}${path}${base}${body}${secret}`).digest('hex');
}

/** Expiração vem como timestamp absoluto; se vier relativa (segundos), converte. */
function expiry(v: unknown, fallback: number) {
  const n = Number(v ?? 0); const now = Math.floor(Date.now() / 1000);
  if (!n) return now + fallback;
  return n > 1_000_000_000 ? n : now + n;
}

export function parseTokens(r: any): TikTokTokens {
  if (r?.code !== 0 && r?.code !== undefined) throw new Error(`TikTok: ${r.code} ${String(r.message ?? '').slice(0, 160)}`);
  const d = r?.data ?? {};
  if (!d.access_token || !d.refresh_token) throw new Error('TikTok não devolveu os tokens.');
  return {
    accessToken: d.access_token, refreshToken: d.refresh_token,
    expiresAt: expiry(d.access_token_expire_in, 7 * 86400) - 300, refreshExpiresAt: expiry(d.refresh_token_expire_in, 30 * 86400),
    openId: String(d.open_id ?? ''), sellerName: String(d.seller_name ?? ''), region: String(d.seller_base_region ?? ''),
  };
}

type Get = (url: string, init: RequestInit) => Promise<any>;
const defaultGet: Get = (url, init) => httpJson(url, { ...init, retries: 1 });

export async function exchangeCode(app: TikTokApp, code: string, get: Get = defaultGet) {
  const q = new URLSearchParams({ app_key: app.app_key, app_secret: app.app_secret, auth_code: code, grant_type: 'authorized_code' });
  return parseTokens(await get(`${authHost(app)}/api/v2/token/get?${q}`, { method: 'GET' }));
}

export async function refreshTokens(app: TikTokApp, refreshToken: string, get: Get = defaultGet) {
  const q = new URLSearchParams({ app_key: app.app_key, app_secret: app.app_secret, refresh_token: refreshToken, grant_type: 'refresh_token' });
  return parseTokens(await get(`${authHost(app)}/api/v2/token/refresh?${q}`, { method: 'GET' }));
}

export class TikTokApiError extends Error { code: number; constructor(code: number, msg: string) { super(msg); this.code = code; } }
/** Códigos de token inválido/expirado: vale renovar e tentar de novo uma vez. */
export const TOKEN_CODES = new Set([105001, 105002, 36004004]);

export async function tiktokCall(app: TikTokApp, accessToken: string, method: 'GET' | 'POST', path: string,
  opts: { params?: Record<string, unknown>; body?: unknown; shopCipher?: string | null } = {}, fetchJson: Get = (u, i) => httpJson(u, { ...i, retries: 2 })) {
  const q: Record<string, string> = { app_key: app.app_key, timestamp: String(Math.floor(Date.now() / 1000)) };
  if (opts.shopCipher) q.shop_cipher = opts.shopCipher;
  for (const [k, v] of Object.entries(opts.params ?? {})) if (v != null && v !== '') q[k] = Array.isArray(v) ? v.join(',') : String(v);
  const body = method === 'POST' ? JSON.stringify(opts.body ?? {}) : '';
  q.sign = tiktokSign(app.app_secret, path, q, body);
  let r: any;
  // A TikTok manda o código do erro no corpo mesmo com HTTP 4xx (ex.: 401 = token vencido ou app sem permissão)
  try { r = await fetchJson(`${apiHost(app)}${path}?${new URLSearchParams(q)}`, {
    method, headers: { 'Content-Type': 'application/json', 'x-tts-access-token': accessToken }, body: method === 'POST' ? body : undefined,
  }); } catch (e) {
    if (!(e instanceof HttpError) || !(e.body as any)?.code || e.status >= 500 || e.status === 429) throw e;
    r = e.body;
  }
  if (r?.code !== 0) throw new TikTokApiError(Number(r?.code), `TikTok ${path}: ${r?.code} ${String(r?.message ?? '').slice(0, 200)}`);
  return r.data ?? {};
}

/** Valida as chaves de um app digitadas na tela. `link` aceita o link de autorização do Partner Center ou só o service_id. */
export function tiktokAppFromForm(f: { app_key?: unknown; app_secret?: unknown; link?: unknown }, base: Partial<TikTokApp> = {}): TikTokApp {
  const app_key = String(f.app_key ?? '').trim(), app_secret = String(f.app_secret ?? '').trim(), link = String(f.link ?? '').trim();
  if (!/^[A-Za-z0-9]{6,64}$/.test(app_key)) throw new Error('App key inválida. Copie do Partner Center → app → App key.');
  if (!/^[\x21-\x7e]{16,200}$/.test(app_secret)) throw new Error('App secret inválido. Copie inteiro do Partner Center → app → App secret.');
  const app: TikTokApp = { app_key, app_secret, ...(base.auth_host ? { auth_host: base.auth_host } : {}), ...(base.api_host ? { api_host: base.api_host } : {}) };
  if (/^\d{5,30}$/.test(link)) return { ...app, service_id: link };
  let u: URL; try { u = new URL(link); } catch { throw new Error('Informe o link de autorização do app (Partner Center → app → Authorization) ou o service_id.'); }
  if (u.protocol !== 'https:' || !/(^|\.)(tiktokshop|tiktokshops|tiktok-shops|tiktokglobalshop|tiktok)\.com$/.test(u.hostname)) throw new Error('O link de autorização precisa ser do TikTok Shop (https).');
  return { ...app, link_autorizacao: u.toString() };
}

/** Link de autorização: o do Partner Center (se cadastrado) ou montado pelo service_id. */
export function authorizationLink(app: TikTokApp, state: string) {
  if (app.link_autorizacao) { const u = new URL(app.link_autorizacao); u.searchParams.set('state', state); return u.toString(); }
  if (!app.service_id) return null;
  const u = new URL(app.authorize_url || 'https://services.tiktokshop.com/open/authorize');
  u.searchParams.set('service_id', String(app.service_id)); u.searchParams.set('state', state);
  return u.toString();
}
