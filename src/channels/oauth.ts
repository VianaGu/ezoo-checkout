import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { TokenBroker } from './broker.ts';
import type { Channel } from './broker.ts';

const CALLBACK_PATH: Partial<Record<Channel, string>> = {
  mercadolivre: '/api/connections/oauth/mercadolivre/callback',
  shopee: '/api/connections/oauth/shopee/callback',
};
const SHOPEE_HOSTS = new Set([
  'https://partner.shopeemobile.com',
  'https://partner.test-stable.shopeemobile.com',
  'https://partner.uat.shopeemobile.com',
]);
const hashState = (state: string) => createHash('sha256').update(state).digest('hex');

export function oauthConfigView(broker: TokenBroker, channel: Channel, suggestedRedirect: string) {
  const app = broker.app(channel) ?? {};
  const callbackPath = CALLBACK_PATH[channel];
  const redirectUri = String(app.redirect_uri ?? app.redirect_url ?? suggestedRedirect + callbackPath);
  return {
    channel,
    configured: channel === 'mercadolivre'
      ? !!(app.client_id && app.client_secret && app.redirect_uri)
      : channel === 'shopee' ? !!(app.partner_id && app.partner_key && (app.redirect_url || app.redirect_uri)) : false,
    redirectUri,
    clientId: channel === 'mercadolivre' ? String(app.client_id ?? '') : '',
    partnerId: channel === 'shopee' ? String(app.partner_id ?? '') : '',
    host: channel === 'shopee' ? String(app.host ?? 'https://partner.shopeemobile.com') : '',
    callbackPath: callbackPath ?? null,
    supportsOAuth: !!callbackPath,
  };
}

function validateRedirect(channel: Channel, value: unknown) {
  const path = CALLBACK_PATH[channel];
  if (!path) throw new Error(`OAuth ainda não está disponível para ${channel}.`);
  let u: URL;
  try { u = new URL(String(value ?? '')); } catch { throw new Error('Informe o endereço de retorno completo do Checkout.'); }
  const local = ['localhost', '127.0.0.1'].includes(u.hostname);
  if (!(u.protocol === 'https:' || (u.protocol === 'http:' && local)) || u.pathname !== path || u.search || u.hash || u.username || u.password) {
    throw new Error(`O endereço precisa terminar exatamente em ${path} e usar HTTPS (HTTP só é aceito em localhost).`);
  }
  return u.toString().replace(/\/$/, '');
}

export function saveOAuthConfig(broker: TokenBroker, channel: Channel, input: any) {
  if (!CALLBACK_PATH[channel]) throw new Error('Conexão OAuth disponível por enquanto para Mercado Livre e Shopee.');
  const current = broker.app(channel) ?? {};
  let config: Record<string, unknown>;
  if (channel === 'mercadolivre') {
    const clientId = String(input.client_id ?? current.client_id ?? '').trim();
    const clientSecret = String(input.client_secret ?? '').trim() || String(current.client_secret ?? '');
    if (!clientId || !clientSecret) throw new Error('Informe o App ID e a chave secreta do Mercado Livre.');
    config = { ...current, client_id: clientId, client_secret: clientSecret, redirect_uri: validateRedirect(channel, input.redirect_uri) };
  } else {
    const partnerId = String(input.partner_id ?? current.partner_id ?? '').trim();
    const partnerKey = String(input.partner_key ?? '').trim() || String(current.partner_key ?? '');
    const host = String(input.host ?? current.host ?? 'https://partner.shopeemobile.com').replace(/\/$/, '');
    if (!partnerId || !/^\d+$/.test(partnerId) || !partnerKey) throw new Error('Informe o Partner ID numérico e a chave secreta da Shopee.');
    if (!SHOPEE_HOSTS.has(host)) throw new Error('Endereço da Shopee inválido.');
    const redirectUri = validateRedirect(channel, input.redirect_uri);
    config = { ...current, partner_id: Number(partnerId), partner_key: partnerKey, host, redirect_url: redirectUri, redirect_uri: redirectUri };
  }
  broker.upsertApp(channel, config);
  return oauthConfigView(broker, channel, String(config.redirect_uri ?? config.redirect_url));
}

function configForStart(broker: TokenBroker, channel: Channel) {
  const app = broker.app(channel);
  if (!app) throw new Error(`Configure o aplicativo OAuth de ${channel} antes de conectar a loja.`);
  const redirectUri = validateRedirect(channel, app.redirect_uri ?? app.redirect_url);
  if (channel === 'mercadolivre' && (!app.client_id || !app.client_secret)) throw new Error('Configure o App ID e a chave secreta do Mercado Livre.');
  if (channel === 'shopee' && (!app.partner_id || !app.partner_key)) throw new Error('Configure o Partner ID e a chave da Shopee.');
  return { app, redirectUri };
}

export function startOAuth(broker: TokenBroker, channel: Channel, accountName: string) {
  if (!['mercadolivre', 'shopee'].includes(channel)) throw new Error('Conexão OAuth disponível por enquanto para Mercado Livre e Shopee.');
  const name = String(accountName ?? '').trim().slice(0, 80);
  if (name.length < 2) throw new Error('Dê um nome para identificar esta loja.');
  const { app, redirectUri } = configForStart(broker, channel);
  const state = randomBytes(32).toString('base64url');
  const expires = Math.floor(Date.now() / 1000) + 10 * 60;
  broker.db.prepare('DELETE FROM oauth_flows WHERE expires_at <= ?').run(Math.floor(Date.now() / 1000));
  broker.db.prepare('INSERT INTO oauth_flows(state_hash, channel, account_name, redirect_uri, expires_at, created_at) VALUES (?,?,?,?,?,?)')
    .run(hashState(state), channel, name, redirectUri, expires, new Date().toISOString());

  let authorizationUrl: URL;
  if (channel === 'mercadolivre') {
    authorizationUrl = new URL('https://auth.mercadolivre.com.br/authorization');
    authorizationUrl.search = new URLSearchParams({ response_type: 'code', client_id: String(app.client_id), redirect_uri: redirectUri, state }).toString();
  } else {
    const host = String(app.host ?? 'https://partner.shopeemobile.com');
    const path = '/api/v2/shop/auth_partner';
    const timestamp = Math.floor(Date.now() / 1000);
    const partnerId = String(app.partner_id);
    const sign = createHmac('sha256', String(app.partner_key)).update(`${partnerId}${path}${timestamp}`).digest('hex');
    authorizationUrl = new URL(host + path);
    // Shopee may not echo OAuth `state`; carrying it in the redirect query keeps
    // simultaneous shop authorizations isolated while retaining the registered callback path.
    const callback = new URL(redirectUri);
    callback.searchParams.set('state', state);
    authorizationUrl.search = new URLSearchParams({ partner_id: partnerId, timestamp: String(timestamp), sign, redirect: callback.toString() }).toString();
  }
  return { authorizationUrl: authorizationUrl.toString(), redirectUri, expiresAt: new Date(expires * 1000).toISOString() };
}

async function postForm(url: string, body: Record<string, string>) {
  const response = await fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams(body), signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  let data: any;
  try { data = JSON.parse(text); } catch { throw new Error(`Resposta inválida do marketplace (HTTP ${response.status}).`); }
  if (!response.ok || data.error || data.message && !data.access_token) throw new Error(String(data.error_description ?? data.message ?? data.error ?? `HTTP ${response.status}`).slice(0, 220));
  return data;
}

async function postShopee(host: string, path: string, partnerId: string, partnerKey: string, data: Record<string, unknown>) {
  const timestamp = Math.floor(Date.now() / 1000);
  const sign = createHmac('sha256', partnerKey).update(`${partnerId}${path}${timestamp}`).digest('hex');
  const url = new URL(host + path);
  url.search = new URLSearchParams({ partner_id: partnerId, timestamp: String(timestamp), sign }).toString();
  const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(data), signal: AbortSignal.timeout(20_000) });
  const body = await response.json() as any;
  if (!response.ok || body.error || !body.access_token || !body.refresh_token) throw new Error(String(body.message ?? body.error ?? `Shopee HTTP ${response.status}`).slice(0, 220));
  return body;
}

export async function completeOAuth(broker: TokenBroker, channel: Channel, query: URLSearchParams, requestHost: string, requestPath: string) {
  const state = query.get('state') ?? '';
  if (state.length < 32) throw new Error('Retorno OAuth sem estado válido.');
  const flow = broker.db.prepare('SELECT * FROM oauth_flows WHERE state_hash = ? AND channel = ?').get(hashState(state), channel) as any;
  if (!flow || flow.expires_at <= Math.floor(Date.now() / 1000)) throw new Error('Este pedido de conexão expirou ou já foi usado. Inicie a conexão novamente.');
  // Consome o estado antes de chamar o fornecedor: callbacks repetidos nunca reutilizam o mesmo code.
  broker.db.prepare('DELETE FROM oauth_flows WHERE state_hash = ?').run(hashState(state));
  const redirect = new URL(flow.redirect_uri);
  if (requestHost && redirect.host.toLowerCase() !== requestHost.toLowerCase() || requestPath !== redirect.pathname) throw new Error('O retorno chegou por um endereço diferente do configurado no aplicativo.');
  const denied = query.get('error_description') ?? query.get('error');
  if (denied) throw new Error(`Autorização não concluída: ${denied.slice(0, 180)}`);
  const code = query.get('code');
  if (!code) throw new Error('O marketplace não retornou o código de autorização.');
  const app = broker.app(channel);
  let externalId: string, accessToken: string, refreshToken: string, expiresIn: number;
  if (channel === 'mercadolivre') {
    const r = await postForm('https://api.mercadolibre.com/oauth/token', {
      grant_type: 'authorization_code', client_id: String(app.client_id), client_secret: String(app.client_secret), code, redirect_uri: flow.redirect_uri,
    });
    if (!r.access_token || !r.refresh_token || !r.user_id) throw new Error('Mercado Livre retornou dados incompletos de autorização.');
    externalId = String(r.user_id); accessToken = r.access_token; refreshToken = r.refresh_token; expiresIn = Number(r.expires_in ?? 21600);
  } else if (channel === 'shopee') {
    const shopId = query.get('shop_id');
    if (!shopId || !/^\d+$/.test(shopId)) throw new Error('Shopee não retornou um ID de loja válido.');
    const host = String(app.host ?? 'https://partner.shopeemobile.com');
    const r = await postShopee(host, '/api/v2/auth/token/get', String(app.partner_id), String(app.partner_key), { code, shop_id: Number(shopId), partner_id: Number(app.partner_id) });
    externalId = String(r.shop_id ?? shopId); accessToken = r.access_token; refreshToken = r.refresh_token; expiresIn = Number(r.expire_in ?? 14400);
  } else throw new Error('Canal OAuth não suportado.');

  const expiresAt = Math.floor(Date.now() / 1000) + expiresIn - 300;
  broker.upsertAccount(channel, flow.account_name, { externalId, accessToken, refreshToken, expiresAt });
  broker.log(channel, flow.account_name, 'checkout', 'oauth', true);
  return { channel, name: flow.account_name, externalId };
}
