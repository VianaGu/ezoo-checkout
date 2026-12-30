// Cofre local de tokens (responsável pela renovação).
// O Mercado Livre e a Shopee invalidam o refresh_token a cada renovação: só UM processo pode renovar.
// Este módulo é esse processo. Os conectores do Claude (C:\mercadolivre-mcp, C:\shopee-mcp) pedem o
// token ao servidor por HTTP local (/api/broker/token) em vez de renovar sozinhos.
//
// Banco separado (credenciais.db) dentro de DATA_DIR (fora do OneDrive), independente do modo demo/real.
import { DatabaseSync } from 'node:sqlite';
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { httpJson } from './http.ts';
import { refreshTokens } from './tiktok-api.ts';
import type { TikTokApp, TikTokShop, TikTokTokens } from './tiktok-api.ts';
import type { SheinApp, SheinKeys } from './shein-api.ts';

export type Channel = 'mercadolivre' | 'shopee' | 'amazon' | 'tiktok' | 'shein';
export const CHANNEL_PLATFORM: Record<Channel, string> = { mercadolivre: 'mercado', shopee: 'shopee', amazon: 'amazon', tiktok: 'tiktok', shein: 'shein' };

export type Account = {
  id: number; channel: Channel; name: string; external_id: string; access_token: string | null; refresh_token: string | null;
  expires_at: number; sync_enabled: number; labels_enabled: number; last_error: string | null; updated_at: string;
  /** Loja tirada do Checkout (some de Lojas conectadas e não sincroniza). O token continua: os conectores do Claude seguem usando. */
  disconnected_at?: string | null;
};

export const CONNECTOR_PATHS = {
  mercadolivre: { dir: 'C:\\mercadolivre-mcp', config: 'config.json', tokens: 'contas.json', client: 'ml_client.py' },
  shopee: { dir: 'C:\\shopee-mcp', config: 'config.json', tokens: 'lojas.json', client: 'shopee_client.py' },
  amazon: { dir: 'C:\\amazon-mcp', config: 'config.json', tokens: 'contas.json', client: 'amz_client.py' },
  tiktok: { dir: 'C:\\tiktok-mcp', config: 'config.json', tokens: 'lojas.json', client: 'tiktok_client.py' },
} as const;

export class TokenBroker {
  db: DatabaseSync;
  dataDir: string;
  private inflight = new Map<string, Promise<Account>>();
  /** Permite injetar chamadas HTTP falsas nos testes. */
  httpPost: (url: string, init: RequestInit) => Promise<any> = (url, init) => httpJson(url, { ...init, retries: 1 });

  constructor(dataDir: string, file = join(dataDir, 'credenciais.db')) {
    this.dataDir = dataDir;
    if (file !== ':memory:') mkdirSync(dataDir, { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS channel_apps (channel TEXT PRIMARY KEY, config TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS channel_accounts (
        id INTEGER PRIMARY KEY, channel TEXT NOT NULL, name TEXT NOT NULL, external_id TEXT NOT NULL,
        access_token TEXT, refresh_token TEXT, expires_at INTEGER NOT NULL DEFAULT 0,
        sync_enabled INTEGER NOT NULL DEFAULT 1, labels_enabled INTEGER NOT NULL DEFAULT 0,
        last_error TEXT, updated_at TEXT NOT NULL, UNIQUE(channel, name));
      CREATE TABLE IF NOT EXISTS broker_log (id INTEGER PRIMARY KEY, at TEXT NOT NULL, channel TEXT, account TEXT, client TEXT, action TEXT NOT NULL, ok INTEGER NOT NULL, error TEXT);`);
    this.db.exec(`CREATE TABLE IF NOT EXISTS oauth_flows (
      state_hash TEXT PRIMARY KEY, channel TEXT NOT NULL, account_name TEXT NOT NULL, redirect_uri TEXT NOT NULL,
      expires_at INTEGER NOT NULL, created_at TEXT NOT NULL
    );`);
    const cols = (this.db.prepare('PRAGMA table_info(channel_accounts)').all() as any[]).map(c => c.name);
    if (!cols.includes('disconnected_at')) this.db.exec('ALTER TABLE channel_accounts ADD COLUMN disconnected_at TEXT');
  }

  // ------------------------------------------------------------ chave do broker
  brokerFile() { return join(this.dataDir, 'broker.json'); }
  ensureBrokerFile(url: string) {
    const f = this.brokerFile();
    if (existsSync(f)) { const j = JSON.parse(readFileSync(f, 'utf8')); if (j.url !== url) { j.url = url; writeFileSync(f, JSON.stringify(j, null, 2)); } return j as { url: string; key: string }; }
    const j = { url, key: randomBytes(24).toString('hex'), aviso: 'Chave local para os conectores pedirem tokens ao servidor. Não compartilhar.' };
    writeFileSync(f, JSON.stringify(j, null, 2));
    return j;
  }
  brokerKey(): string | null { const f = this.brokerFile(); return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')).key : null; }

  // ------------------------------------------------------------ leitura
  app(channel: Channel): any | null { const r = this.db.prepare('SELECT config FROM channel_apps WHERE channel = ?').get(channel) as any; return r ? JSON.parse(r.config) : null; }
  accounts(channel?: Channel): Account[] {
    return (channel ? this.db.prepare('SELECT * FROM channel_accounts WHERE channel = ? ORDER BY name').all(channel) : this.db.prepare('SELECT * FROM channel_accounts ORDER BY channel, name').all()) as Account[];
  }
  account(channel: Channel, name: string): Account | null {
    return (this.db.prepare('SELECT * FROM channel_accounts WHERE channel = ? AND lower(name) = lower(?)').get(channel, name.trim()) as Account) ?? null;
  }
  /** Visão pública (sem segredos) para a interface. */
  publicAccounts() {
    return this.accounts().map(a => ({ id: a.id, channel: a.channel, name: a.name, externalId: a.external_id, tokenValidUntil: a.expires_at ? new Date(a.expires_at * 1000).toISOString() : null,
      hasRefresh: !!a.refresh_token, syncEnabled: !!a.sync_enabled && !a.disconnected_at, labelsEnabled: !!a.labels_enabled, lastError: a.last_error, updatedAt: a.updated_at,
      disconnectedAt: a.disconnected_at ?? null,
      ...(a.channel === 'tiktok' ? { ownApp: this.tiktokHasOwnApp(a.name), appKey: String(this.tiktokApp(a.name)?.app_key ?? '') } : {}),
      ...(a.channel === 'shein' ? { appKey: String(this.sheinApp(a.name)?.appid ?? '') } : {}) }));
  }
  /** Desconectar do Checkout: para de sincronizar, desliga etiqueta e some de Lojas conectadas. Não apaga token (o MCP continua). */
  setDisconnected(id: number, on: boolean) {
    if (on) this.db.prepare('UPDATE channel_accounts SET disconnected_at = ?, sync_enabled = 0, labels_enabled = 0 WHERE id = ?').run(new Date().toISOString(), id);
    else this.db.prepare('UPDATE channel_accounts SET disconnected_at = NULL, sync_enabled = 1 WHERE id = ?').run(id);
    return this.db.prepare('SELECT channel, name FROM channel_accounts WHERE id = ?').get(id) as { channel: Channel; name: string } | undefined;
  }
  setFlags(id: number, flags: { syncEnabled?: boolean; labelsEnabled?: boolean }) {
    if (flags.syncEnabled !== undefined) this.db.prepare('UPDATE channel_accounts SET sync_enabled = ? WHERE id = ? AND (disconnected_at IS NULL OR ? = 0)').run(flags.syncEnabled ? 1 : 0, id, flags.syncEnabled ? 1 : 0);
    if (flags.labelsEnabled !== undefined) this.db.prepare('UPDATE channel_accounts SET labels_enabled = ? WHERE id = ?').run(flags.labelsEnabled ? 1 : 0, id);
  }
  log(channel: string | null, account: string | null, client: string, action: string, ok: boolean, error?: string) {
    this.db.prepare('INSERT INTO broker_log(at, channel, account, client, action, ok, error) VALUES (?,?,?,?,?,?,?)').run(new Date().toISOString(), channel, account, client, action, ok ? 1 : 0, error?.slice(0, 300) ?? null);
  }
  recentLog(limit = 50) { return this.db.prepare("SELECT id, at, channel, account, CASE WHEN client IN ('ezoo', 'checkout') THEN 'Checkout' ELSE client END AS client, action, ok, error FROM broker_log ORDER BY id DESC LIMIT ?").all(limit); }

  // ------------------------------------------------------------ token (single-flight)
  async getToken(channel: Channel, name: string, force = false): Promise<Account> {
    const acc = this.account(channel, name);
    if (!acc) throw new Error(`Conta '${name}' (${channel}) não cadastrada neste sistema. Contas: ${this.accounts(channel).map(a => a.name).join(', ') || 'nenhuma'}.`);
    // Shein: a chave da loja não expira nem renova (só muda autorizando de novo)
    if (channel === 'shein') { if (!acc.access_token) throw new Error(`Loja Shein ${acc.name} sem autorização. Conecte de novo.`); return acc; }
    const now = Math.floor(Date.now() / 1000);
    if (!force && acc.access_token && acc.expires_at - 120 > now) return acc;
    const key = `${channel}:${acc.id}`;
    const running = this.inflight.get(key);
    if (running) return running;
    const p = this.refresh(acc).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private async refresh(acc: Account): Promise<Account> {
    const app = acc.channel === 'tiktok' ? this.tiktokApp(acc.name) : this.app(acc.channel);
    if (!app) throw new Error(`App do canal ${acc.channel} não configurado neste sistema.`);
    if (!acc.refresh_token) throw new Error(`Conta ${acc.name} sem refresh_token. Autorize de novo.`);
    if (!existsSync(this.brokerFile())) throw new Error('Este sistema ainda não é o responsável pelos tokens (renovar agora pode derrubar os conectores externos). Ative em Conexões.');
    let access: string, refresh: string, expiresIn: number;
    try {
      if (acc.channel === 'mercadolivre') {
        const body = new URLSearchParams({ grant_type: 'refresh_token', client_id: String(app.client_id), client_secret: String(app.client_secret), refresh_token: acc.refresh_token });
        const r = await this.httpPost('https://api.mercadolibre.com/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body });
        access = r.access_token; refresh = r.refresh_token; expiresIn = Number(r.expires_in ?? 21600);
      } else if (acc.channel === 'shopee') {
        const path = '/api/v2/auth/access_token/get';
        const ts = Math.floor(Date.now() / 1000);
        const sign = createHmac('sha256', String(app.partner_key)).update(`${app.partner_id}${path}${ts}`).digest('hex');
        const url = `${app.host}${path}?partner_id=${app.partner_id}&timestamp=${ts}&sign=${sign}`;
        const r = await this.httpPost(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ refresh_token: acc.refresh_token, shop_id: Number(acc.external_id), partner_id: Number(app.partner_id) }) });
        if (r.error) throw new Error(`Shopee: ${r.error} ${r.message ?? ''}`);
        access = r.access_token; refresh = r.refresh_token; expiresIn = Number(r.expire_in ?? 14400);
      } else if (acc.channel === 'tiktok') {
        if (!app.app_secret) throw new Error('O Checkout ainda não é o responsável pelos tokens do TikTok. Use "Assumir tokens TikTok" em Conexões.');
        const t = await refreshTokens(app, acc.refresh_token, (u, i) => this.httpPost(u, i));
        access = t.accessToken; refresh = t.refreshToken; expiresIn = t.expiresAt + 300 - Math.floor(Date.now() / 1000);
      } else throw new Error(`Renovação de token não suportada para ${acc.channel}.`);
      if (!access || !refresh) throw new Error('Resposta sem access_token/refresh_token.');
    } catch (e: any) {
      this.db.prepare('UPDATE channel_accounts SET last_error = ?, updated_at = ? WHERE id = ?').run(String(e?.message ?? e).slice(0, 300), new Date().toISOString(), acc.id);
      this.log(acc.channel, acc.name, 'checkout', 'refresh', false, String(e?.message ?? e));
      throw e;
    }
    // Grava o token novo ANTES de devolver (o antigo já não vale mais).
    const exp = Math.floor(Date.now() / 1000) + expiresIn - 300;
    this.db.prepare('UPDATE channel_accounts SET access_token = ?, refresh_token = ?, expires_at = ?, last_error = NULL, updated_at = ? WHERE id = ?')
      .run(access, refresh, exp, new Date().toISOString(), acc.id);
    this.log(acc.channel, acc.name, 'checkout', 'refresh', true);
    return this.account(acc.channel, acc.name)!;
  }

  // ------------------------------------------------------------ importar / devolver (conectores do Claude)
  upsertApp(channel: Channel, config: Record<string, unknown>) {
    this.db.prepare('INSERT INTO channel_apps(channel, config, updated_at) VALUES (?,?,?) ON CONFLICT(channel) DO UPDATE SET config = excluded.config, updated_at = excluded.updated_at')
      .run(channel, JSON.stringify(config), new Date().toISOString());
  }
  upsertAccount(channel: Channel, name: string, a: { externalId: string; accessToken?: string | null; refreshToken?: string | null; expiresAt?: number }) {
    this.db.prepare(`INSERT INTO channel_accounts(channel, name, external_id, access_token, refresh_token, expires_at, updated_at) VALUES (?,?,?,?,?,?,?)
                     ON CONFLICT(channel, name) DO UPDATE SET external_id = excluded.external_id, access_token = excluded.access_token, refresh_token = excluded.refresh_token, expires_at = excluded.expires_at, updated_at = excluded.updated_at`)
      .run(channel, name, a.externalId, a.accessToken ?? null, a.refreshToken ?? null, a.expiresAt ?? 0, new Date().toISOString());
  }

  /** Copia app + tokens dos arquivos dos conectores para o cofre local. Não renova nada. */
  importFromConnectors(paths = CONNECTOR_PATHS) {
    const done: string[] = [];
    const ml = paths.mercadolivre;
    if (existsSync(join(ml.dir, ml.config)) && existsSync(join(ml.dir, ml.tokens))) {
      const cfg = JSON.parse(readFileSync(join(ml.dir, ml.config), 'utf8'));
      this.upsertApp('mercadolivre', { client_id: cfg.client_id, client_secret: cfg.client_secret, redirect_uri: cfg.redirect_uri });
      for (const [name, c] of Object.entries<any>(JSON.parse(readFileSync(join(ml.dir, ml.tokens), 'utf8'))))
        { this.upsertAccount('mercadolivre', name, { externalId: String(c.user_id), accessToken: c.access_token, refreshToken: c.refresh_token, expiresAt: Number(c.expira_em ?? 0) }); done.push(`mercadolivre:${name}`); }
    }
    const sp = paths.shopee;
    if (existsSync(join(sp.dir, sp.config)) && existsSync(join(sp.dir, sp.tokens))) {
      const cfg = JSON.parse(readFileSync(join(sp.dir, sp.config), 'utf8'));
      this.upsertApp('shopee', { partner_id: cfg.partner_id, partner_key: cfg.partner_key, host: cfg.host, redirect_url: cfg.redirect_url });
      for (const [name, c] of Object.entries<any>(JSON.parse(readFileSync(join(sp.dir, sp.tokens), 'utf8'))))
        { this.upsertAccount('shopee', name, { externalId: String(c.shop_id), accessToken: c.access_token, refreshToken: c.refresh_token, expiresAt: Number(c.expira_em ?? 0) }); done.push(`shopee:${name}`); }
    }
    // Amazon: refresh token não muda (LWA) e fica no cofre do Windows; o sistema pede o access token ao cliente local.
    const az = paths.amazon;
    if (existsSync(join(az.dir, az.config)) && existsSync(join(az.dir, az.tokens))) {
      const cfg = JSON.parse(readFileSync(join(az.dir, az.config), 'utf8'));
      this.upsertApp('amazon', { marketplace_id: cfg.marketplace_id, endpoint: cfg.endpoint, via: 'amz_client' });
      for (const [name, c] of Object.entries<any>(JSON.parse(readFileSync(join(az.dir, az.tokens), 'utf8'))))
        { this.upsertAccount('amazon', name, { externalId: String(c.seller_id ?? ''), accessToken: null, refreshToken: null, expiresAt: 0 }); done.push(`amazon:${name}`); }
    }
    this.log(null, null, 'checkout', 'import', true, done.join(','));
    return done;
  }

  // ------------------------------------------------------------ TikTok Shop (Checkout dono do token, como ML/Shopee)
  // Uma linha em channel_accounts por CONTA (seller): é ela que tem o token. As lojas da conta (shop_cipher) ficam
  // no app 'tiktok' (channel_apps.config.shops[conta]) porque uma conta pode ter várias lojas com o mesmo token.
  tiktokOwned() { return !!this.app('tiktok')?.app_secret; }
  // Cada conta pode ter o SEU app (channel_apps.config.apps[conta]); sem app próprio, usa o app principal (raiz do config).
  // Token só vale com o app que o gerou: trocar de app exige autorizar de novo. Por isso a chave nova fica em
  // `pendentes[conta]` até a autorização dar certo, e só então entra em uso junto com o token (saveTikTokAccount).
  tiktokApp(conta: string): TikTokApp | null {
    const cfg = this.app('tiktok'); if (!cfg) return null;
    return cfg.apps?.[conta.toLowerCase()] ?? cfg;
  }
  tiktokHasOwnApp(conta: string) { return !!this.app('tiktok')?.apps?.[conta.toLowerCase()]; }
  /** App escolhido para a próxima autorização da conta: null = app principal. Vale 24 h. */
  setPendingTikTokApp(conta: string, app: TikTokApp | null) {
    const cfg = this.app('tiktok') ?? {};
    this.upsertApp('tiktok', { ...cfg, pendentes: { ...(cfg.pendentes ?? {}), [conta.toLowerCase()]: { app, ate: Date.now() + 86400_000 } } });
  }
  /** App que vai trocar o código da conta: o pendente (se houver), senão o que ela já usa. */
  tiktokAppToAuthorize(conta: string): { app: TikTokApp | null; own: TikTokApp | null } {
    const cfg = this.app('tiktok'); const k = conta.toLowerCase(); const p = cfg?.pendentes?.[k];
    const own = p && p.ate > Date.now() ? p.app : cfg?.apps?.[k] ?? null;
    return { app: own ?? cfg, own };
  }
  tiktokShops(conta: string): TikTokShop[] {
    const shops = this.app('tiktok')?.shops ?? {};
    const k = Object.keys(shops).find(x => x.toLowerCase() === conta.toLowerCase());
    return k ? shops[k] : [];
  }
  setTikTokShops(conta: string, shops: TikTokShop[]) {
    const app = this.app('tiktok') ?? {};
    const all = { ...(app.shops ?? {}) }; for (const k of Object.keys(all)) if (k.toLowerCase() === conta.toLowerCase()) delete all[k];
    all[conta] = shops.map(s => ({ id: String(s.id), name: String(s.name ?? ''), region: String(s.region ?? ''), cipher: String(s.cipher ?? ''), ...(s.code ? { code: String(s.code) } : {}) }));
    this.upsertApp('tiktok', { ...app, shops: all });
  }
  /** Grava (ou troca) a conta TikTok com tokens novos, vindos de uma autorização feita pelo Checkout. */
  saveTikTokAccount(conta: string, t: TikTokTokens, own: TikTokApp | null = this.app('tiktok')?.apps?.[conta.toLowerCase()] ?? null) {
    const cfg = this.app('tiktok') ?? {}; const k = conta.toLowerCase();
    const apps = { ...(cfg.apps ?? {}) }; const pendentes = { ...(cfg.pendentes ?? {}) };
    if (own) apps[k] = own; else delete apps[k];
    delete pendentes[k];
    this.db.exec('BEGIN IMMEDIATE'); // app e token entram juntos: um sem o outro não funciona
    try {
      this.upsertApp('tiktok', { ...cfg, apps, pendentes });
      this.upsertAccount('tiktok', conta, { externalId: t.sellerName || t.openId, accessToken: t.accessToken, refreshToken: t.refreshToken, expiresAt: t.expiresAt });
      this.db.prepare("UPDATE channel_accounts SET last_error = NULL, labels_enabled = 0 WHERE channel = 'tiktok' AND lower(name) = lower(?)").run(conta);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    this.log('tiktok', conta, 'checkout', 'oauth', true);
    return this.account('tiktok', conta)!;
  }

  // ------------------------------------------------------------ Shein (um app por loja; pode repetir o mesmo app)
  // channel_apps.shein = { apps: { conta: { appid, app_secret, openKeyId } }, pendentes: { conta: { app, state, ate } } }.
  // access_token da conta = secretKey da loja (permanente). external_id = supplierId.
  sheinApp(conta: string): (SheinApp & { openKeyId: string }) | null { return this.app('shein')?.apps?.[conta.toLowerCase()] ?? null; }
  /** App escolhido para a autorização em andamento (vale 1 h). */
  setPendingSheinApp(conta: string, app: SheinApp, state: string) {
    const cfg = this.app('shein') ?? {};
    this.upsertApp('shein', { ...cfg, pendentes: { ...(cfg.pendentes ?? {}), [conta]: { app, state, ate: Date.now() + 3600_000 } } });
  }
  /** Usa (e apaga) a autorização pendente, achada pelo state da volta ou pelo nome da conta. */
  takePendingShein(by: { state?: string | null; conta?: string }): { conta: string; app: SheinApp; state: string } | null {
    const cfg = this.app('shein'); const pend = { ...(cfg?.pendentes ?? {}) } as Record<string, { app: SheinApp; state: string; ate: number }>;
    const conta = Object.keys(pend).find(k => (!by.conta || k === by.conta) && (!by.state || pend[k].state === by.state) && pend[k].ate > Date.now());
    if (!conta || (!by.state && !by.conta)) return null;
    const { app, state } = pend[conta]; delete pend[conta];
    this.upsertApp('shein', { ...cfg, pendentes: pend });
    return { conta, app, state };
  }
  /**
   * Grava a loja autorizada. Autorizar de novo a mesma loja no mesmo app troca a chave e mata a anterior: por isso, se ela já
   * está conectada com outro nome, a chave nova vai para a conta que já existe.
   */
  saveSheinAccount(conta: string, app: SheinApp, k: SheinKeys): { acc: Account; renovada: string | null; duplicada: string | null } {
    const atual = this.account('shein', conta);
    if (atual && atual.external_id !== k.supplierId) throw new Error(`O nome "${conta}" já é de outra loja Shein. Conecte de novo com outro nome.`);
    const outras = this.accounts('shein').filter(a => a.external_id === k.supplierId && a.name !== conta);
    const mesmoApp = atual ? undefined : outras.find(a => this.sheinApp(a.name)?.openKeyId === k.openKeyId);
    const nome = mesmoApp?.name ?? conta;
    const duplicada = mesmoApp ? null : outras.find(a => a.sync_enabled && !a.disconnected_at)?.name ?? null;
    const cfg = this.app('shein') ?? {};
    this.db.exec('BEGIN IMMEDIATE'); // app e chave entram juntos: um sem o outro não funciona
    try {
      this.upsertApp('shein', { ...cfg, apps: { ...(cfg.apps ?? {}), [nome]: { ...app, openKeyId: k.openKeyId } } });
      this.upsertAccount('shein', nome, { externalId: k.supplierId, accessToken: k.secretKey });
      this.db.prepare("UPDATE channel_accounts SET last_error = NULL WHERE channel = 'shein' AND name = ?").run(nome);
      if (duplicada) this.db.prepare("UPDATE channel_accounts SET sync_enabled = 0 WHERE channel = 'shein' AND name = ?").run(nome);
      this.db.exec('COMMIT');
    } catch (e) { this.db.exec('ROLLBACK'); throw e; }
    this.log('shein', nome, 'checkout', 'oauth', true);
    return { acc: this.account('shein', nome)!, renovada: mesmoApp ? nome : null, duplicada };
  }

  /**
   * Assumir os tokens do TikTok: copia app (com app_secret), contas (tokens) e lojas de C:\tiktok-mcp para o cofre
   * e marca no config.json do conector que ele deve pedir o token ao Checkout. Faz backup antes. Não renova nada.
   */
  assumeTikTok(paths = CONNECTOR_PATHS) {
    if (this.tiktokOwned()) throw new Error('O Checkout já é o responsável pelos tokens do TikTok. Assumir de novo poria tokens antigos por cima dos novos.');
    const tk = paths.tiktok; const cfgFile = join(tk.dir, tk.config); const lojasFile = join(tk.dir, tk.tokens);
    if (!existsSync(cfgFile)) throw new Error(`Conector do TikTok sem config.json (${cfgFile}). Rode autorizar.py em ${tk.dir} primeiro.`);
    const cfg = JSON.parse(readFileSync(cfgFile, 'utf8'));
    if (!cfg.app_key || !cfg.app_secret || String(cfg.app_secret).includes('COLE_')) throw new Error('config.json do TikTok sem app_key/app_secret.');
    const d = existsSync(lojasFile) ? JSON.parse(readFileSync(lojasFile, 'utf8')) : { contas: {}, lojas: {} };
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const bdir = join(tk.dir, `backup-antes-checkout-${stamp}`); mkdirSync(bdir, { recursive: true });
    for (const f of [tk.config, tk.tokens, tk.client]) if (existsSync(join(tk.dir, f))) writeFileSync(join(bdir, f), readFileSync(join(tk.dir, f)));
    const { app_key, app_secret, auth_host, api_host, service_id, link_autorizacao, authorize_url } = cfg;
    this.upsertApp('tiktok', { app_key, app_secret, auth_host, api_host, service_id, link_autorizacao, authorize_url, shops: {} });
    // Remove linhas antigas do "espelho" (sem token)
    this.db.prepare("DELETE FROM channel_accounts WHERE channel = 'tiktok' AND refresh_token IS NULL").run();
    const done: string[] = [];
    const apps: Record<string, TikTokApp> = {}; // apps próprios que vieram do conector (contas[x].app)
    for (const [conta, c] of Object.entries<any>(d.contas ?? {})) if (c.app?.app_key && c.app?.app_secret) apps[conta.toLowerCase()] = c.app;
    this.upsertApp('tiktok', { ...this.app('tiktok'), apps });
    for (const [conta, c] of Object.entries<any>(d.contas ?? {})) {
      if (!c.refresh_token) continue;
      this.upsertAccount('tiktok', conta, { externalId: String(c.seller_name || c.open_id || ''), accessToken: c.access_token, refreshToken: c.refresh_token, expiresAt: Number(c.access_expira_em ?? 0) });
      const shops = Object.values<any>(d.lojas ?? {}).filter(l => String(l.conta).toLowerCase() === conta.toLowerCase())
        .map(l => ({ id: String(l.shop_id ?? ''), name: String(l.nome_tiktok ?? ''), region: String(l.regiao ?? ''), cipher: String(l.shop_cipher ?? '') }));
      this.setTikTokShops(conta, shops);
      done.push(`tiktok:${conta}`);
    }
    this.db.prepare("UPDATE channel_accounts SET labels_enabled = 0 WHERE channel = 'tiktok'").run();
    cfg.token_pelo_checkout = this.brokerFile();
    writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));
    this.log('tiktok', null, 'checkout', 'assumir', true, done.join(','));
    return { imported: done, backup: bdir };
  }

  /** Desfazer: devolve tokens e lojas atuais ao conector, que volta a renovar sozinho. */
  releaseTikTok(paths = CONNECTOR_PATHS) {
    const tk = paths.tiktok; const cfgFile = join(tk.dir, tk.config); const lojasFile = join(tk.dir, tk.tokens);
    const d = existsSync(lojasFile) ? JSON.parse(readFileSync(lojasFile, 'utf8')) : { contas: {}, lojas: {} };
    d.contas ??= {}; d.lojas ??= {};
    const out: string[] = [];
    for (const a of this.accounts('tiktok')) {
      if (!a.refresh_token) continue;
      d.contas[a.name] = { ...(d.contas[a.name] ?? {}), access_token: a.access_token, refresh_token: a.refresh_token, access_expira_em: a.expires_at };
      if (this.tiktokHasOwnApp(a.name)) d.contas[a.name].app = this.tiktokApp(a.name); else delete d.contas[a.name].app;
      const shops = this.tiktokShops(a.name);
      for (const s of shops) {
        const key = Object.keys(d.lojas).find(k => String(d.lojas[k].shop_id) === s.id) ?? (shops.length === 1 ? a.name : `${a.name}-${(s.region || s.id).toLowerCase()}`);
        d.lojas[key] = { ...(d.lojas[key] ?? {}), conta: a.name, shop_id: s.id, shop_cipher: s.cipher, nome_tiktok: s.name, regiao: s.region };
      }
      out.push(`tiktok:${a.name}`);
    }
    writeFileSync(lojasFile, JSON.stringify(d, null, 2));
    if (existsSync(cfgFile)) { const cfg = JSON.parse(readFileSync(cfgFile, 'utf8')); delete cfg.token_pelo_checkout; writeFileSync(cfgFile, JSON.stringify(cfg, null, 2)); }
    const app = this.app('tiktok'); if (app) { delete app.app_secret; delete app.apps; delete app.pendentes; this.upsertApp('tiktok', app); }
    this.log('tiktok', null, 'checkout', 'devolver', true, out.join(','));
    return out;
  }

  /** Desfazer: devolve os tokens atuais aos arquivos dos conectores (para eles voltarem a renovar sozinhos). */
  /** Este sistema já renovou esta conta com sucesso? (só então o token dele é o vivo) */
  refreshedByEzoo(channel: Channel, name: string) {
    return !!this.db.prepare("SELECT 1 FROM broker_log WHERE channel = ? AND lower(account) = lower(?) AND client = 'ezoo' AND action = 'refresh' AND ok = 1 LIMIT 1").get(channel, name);
  }

  exportToConnectors(paths = CONNECTOR_PATHS) {
    const out: string[] = [];
    const skipped: string[] = [];
    for (const ch of ['mercadolivre', 'shopee'] as const) {
      const p = paths[ch]; const file = join(p.dir, p.tokens);
      if (!existsSync(file)) continue;
      const cur = JSON.parse(readFileSync(file, 'utf8'));
      for (const a of this.accounts(ch)) {
        // Nunca sobrescreve o arquivo com um token que pode estar morto (conta com erro ou nunca renovada por este sistema)
        if (a.last_error || !this.refreshedByEzoo(ch, a.name)) { skipped.push(`${ch}:${a.name}`); continue; }
        const k = Object.keys(cur).find(x => x.toLowerCase() === a.name.toLowerCase()) ?? a.name;
        cur[k] = { ...(cur[k] ?? {}), access_token: a.access_token, refresh_token: a.refresh_token, expira_em: a.expires_at, ...(ch === 'mercadolivre' ? { user_id: Number(a.external_id) } : { shop_id: Number(a.external_id) }) };
        out.push(`${ch}:${a.name}`);
      }
      writeFileSync(file, JSON.stringify(cur, null, 2));
    }
    this.log(null, null, 'checkout', 'export', true, `${out.join(',')} | mantidos: ${skipped.join(',')}`);
    return { exported: out, skipped };
  }
}
