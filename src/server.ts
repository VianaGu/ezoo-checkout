import { createServer } from 'node:http';
import { allowedShops, assertOrderAllowed, assertPackageAllowed } from './domain/shop-access.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { readFileSync, existsSync, statSync, writeFileSync } from 'node:fs';
import { join, extname, normalize } from 'node:path';
import { hostname, networkInterfaces } from 'node:os';
import { config, ROOT, isCloudSyncedPath } from './config.ts';
import { openDb } from './db.ts';
import type { DB } from './db.ts';
import { AppError, requireRole } from './domain/errors.ts';
import type { Actor } from './domain/errors.ts';
import { login, logout, actorFromToken } from './domain/auth.ts';
import * as co from './domain/checkout.ts';
import * as pr from './domain/printing.ts';
import * as push from './domain/pushes.ts';
import * as ad from './domain/admin.ts';
import { runSync } from './domain/sync.ts';
import { MockOrderProvider } from './providers/mock.ts';
import { UpSellerProvider } from './providers/upseller.ts';
import type { OrderProvider } from './providers/types.ts';
import { seed, seedOrders, DEMO_ORDERS } from './seed.ts';
import { TokenBroker, CONNECTOR_PATHS } from './channels/broker.ts';
import type { Channel } from './channels/broker.ts';
import { completeOAuth, oauthConfigView, saveOAuthConfig, startOAuth } from './channels/oauth.ts';
import { activate, deactivate, isOwner, isPatched, targets } from './channels/owner.ts';
import { MarketplacesProvider } from './providers/marketplaces.ts';
import { TikTokChannel } from './providers/tiktok.ts';
import { exchangeCode, authorizationLink, tiktokAppFromForm } from './channels/tiktok-api.ts';
import type { TikTokApp } from './channels/tiktok-api.ts';
import { SheinChannel } from './providers/shein.ts';
import { sheinAppFromForm, sheinAuthLink, sheinExchange, sheinTempToken } from './channels/shein-api.ts';
import type { SheinApp } from './channels/shein-api.ts';
import * as ov from './domain/orders-view.ts';
import { UpSellerApi, importUpSellerCatalog } from './channels/upseller-api.ts';
import { simplifyName } from './domain/short-name.ts';
import { importUpSellerMappings } from './domain/upseller-mappings.ts';
import { importKitsAndCodes } from './domain/upseller-kits-codes.ts';
import type { UpMapRow } from './domain/upseller-mappings.ts';
import { randomBytes } from 'node:crypto';

// Importação dos vínculos do UpSeller: o navegador do usuário (página do UpSeller) envia direto para cá.
// Protegido por chave temporária (30 min), gerada por um administrador logado.
const UP_ORIGIN = 'https://app.upseller.com';
let importKey: { key: string; exp: number; userId: number } | null = null;
let importRows: UpMapRow[] = [];
import { loadPages, renderLabelDocument } from './domain/label-template.ts';
import { qzCertificate, qzSign } from './domain/qz.ts';
import * as nfe from './nfe/emissao.ts';
import { deliverMarketplace, marketplaceDelivery, requestMarketplaceDelivery, sendWaitingShopee, confirmarEntregas } from './nfe/marketplace.ts';
import { processAutomaticInvoices } from './nfe/automatico.ts';
import { emitindoAgora } from './nfe/emitindo.ts';
import { organizarEnvios } from './domain/organizar.ts';
import { blingView, conectarBling, ligarLoja, linkBling, testarBling } from './nfe/bling.ts';
import { importarNotas } from './nfe/importar.ts';
import { importarPlanilha, resumoExternas } from './nfe/externas.ts';
import * as manual from './nfe/manual.ts';
import { sugestaoIntermediador } from './nfe/intermediador.ts';
import * as ar from './domain/autoreply.ts';
import { MarketplaceMessages } from './providers/messages.ts';
import * as old from './domain/old-orders.ts';
import * as sl from './domain/saved-labels.ts';

// Resposta automática: uma fonte de mensagens por provedor (guarda o cache de devoluções da Shopee)
const messageSources = new WeakMap<object, MarketplaceMessages>();
function messagesFor(state: AppState): MarketplaceMessages | null {
  if (state.mode !== 'marketplaces' || !(state.provider instanceof MarketplacesProvider)) return null;
  let m = messageSources.get(state.provider);
  if (!m) { m = new MarketplaceMessages(state.broker, state.provider.ml, state.provider.sp); messageSources.set(state.provider, m); }
  return m;
}

const VERSION = '0.2.0';
export type Mode = 'demo' | 'marketplaces';
export type AppState = { db: DB; provider: OrderProvider; broker: TokenBroker; mode: Mode; switchMode?: (m: Mode) => void };
type Ctx = { db: DB; provider: OrderProvider; state: AppState; req: IncomingMessage; res: ServerResponse; params: Record<string, string>; query: URLSearchParams; body: any; actor: (Actor & any) | null; token?: string };
type Handler = (c: Ctx) => unknown | Promise<unknown>;
type Route = { method: string; re: RegExp; keys: string[]; auth: boolean; h: Handler };

const routes: Route[] = [];
function route(method: string, path: string, h: Handler, auth = true) {
  const keys: string[] = [];
  const re = new RegExp('^' + path.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, auth, h });
}
const OPTS = () => ({ idleMinutes: config.checkoutIdleMinutes, dataDir: config.dataDir });
const me = (c: Ctx) => c.actor as Actor;
const navegador = (v: unknown) => { const s = String(v ?? '').slice(0, 60); if (!s) throw new AppError('DADOS', 'Atualize a página (F5) e tente de novo.', 400); return s; };
const id = (c: Ctx, k = 'id') => { const n = Number(c.params[k]); if (!Number.isInteger(n) || n <= 0) throw new AppError('ID', 'Identificador inválido.', 400); return n; };

// ---------------------------------------------------------------- rotas
const lanUrls = () => Object.values(networkInterfaces()).flat().filter(i => i && i.family === 'IPv4' && !i.internal).map(i => `http://${i!.address}:${config.port}`);
route('GET', '/api/health', c => ({ ok: true, version: VERSION, mode: c.state.mode, provider: c.provider.name, readEnabled: c.provider.readEnabled, lanUrls: lanUrls(),
  sourceOnline: c.provider instanceof MockOrderProvider ? !c.provider.isOffline() : null, time: new Date().toISOString() }), false);
route('GET', '/api/stations/public', c => c.db.prepare('SELECT id, name FROM stations WHERE active = 1 ORDER BY name').all(), false);
route('POST', '/api/auth/login', c => {
  const r = login(c.db, c.body.username, c.body.password, c.body.stationId ? Number(c.body.stationId) : null, config.loginHours);
  c.res.setHeader('Set-Cookie', `ezoo_sess=${r.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${config.loginHours * 3600}`);
  return { ok: true, expiresAt: r.expiresAt };
}, false);
route('POST', '/api/auth/logout', c => { if (c.token) logout(c.db, c.token); c.res.setHeader('Set-Cookie', 'ezoo_sess=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0'); return { ok: true }; }, false);
route('GET', '/api/me', c => {
  const a = c.actor; const st = a.stationId ? c.db.prepare('SELECT * FROM stations WHERE id = ?').get(a.stationId) : null;
  return { userId: a.userId, name: a.name, username: a.username, role: a.role, station: st, warehouse: a.warehouseName, enviaImpressoes: true };
});

route('GET', '/api/orders', c => ad.listOrders(c.db, { actor: me(c), search: c.query.get('q') ?? undefined, status: c.query.get('status') ?? undefined }));
route('POST', '/api/sync', async c => {
  const result = await runSync(c.db, c.provider, me(c).userId, { force: true });
  const automatic = c.state.mode === 'marketplaces' && c.provider instanceof MarketplacesProvider
    ? await processAutomaticInvoices(c.db, c.state.broker, c.provider, config.dataDir) : null;
  return { ...result, automatic };
});

route('POST', '/api/checkouts/start', c => co.startCheckout(c.db, me(c), { code: c.body.code, packageId: c.body.packageId ? Number(c.body.packageId) : undefined }, OPTS()));
route('GET', '/api/checkouts/current', c => {
  co.expireStaleSessions(c.db, OPTS());
  const s = c.db.prepare("SELECT id FROM checkout_sessions WHERE status = 'ativa' AND user_id = ? AND station_id IS ? ORDER BY id DESC LIMIT 1").get(me(c).userId, me(c).stationId) as any;
  return s ? co.sessionView(c.db, s.id) : null;
});
route('GET', '/api/checkouts/:id', c => co.sessionView(c.db, id(c)));
route('POST', '/api/checkouts/:id/scan', c => co.scanCode(c.db, me(c), id(c), { code: c.body.code, clientEventId: c.body.clientEventId }, OPTS()));
route('POST', '/api/checkouts/:id/finalize', c => co.finalizeCheckout(c.db, c.provider, me(c), id(c), OPTS()));
route('POST', '/api/checkouts/:id/abort', c => co.abortCheckout(c.db, me(c), id(c), String(c.body.reason ?? '')));
route('POST', '/api/checkouts/:id/exception', c => co.requestException(c.db, me(c), id(c), String(c.body.type ?? 'outro'), String(c.body.reason ?? '')));
route('POST', '/api/exceptions/:id/resolve', c => co.resolveException(c.db, me(c), id(c), c.body.action === 'bloquear' ? 'bloquear' : 'reconferir', String(c.body.justification ?? '')));
route('POST', '/api/packages/:id/reopen', c => { assertPackageAllowed(c.db, me(c), id(c)); return co.reopenPackage(c.db, me(c), id(c), String(c.body.justification ?? '')); });
route('POST', '/api/packages/:id/reprint', c => pr.reprintPackage(c.db, me(c), id(c), String(c.body.reason ?? ''), config.dataDir, c.provider));
route('POST', '/api/packages/:id/print', c => pr.printFromList(c.db, me(c), id(c), config.dataDir, c.provider, c.body.reason ? String(c.body.reason) : undefined));
route('POST', '/api/print-jobs/:id/printed', c => pr.confirmBrowserPrint(c.db, me(c), id(c)));
route('POST', '/api/print-batches', c => {
  const ids = (Array.isArray(c.body.packageIds) ? c.body.packageIds : []).map(Number).filter((n: number) => Number.isInteger(n) && n > 0).slice(0, 500);
  if (!ids.length) throw new AppError('DADOS', 'Selecione ao menos um pedido.', 400);
  return pr.printPackagesBatch(c.db, me(c), ids, config.dataDir, c.provider, c.body.reason ? String(c.body.reason) : undefined);
});
route('POST', '/api/print-batches/:id/printed', c => pr.confirmBatchPrinted(c.db, me(c), id(c)));
// Qualquer computador manda imprimir em outra bancada; a janela aberta lá busca, imprime e responde
route('GET', '/api/print-pushes/stations', c => push.listPushStations(c.db, navegador(c.query.get('nav'))));
route('POST', '/api/print-pushes', c => {
  const ids = (Array.isArray(c.body.packageIds) ? c.body.packageIds : []).map(Number).filter((n: number) => Number.isInteger(n) && n > 0).slice(0, 50);
  if (!ids.length) throw new AppError('DADOS', 'Selecione ao menos um pedido.', 400);
  return push.pushToStation(c.db, me(c), Number(c.body.stationId), ids, navegador(c.body.nav), config.dataDir, c.provider, c.body.reason ? String(c.body.reason) : undefined);
});
route('POST', '/api/print-pushes/status', c => push.pushStatus(c.db, (Array.isArray(c.body.ids) ? c.body.ids : []).map(Number).slice(0, 500)));
route('POST', '/api/print-pushes/next', c => push.claimPush(c.db, me(c), navegador(c.body.nav), String(c.body.printer ?? '')));
route('POST', '/api/print-pushes/:id/done', c => push.finishPush(c.db, me(c), id(c), c.body.ok === true, String(c.body.error ?? '')));
const labelDoc = (c: Ctx, jobIds: number[], stationId: number | null) => {
  const st = stationId ? c.db.prepare('SELECT label_orientation, label_layout, label_layout_shopee, label_layout_tiktok FROM stations WHERE id = ?').get(stationId) as any : null;
  const pages = loadPages(c.db, jobIds);
  if (!pages.length) throw new AppError('NAO_ENCONTRADO', 'Nenhuma etiqueta para imprimir neste lote.', 404);
  return raw(c.res, 200, 'text/html; charset=utf-8', renderLabelDocument(pages, { orientation: st?.label_orientation, layout: st?.label_layout, layoutShopee: st?.label_layout_shopee, layoutTiktok: st?.label_layout_tiktok, autoPrint: c.query.get('print') === '1' }));
};
route('GET', '/api/print-batches/:id/document', c => {
  const b = c.db.prepare('SELECT * FROM print_batches WHERE id = ?').get(id(c)) as any;
  if (!b) throw new AppError('NAO_ENCONTRADO', 'Lote não encontrado.', 404);
  const jobs = (c.db.prepare("SELECT id FROM print_jobs WHERE batch_id = ? AND status <> 'falhou' ORDER BY batch_seq").all(b.id) as any[]).map(j => j.id);
  return labelDoc(c, jobs, b.station_id ?? me(c).stationId);
});
route('GET', '/api/print-jobs/:id/file', c => {
  const j = c.db.prepare('SELECT label_file, label_source FROM print_jobs WHERE id = ?').get(id(c)) as any;
  if (!j?.label_file || !existsSync(j.label_file)) throw new AppError('ETIQUETA_EXPIRADA', 'Arquivo da etiqueta não existe mais (retenção). Reimprima.', 410);
  return raw(c.res, 200, j.label_file.endsWith('.pdf') ? 'application/pdf' : 'text/plain; charset=utf-8', readFileSync(j.label_file));
});
route('POST', '/api/print-jobs/:id/retry', c => pr.retryPrintJob(c.db, me(c), id(c), config.dataDir, c.provider));
// Estação: script de configuração (atalho + QZ Tray) baixado direto do servidor, já com o endereço dele
const ESTACAO_PS1 = join(ROOT, 'estacao', 'configurar-estacao.ps1');
route('GET', '/api/estacao/configurar-estacao.ps1', c => raw(c.res, 200, 'text/plain; charset=utf-8', readFileSync(ESTACAO_PS1)), false);
route('GET', '/api/estacao/configurar-estacao.cmd', c => {
  const host = String(c.req.headers.host ?? '').replace(/[^\w.:\-\[\]]/g, '');
  if (!host || /^(localhost|127\.|\[::1\])/.test(host)) throw new AppError('ESTACAO_HOST', 'Abra este link pela estação, usando o IP do servidor (ex.: http://192.168.1.101:3000/api/estacao/configurar-estacao.cmd).', 400);
  const url = `http://${host}`;
  const cmd = ['@echo off', 'rem Configura este PC como estacao do Checkout. Servidor: ' + url,
    `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$f=Join-Path $env:TEMP 'configurar-estacao.ps1'; Invoke-WebRequest -UseBasicParsing '${url}/api/estacao/configurar-estacao.ps1' -OutFile $f; & $f -Servidor '${url}'"`, ''].join('\r\n');
  c.res.setHeader('Content-Disposition', 'attachment; filename="Configurar-estacao.cmd"');
  return raw(c.res, 200, 'application/octet-stream', cmd);
}, false);
// Servidor: .cmd que roda o configurar-servidor.ps1 da pasta do programa. Só administrador, mas baixa em qualquer PC
// (liberado pelo dono em 23/12/2026). A proteção fica no arquivo: fora do servidor ele avisa e só segue com confirmação,
// porque configurar uma estação como servidor criaria um segundo Checkout, com banco separado.
export function serverSetupCmd(ps1: string, serverName: string, stationUrl: string): string {
  const q = (s: string) => `'${s.replace(/['‘’]/g, "$&$&")}'`;
  const script = `$p=${q(ps1)};$s=${q(serverName)}
$f=@($p,(Join-Path $env:LOCALAPPDATA 'Programs\\Checkout\\configurar-servidor.ps1'))|Where-Object{Test-Path -LiteralPath $_}|Select-Object -First 1
if([Net.Dns]::GetHostName() -ne $s){
Write-Host "ATENCAO: este PC nao e o servidor atual ($s)." -ForegroundColor Yellow
Write-Host ('Se ele e uma estacao, use o Configurar estacao: '+${q(stationUrl)})
if(-not $f){Write-Host 'O programa do Checkout nao esta instalado aqui. Para fazer deste PC um servidor, rode antes o instalador do Checkout.';[void](Read-Host 'Enter para fechar');exit 1}
Write-Host 'Se continuar, este PC vira OUTRO servidor, com banco separado (nao usa os pedidos do atual).'
if((Read-Host 'Para continuar, digite SERVIDOR (ou Enter para sair)') -ne 'SERVIDOR'){exit 1}
}
if(-not $f){Write-Host 'Nao achei o configurar-servidor.ps1. Reinstale com o instalador do Checkout.' -ForegroundColor Red;[void](Read-Host 'Enter para fechar');exit 1}
& $f`;
  // caminho com acento (ex.: "Área de Trabalho") quebra no .cmd: vai em -EncodedCommand (UTF-16, base64)
  const enc = Buffer.from(script, 'utf16le').toString('base64');
  return ['@echo off', 'rem Configura o SERVIDOR do Checkout (roda o configurar-servidor.ps1 da pasta do programa).',
    `powershell.exe -NoProfile -ExecutionPolicy Bypass -EncodedCommand ${enc}`, ''].join('\r\n');
}
route('GET', '/api/servidor/configurar-servidor.cmd', c => {
  requireRole(me(c), 'administrador');
  const ps1 = join(ROOT, 'configurar-servidor.ps1');
  if (!existsSync(ps1)) throw new AppError('SEM_CONFIGURADOR', 'O configurar-servidor.ps1 não está na pasta do programa. Reinstale com o instalador novo.', 404);
  const cmd = serverSetupCmd(ps1, hostname(), `${lanUrls()[0] ?? 'http://IP-DO-SERVIDOR:' + config.port}/api/estacao/configurar-estacao.cmd`);
  c.res.setHeader('Content-Disposition', 'attachment; filename="Configurar-servidor.cmd"');
  return raw(c.res, 200, 'application/octet-stream', cmd);
});
// QZ Tray: certificado público (sem login, o QZ busca antes de conectar) e assinatura (só com login)
route('GET', '/api/qz/certificate', c => { const pem = qzCertificate(config.dataDir); if (!pem) throw new AppError('QZ_SEM_CERTIFICADO', 'Certificado do QZ Tray não configurado.', 404); return raw(c.res, 200, 'text/plain; charset=utf-8', pem); }, false);
route('POST', '/api/qz/sign', c => { me(c); return raw(c.res, 200, 'text/plain; charset=utf-8', qzSign(config.dataDir, String(c.body.request ?? ''))); });
route('GET', '/api/print-jobs/:id/label', c => {
  const j = c.db.prepare('SELECT station_id FROM print_jobs WHERE id = ?').get(id(c)) as any;
  if (!j) throw new AppError('NAO_ENCONTRADO', 'Etiqueta não encontrada.', 404);
  if (c.query.get('format') === 'zpl') { const d = pr.labelData(c.db, id(c)); return raw(c.res, 200, 'text/plain; charset=utf-8', pr.renderLabelZpl(d)); }
  return labelDoc(c, [id(c)], j.station_id ?? me(c).stationId);
});

route('GET', '/api/products', c => ad.listProducts(c.db));
route('POST', '/api/products', c => ad.saveProduct(c.db, me(c), c.body));
route('POST', '/api/products/:id/barcodes', c => ad.addBarcode(c.db, me(c), id(c), c.body));
route('DELETE', '/api/products/:id/barcodes/:code', c => ad.removeBarcode(c.db, me(c), id(c), decodeURIComponent(c.params.code)));
route('POST', '/api/mappings', c => ad.saveMapping(c.db, me(c), c.body));
route('GET', '/api/kits', c => ad.listKits(c.db));
route('POST', '/api/kits', c => ad.saveKitVersion(c.db, me(c), c.body));
route('GET', '/api/history', c => ad.history(c.db, { actor: me(c), search: c.query.get('q') ?? undefined }));
route('GET', '/api/history/:id', c => ad.sessionDetail(c.db, id(c), me(c)));
route('GET', '/api/audit', c => { requireRole(me(c), 'supervisor'); return ad.auditLog(c.db, Number(c.query.get('limit') ?? 200)); });
route('GET', '/api/dashboard', c => ad.dashboard(c.db, Math.max(1, Math.min(90, Number(c.query.get('days') ?? 1))), me(c)));
route('GET', '/api/supervision', c => { requireRole(me(c), 'supervisor'); return ad.supervision(c.db, me(c)); });
route('GET', '/api/stations', c => ad.listStations(c.db));
// Resposta automática fora do expediente (somente administrador)
route('GET', '/api/autoreply', c => ar.autoReplyView(c.db, me(c), c.state.broker.accounts().filter(a => !a.disconnected_at)));
route('POST', '/api/autoreply/config', c => { ar.saveConfig(c.db, me(c), c.body); return ar.autoReplyView(c.db, me(c), c.state.broker.accounts().filter(a => !a.disconnected_at)); });
route('POST', '/api/autoreply/run', async c => {
  requireRole(me(c), 'administrador');
  const src = messagesFor(c.state);
  if (!src) throw new AppError('MODO', 'A resposta automática só funciona no modo marketplaces (pedidos reais).', 409);
  return ar.runAutoReply(c.db, src);
});
route('POST', '/api/stations', c => ad.saveStation(c.db, me(c), c.body));
route('GET', '/api/users', c => ad.listUsers(c.db, me(c)));
route('POST', '/api/users', c => ad.saveUser(c.db, me(c), c.body));
route('POST', '/api/users/:id/password', c => ad.setUserPassword(c.db, me(c), id(c), c.body.password, c.token));
route('DELETE', '/api/users/:id', c => ad.deleteUser(c.db, me(c), id(c)));

// ---------------------------------------------------------------- pedidos por situação, catálogo
/** Lojas TikTok conectadas entram no filtro de Pedidos mesmo antes do primeiro pedido (o nome é o mesmo que os pedidos usam). */
function withTikTokShops<T extends { shops: any[] }>(c: any, r: T): T {
  if (c.state.mode !== 'marketplaces') return r;
  r.shops = semDesconectadas(c, r.shops); // loja retirada do Checkout sai do filtro; os pedidos antigos dela ficam
  const allowed = allowedShops(c.db, me(c));
  const has = (l: any[], n: string) => l.some(x => x.platform === 'tiktok' && String(x.name).toLowerCase() === n.toLowerCase());
  for (const a of c.state.broker.accounts('tiktok') as any[]) {
    if (a.disconnected_at || !a.sync_enabled) continue;
    const known = c.state.broker.tiktokShops(a.name).map((s: any) => s.name || a.name);
    for (const name of known.length ? known : [a.external_id || a.name]) {
      if (!has(r.shops, name) && (!allowed || has(allowed, name))) r.shops.push({ name, platform: 'tiktok' });
    }
  }
  r.shops.sort((x, y) => String(x.platform).localeCompare(String(y.platform)) || String(x.name).localeCompare(String(y.name)));
  return r;
}
/** Notas fiscais lista a tabela shops, que só ganhava a loja no primeiro pedido. Cadastra as lojas TikTok conectadas com a
 *  mesma chave da sincronização (upsertOrder), para poder associar a loja à empresa antes da primeira venda. */
function registerTikTokShops(c: Ctx) {
  if (c.state.mode !== 'marketplaces') return;
  const ins = c.db.prepare("INSERT INTO shops(source, platform, external_id, name) VALUES ('marketplaces', 'tiktok', ?, ?) ON CONFLICT(source, external_id) DO NOTHING");
  for (const a of c.state.broker.accounts('tiktok') as any[]) {
    if (a.disconnected_at || !a.sync_enabled) continue;
    for (const s of c.state.broker.tiktokShops(a.name)) ins.run(`tiktok:${a.name}:${s.id}`, s.name || a.name);
  }
}
route('GET', '/api/orders/counts', c => withTikTokShops(c, ov.orderCounts(c.db, { actor: me(c), channel: c.query.get('canal') || undefined, shop: c.query.get('loja') || undefined, search: c.query.get('q') || undefined, tipo: c.query.get('tipo') || undefined })));
route('POST', '/api/orders/printed-outside', c => ov.markPrintedOutside(c.db, me(c), c.body.numbers, c.body.dryRun === true));
route('POST', '/api/orders/printed-outside/undo', c => ov.undoPrintedOutside(c.db, me(c), c.body.at));
route('POST', '/api/orders/responsible',c => ov.setResponsible(c.db, me(c), c.body.orderIds, c.body.name));
route('GET', '/api/orders/tab', c => {
  const rows = ov.listOrdersTab(c.db, { actor: me(c), tab: c.query.get('aba') || undefined, etapa: c.query.get('etapa') || undefined, channel: c.query.get('canal') || undefined, shop: c.query.get('loja') || undefined, search: c.query.get('q') || undefined, tipo: c.query.get('tipo') || undefined, impressosNoFim: c.query.get('impfim') === '1', ordem: c.query.get('ordem') || undefined }) as any[];
  const docs = nfe.documentsForOrders(c.db, [...new Set(rows.map(r => r.order_id))]) as Record<number, any>;
  for (const r of rows) r.nfe = docs[r.order_id] ?? null;
  return rows;
});

// ---------------------------------------------------------------- NF-e (SEFAZ direto, certificado A1)
const mp = (c: Ctx) => c.provider instanceof MarketplacesProvider ? c.provider : null;
// ---------------------------------------------------------------- Pedidos antigos (busca na loja, só leitura; nada vai para o banco)
const mpOld = (c: Ctx) => { const p = mp(c); if (!p) throw new AppError('INDISPONIVEL', 'Pedidos antigos só funcionam com Pedidos reais (modo marketplaces).', 400); return p; };
route('GET', '/api/old-orders/accounts', c => ({ accounts: old.oldSearchAccounts(c.db, me(c), mpOld(c)), maxDays: old.OLD_MAX_DAYS, cap: old.OLD_CAP }));
route('POST', '/api/old-orders/pull', c => old.searchOldOrders(c.db, me(c), mpOld(c), { de: String(c.body.de ?? ''), ate: String(c.body.ate ?? ''), contas: String(c.body.contas ?? ''), numero: String(c.body.numero ?? '') }, config.dataDir));
route('GET', '/api/old-orders', c => old.listSavedOldOrders(c.db, me(c), config.dataDir, { de: c.query.get('de') ?? '', ate: c.query.get('ate') ?? '', contas: c.query.get('contas') ?? '', situacao: c.query.get('situacao') ?? '', q: c.query.get('q') ?? '' }));
route('POST', '/api/old-orders/label', c => old.oldOrderLabel(c.db, me(c), mpOld(c), config.dataDir, String(c.body.externalId ?? ''), c.body.labelRef ? String(c.body.labelRef) : null, String(c.body.reason ?? '')));
route('GET', '/api/old-orders/label/:key/file', c => raw(c.res, 200, 'application/pdf', readFileSync(old.savedOldLabel(c.db, me(c), String(c.params.key)).file)));
route('GET', '/api/old-orders/label/:key/document', c => {
  const { page } = old.savedOldLabel(c.db, me(c), String(c.params.key));
  const sid = me(c).stationId;
  const st = sid ? c.db.prepare('SELECT label_orientation, label_layout, label_layout_shopee, label_layout_tiktok FROM stations WHERE id = ?').get(sid) as any : null;
  return raw(c.res, 200, 'text/html; charset=utf-8', renderLabelDocument([page], { orientation: st?.label_orientation, layout: st?.label_layout, layoutShopee: st?.label_layout_shopee, layoutTiktok: st?.label_layout_tiktok }));
});
// Etiquetas guardadas do UpSeller (só o PDF salvo; não consulta a loja)
route('GET', '/api/saved-labels', c => sl.listSavedLabels(c.db, me(c), config.dataDir, { q: c.query.get('q') ?? '', limit: Number(c.query.get('limit') ?? 200) }));
route('POST', '/api/saved-labels/:up/label', c => sl.openSavedLabel(c.db, me(c), config.dataDir, String(c.params.up), String(c.body.reason ?? '')));
route('GET', '/api/saved-labels/:up/file', c => raw(c.res, 200, 'application/pdf', readFileSync(sl.getSavedLabel(c.db, me(c), config.dataDir, String(c.params.up)).file)));
route('GET', '/api/saved-labels/:up/document', c => {
  const { page } = sl.getSavedLabel(c.db, me(c), config.dataDir, String(c.params.up));
  return raw(c.res, 200, 'text/html; charset=utf-8', renderLabelDocument([page], { layout: 'so_oficial', layoutShopee: 'so_oficial', layoutTiktok: 'so_oficial' }));
});

route('GET', '/api/fiscal/lojas-fisicas', c => { requireRole(me(c), 'supervisor'); return manual.listManualStores(c.db); });
route('POST', '/api/fiscal/lojas-fisicas', c => manual.createManualStore(c.db, me(c), c.body));
route('GET', '/api/fiscal/manuais', c => {
  requireRole(me(c), 'supervisor');
  const orders = manual.listManualOrders(c.db) as any[];
  return orders.map(o => ({ ...o, notas: c.db.prepare(
    `SELECT id, status, numero, serie, chave, ambiente, cstat, motivo, protocolo, valor_total AS valor FROM nfe_documents WHERE order_id = ? AND finalidade = 'venda' ORDER BY id DESC`
  ).all(o.id) }));
});
route('GET', '/api/fiscal/manuais/:id', c => { requireRole(me(c), 'supervisor'); return manual.manualOrderForEdit(c.db, id(c)); });
route('POST', '/api/fiscal/manuais', c => manual.saveManualOrder(c.db, me(c), c.body));
route('PUT', '/api/fiscal/manuais/:id', c => manual.saveManualOrder(c.db, me(c), c.body, id(c)));
route('GET', '/api/fiscal/catalogo', c => { requireRole(me(c), 'supervisor'); return manual.manualCatalog(c.db, c.query.get('q') ?? ''); });
route('POST', '/api/fiscal/devolucoes/lista', c => { requireRole(me(c), 'supervisor');
  return nfe.listarParaDevolucao(c.db, { de: c.body.de, ate: c.body.ate, numeros: Array.isArray(c.body.numeros) ? c.body.numeros : [] }); });
route('POST', '/api/fiscal/devolucoes/planilha', c => importarPlanilha(c.db, me(c), Array.isArray(c.body.linhas) ? c.body.linhas : []));
route('POST', '/api/fiscal/devolucoes/planilha/resumo', c => { requireRole(me(c), 'supervisor'); return resumoExternas(c.db, Array.isArray(c.body.chaves) ? c.body.chaves : []); });
route('POST', '/api/fiscal/devolucoes/importar', c => importarNotas(c.db, config.dataDir, me(c), Array.isArray(c.body.arquivos) ? c.body.arquivos : []));
route('POST', '/api/fiscal/devolucoes/previa', c => nfe.previewDevolucoes(c.db, me(c), Array.isArray(c.body.ids) ? c.body.ids : []));
route('POST', '/api/fiscal/devolucoes', c => nfe.emitirDevolucoes(c.db, c.state.broker, config.dataDir, me(c), Array.isArray(c.body.ids) ? c.body.ids : [], { quantidade: Number(c.body.quantidade), producao: c.body.producao }));
route('GET', '/api/fiscal/notas', c => { requireRole(me(c), 'supervisor'); const g = (k: string) => c.query.get(k) ?? undefined;
  return nfe.listDocuments(c.db, { ambiente: g('ambiente'), status: g('status'), de: g('de'), ate: g('ate'), busca: g('q') }); });
route('GET', '/api/fiscal/emitindo', c => { requireRole(me(c), 'supervisor'); return emitindoAgora(c.db); });
route('GET', '/api/fiscal/classes', c => { requireRole(me(c), 'supervisor'); return nfe.listTaxClasses(c.db); });
route('POST', '/api/fiscal/classes', c => nfe.saveTaxClass(c.db, me(c), c.body));
route('DELETE', '/api/fiscal/classes/:id', c => nfe.deleteTaxClass(c.db, me(c), id(c)));
route('GET', '/api/fiscal/emitters/:id', c => { requireRole(me(c), 'supervisor'); registerTikTokShops(c); return nfe.emitterDetail(c.db, id(c)); });
route('POST', '/api/fiscal/emitters/:id/classe', c => nfe.setEmitterClass(c.db, me(c), id(c), c.body.classId ? Number(c.body.classId) : null));
/** Tira das telas de configuração as lojas desconectadas do Checkout. Loja com emitente continua, para dar conta dos pedidos que ficaram. */
function semDesconectadas<T extends { platform: string; name: string; emitter_id?: unknown }>(c: Ctx, shops: T[]): T[] {
  const fora = new Set(c.state.broker.accounts().filter(a => a.disconnected_at).map(a => `${a.channel === 'mercadolivre' ? 'mercado' : a.channel}|${a.name.trim().toLowerCase()}`));
  return shops.filter(s => s.emitter_id || !fora.has(`${s.platform}|${s.name.trim().toLowerCase()}`));
}
route('GET', '/api/fiscal', c => { requireRole(me(c), 'supervisor'); registerTikTokShops(c); return { emitters: nfe.listEmitters(c.db), shops: semDesconectadas(c, nfe.listShopFiscal(c.db) as any[]), pendentes: nfe.pendingFiscalItems(c.db) }; });
route('POST', '/api/fiscal/emitters', c => nfe.saveEmitter(c.db, me(c), c.body));
route('POST', '/api/fiscal/emitters/:id/sefaz', c => nfe.refreshEmitterFromSefaz(c.db, c.state.broker, config.dataDir, me(c), id(c)));
route('POST', '/api/fiscal/certificado-novo', c => nfe.emitterFromCertificate(c.db, c.state.broker, config.dataDir, me(c), c.body.pfx, String(c.body.senha ?? ''), String(c.body.uf ?? '')));
route('POST', '/api/fiscal/emitters/:id/certificado', c => nfe.saveCertificate(c.db, c.state.broker, config.dataDir, me(c), id(c), c.body.pfx, String(c.body.senha ?? '')));
route('POST', '/api/fiscal/emitters/:id/ativo', c => nfe.setEmitterActive(c.db, me(c), id(c), c.body.active === true));
route('POST', '/api/fiscal/emitters/:id/status', c => { requireRole(me(c), 'supervisor'); return nfe.statusServico(c.db, c.state.broker, config.dataDir, id(c)); });
route('POST', '/api/fiscal/emitters/:id/ambiente', c => nfe.setAmbiente(c.db, me(c), id(c), Number(c.body.ambiente), c.body.cnpj));
route('POST', '/api/fiscal/emitters/:id/serie', c => nfe.setSeries(c.db, me(c), id(c), Number(c.body.serie)));
route('POST', '/api/fiscal/emitters/:id/numero', c => nfe.setNextNumber(c.db, me(c), id(c), Number(c.body.ambiente), Number(c.body.next)));
route('POST', '/api/fiscal/shops/:id', c => nfe.saveShopFiscal(c.db, me(c), id(c), c.body));
route('GET', '/api/fiscal/shops/:id/intermediador', async c => {
  requireRole(me(c), 'administrador');
  const shop = c.db.prepare("SELECT platform, name FROM shops WHERE id = ? AND source NOT IN ('manual_fiscal', 'loja_fisica', 'nfe_importada')").get(id(c)) as any;
  if (!shop) throw new AppError('LOJA', 'Loja não encontrada.', 404);
  return sugestaoIntermediador(mp(c), shop.platform, shop.name);
});
route('GET', '/api/fiscal/automatico', c => {
  requireRole(me(c), 'supervisor');
  return c.db.prepare(`SELECT q.order_id,o.order_number,o.platform,s.name AS shop_name,q.status,q.attempts,q.last_error,q.updated_at
    FROM nfe_auto_queue q JOIN orders o ON o.id=q.order_id JOIN shops s ON s.id=o.shop_id
    WHERE q.status IN ('processando','bloqueada') ORDER BY CASE q.status WHEN 'bloqueada' THEN 0 ELSE 1 END,q.updated_at DESC LIMIT 200`).all();
});
route('POST', '/api/fiscal/automatico/:id/tentar', async c => {
  requireRole(me(c), 'supervisor');
  const orderId = id(c);
  const job = c.db.prepare(`SELECT q.order_id,sf.emissao_automatica,sf.emissao_ativa,e.active,e.ambiente
    FROM nfe_auto_queue q JOIN orders o ON o.id=q.order_id JOIN shop_fiscal sf ON sf.shop_id=o.shop_id
    JOIN nfe_emitters e ON e.id=sf.emitter_id WHERE q.order_id=? AND q.status='bloqueada'`).get(orderId) as any;
  if (!job || !job.emissao_automatica || !job.emissao_ativa || !job.active || job.ambiente !== 1) throw new AppError('AUTO_NFE', 'Este pedido não está liberado para uma nova tentativa automática.', 409);
  if (c.db.prepare('SELECT 1 FROM nfe_documents WHERE order_id=? AND ambiente=1').get(orderId)) throw new AppError('AUTO_NFE', 'Já existe uma tentativa de NF-e em produção. Revise a nota na lista fiscal antes de continuar.', 409);
  c.db.prepare("UPDATE nfe_auto_queue SET status='pendente',last_error=NULL,updated_at=? WHERE order_id=?").run(new Date(Date.now() - 61_000).toISOString(), orderId);
  const automatic = c.state.mode === 'marketplaces' && c.provider instanceof MarketplacesProvider
    ? await processAutomaticInvoices(c.db, c.state.broker, c.provider, config.dataDir) : null;
  return { ok: true, automatic };
});
route('POST', '/api/fiscal/:kind/:id', c => { if (!['kit', 'produto'].includes(c.params.kind)) throw new AppError('ROTA', 'Tipo inválido.', 404); return nfe.saveProductFiscal(c.db, me(c), c.params.kind as any, id(c), c.body); });
route('GET', '/api/orders/:id/nfe/preview', async c => {
  requireRole(me(c), 'supervisor'); assertOrderAllowed(c.db, me(c), id(c));
  const p = await nfe.previewOrder(c.db, mp(c), config.dataDir, id(c));
  // prévia sem dados pessoais do comprador
  return { ok: p.ok, problems: p.problems, warnings: p.warnings, vNF: p.vNF, ambiente: p.e.ambiente, emitente: p.e.razao, cnpj: p.e.cnpj,
    itens: p.source.items.map((it, i) => ({ ...it, ncm: p.fiscal[i]?.ncm, sku: p.fiscal[i]?.sku })), frete: p.source.freight, desconto: p.source.discount, pago: p.source.paidTotal,
    percentualBps: p.source.directSale ? null : (p.o.valor_percentual_bps ?? 10000), manual: !!p.source.directSale, podeTransmitir: c.state.mode === 'marketplaces',
    marketplace: p.source.directSale || p.e.ambiente !== 1 ? null : p.source.platform, revision: p.revision, destino: p.source.buyer ? `${p.source.buyer.city}/${p.source.buyer.uf}` : null };
});
route('POST', '/api/orders/:id/nfe', async c => {
  requireRole(me(c), 'supervisor'); assertOrderAllowed(c.db, me(c), id(c));
  if (c.state.mode !== 'marketplaces') throw new AppError('MODO', 'Para transmitir uma NF-e, use o modo Pedidos reais.', 400);
  const prov = mp(c);
  const orderId = id(c);
  const envioSolicitado = !!prov && c.body.enviarMarketplace === true && c.body.ambiente === 1;
  let result;
  try {
    result = await nfe.emitirPedido(c.db, c.state.broker, prov, config.dataDir, me(c), orderId, c.body);
  } catch (err) {
    if (envioSolicitado && err instanceof AppError && err.code === 'SEFAZ') {
      const doc = c.db.prepare("SELECT id FROM nfe_documents WHERE order_id = ? AND finalidade = 'venda' AND ambiente = 1 AND status = 'processando'").get(orderId);
      if (doc) requestMarketplaceDelivery(c.db, Number(doc.id));
    }
    throw err;
  }
  if (!envioSolicitado || !result.doc || result.doc.ambiente !== 1) return result;
  if (result.doc.status === 'processando') requestMarketplaceDelivery(c.db, result.doc.id);
  return result.doc.status === 'autorizada' ? { ...result, envio: await sendAuthorizedNote(c, prov!, result.doc.id) } : result;
});
route('POST', '/api/nfe/:id/marketplace', c => {
  const prov = mp(c);
  if (!prov) throw new AppError('MODO', 'O marketplace está disponível no modo Pedidos reais.', 400);
  return deliverMarketplace(c.db, prov, config.dataDir, me(c), id(c), c.body.consultar === true);
});
async function sendAuthorizedNote(c: Ctx, prov: MarketplacesProvider, docId: number) {
  try { return await deliverMarketplace(c.db, prov, config.dataDir, me(c), docId); }
  catch (err) { return { status: 'erro', detail: err instanceof AppError ? err.message : 'Não foi possível iniciar o envio ao marketplace.' }; }
}
route('POST', '/api/nfe/:id/consultar', async c => {
  requireRole(me(c), 'supervisor');
  const docId = id(c);
  const doc = await nfe.consultarDocumento(c.db, c.state.broker, config.dataDir, me(c), docId);
  const prov = mp(c);
  if (prov && doc.status === 'autorizada' && marketplaceDelivery(c.db, docId)?.status === 'pendente') {
    return { ...doc, envio: await sendAuthorizedNote(c, prov, docId) };
  }
  return doc;
});
route('POST', '/api/nfe/:id/cancelar', c => nfe.cancelarDocumento(c.db, c.state.broker, config.dataDir, me(c), id(c), String(c.body.justificativa ?? '')));
route('GET', '/api/nfe/:id/xml', c => {
  requireRole(me(c), 'supervisor');
  const x = nfe.xmlFile(c.db, config.dataDir, id(c));
  c.res.writeHead(200, { 'Content-Type': 'application/xml', 'Content-Disposition': `attachment; filename="${x.name}"`, 'Cache-Control': 'no-store' });
  c.res.end(x.data); return RAW;
});
route('GET', '/api/nfe/:id/danfe', async c => {
  requireRole(me(c), 'supervisor');
  c.res.setHeader('Cache-Control', 'no-store');
  return raw(c.res, 200, 'application/pdf', await nfe.danfe(c.db, c.state.broker, config.dataDir, id(c)));
});
route('GET', '/api/catalog/unmapped', c => ov.unmappedSkus(c.db));
route('POST', '/api/catalog/upseller-import', async c => {
  requireRole(me(c), 'supervisor');
  const api = new UpSellerApi(c.state.broker);
  if (!api.configured()) api.importCredentials();
  const r = await importUpSellerCatalog(c.db, api, me(c).userId);
  const { suggestMappings } = await import('./domain/sync.ts');
  return { ...r, suggested: suggestMappings(c.db) };
});
route('POST', '/api/import/upseller-key', c => {
  requireRole(me(c), 'administrador');
  importKey = { key: randomBytes(18).toString('hex'), exp: Date.now() + 30 * 60_000, userId: me(c).userId };
  importRows = [];
  return { key: importKey.key, expiresInMin: 30, endpoint: `/api/import/upseller-mappings` };
});
route('POST', '/api/import/upseller-mappings', c => {
  if (!importKey || Date.now() > importKey.exp || c.req.headers['x-import-key'] !== importKey.key) throw new AppError('PROIBIDO', 'Chave de importação inválida ou vencida.', 403);
  const rows: UpMapRow[] = Array.isArray(c.body.rows) ? c.body.rows : [];
  importRows.push(...rows.slice(0, 5000));
  if (!c.body.final) return { ok: true, received: importRows.length };
  const result = importUpSellerMappings(c.db, importRows, importKey.userId);
  importKey = null; importRows = [];
  return result;
}, false);
route('POST', '/api/catalog/kits-codes', c => { requireRole(me(c), 'supervisor'); return importKitsAndCodes(c.db, String(c.body.text ?? ''), me(c).userId); });
route('POST', '/api/mappings/verify-suggested', c => {
  requireRole(me(c), 'supervisor');
  // só os sugeridos por SKU IDÊNTICO (anúncio = armazém); vínculo para kit sem composição continua bloqueando até cadastrar os componentes
  const r = c.db.prepare("UPDATE sku_mappings SET verified = 1, suggested = 0 WHERE suggested = 1 AND verified = 0").run();
  c.db.prepare('INSERT INTO audit_events(at, user_id, action, details) VALUES (?,?,?,?)').run(new Date().toISOString(), me(c).userId, 'vinculo.sugeridos_verificados', JSON.stringify({ total: Number(r.changes) }));
  return { verified: Number(r.changes) };
});
route('POST', '/api/products/:id/short-name', c => {
  requireRole(me(c), 'supervisor');
  const v = String(c.body.shortName ?? '').trim().slice(0, 60);
  const p = c.db.prepare('SELECT name FROM products WHERE id = ?').get(id(c)) as any;
  if (!p) throw new AppError('NAO_ENCONTRADO', 'Produto não encontrado.', 404);
  if (v) c.db.prepare('UPDATE products SET short_name = ?, short_name_manual = 1 WHERE id = ?').run(v, id(c));
  else c.db.prepare('UPDATE products SET short_name = ?, short_name_manual = 0 WHERE id = ?').run(simplifyName(p.name), id(c));
  return { ok: true };
});
route('POST', '/api/catalog/import', c => ov.importCsv(c.db, me(c), String(c.body.kind), String(c.body.csv ?? '')));

// ---------------------------------------------------------------- conexões (marketplaces) e cofre de tokens
route('GET', '/api/connections', c => {
  requireRole(me(c), 'administrador');
  const b = c.state.broker;
  const lastSync = c.db.prepare('SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1').get();
  return { mode: c.state.mode, owner: isOwner(b), connectors: targets().map(t => ({ channel: t.channel, dir: t.dir, found: existsSync(join(t.dir, t.client)), usesCheckout: isPatched(t) })),
    accounts: b.publicAccounts(), log: b.recentLog(30), lastSync,
    tiktokOwned: b.tiktokOwned(), bling: (v => ({ ...v, lojas: semDesconectadas(c, v.lojas) }))(blingView(c.db)),
    tiktokConnector: (() => { const t = CONNECTOR_PATHS.tiktok; let usa = false; try { usa = !!JSON.parse(readFileSync(join(t.dir, t.config), 'utf8')).token_pelo_checkout; } catch {} return { dir: t.dir, found: existsSync(join(t.dir, t.client)), usesCheckout: usa }; })(),
    tiktok: b.tiktokOwned()
      ? `O Checkout é o responsável pelos tokens do TikTok e sincroniza os pedidos. O conector ${CONNECTOR_PATHS.tiktok.dir} pede o token aqui.`
      : `O conector ${CONNECTOR_PATHS.tiktok.dir} ainda renova os tokens do TikTok. Clique em "Assumir tokens TikTok" para o Checkout cuidar deles e sincronizar os pedidos.` };
});
// TikTok Shop: Checkout dono do token (como ML/Shopee). Autorização: o TikTok leva ao Worker do callback, que mostra o código;
// o código é colado aqui (tela) ou enviado pelo autorizar.py do conector (rota local abaixo).
const tiktokAudit = (c: Ctx, action: string, details: unknown) => c.db.prepare('INSERT INTO audit_events(at, user_id, action, entity, entity_id, details) VALUES (?,?,?,?,?,?)')
  .run(new Date().toISOString(), (c.actor as Actor | undefined)?.userId ?? null, action, 'canal', 'tiktok', JSON.stringify(details));
function tiktokNome(conta: string) {
  const nome = conta.trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{1,39}$/.test(nome)) throw new AppError('NOME', 'Nome da conta: 2 a 40 letras minúsculas, números, - ou _.', 400);
  return nome;
}
async function connectTikTokCode(broker: TokenBroker, code: string, conta: string) {
  if (!broker.tiktokOwned()) throw new AppError('NAO_DONO', 'Assuma os tokens do TikTok em Conexões antes de conectar contas.', 409);
  const nome = tiktokNome(conta);
  const { app, own } = broker.tiktokAppToAuthorize(nome);
  const clean = code.trim();
  if (!/^[A-Za-z0-9._~\-=+/]{10,2048}$/.test(clean)) throw new AppError('CODIGO', 'Código de autorização inválido. Copie o código inteiro da página do callback.', 400);
  let tokens;
  try { tokens = await exchangeCode(app!, clean); } catch (e: any) { throw new AppError('TIKTOK', `TikTok não aceitou o código: ${String(e?.message ?? e).slice(0, 200)}`, 400); }
  const acc = broker.saveTikTokAccount(nome, tokens, own);
  broker.setTikTokShops(nome, []);
  let shops: any[] = []; let aviso: string | null = null;
  try { shops = await new TikTokChannel(broker).shops(acc); } catch (e: any) { aviso = String(e?.message ?? e).slice(0, 240); }
  if (!shops.length && !aviso) aviso = 'A conta foi conectada, mas a TikTok não devolveu nenhuma loja.';
  // A mesma loja em duas contas viria em dobro (dois pedidos iguais para expedir): a conta nova entra pausada.
  const outras = broker.accounts('tiktok').filter(a => a.id !== acc.id && a.sync_enabled && !a.disconnected_at);
  const rep = outras.find(a => broker.tiktokShops(a.name).some(s => shops.some(n => String(n.id) === s.id)));
  if (rep) {
    broker.setFlags(acc.id, { syncEnabled: false });
    aviso = `Esta loja já está sincronizando pela conta "${rep.name}", então "${nome}" entrou pausada para os pedidos não virem em dobro. Para trocar o app da loja, conecte de novo usando o nome "${rep.name}".`;
  }
  return { conta: nome, appProprio: !!own, vendedor: tokens.sellerName, shops: shops.map(s => ({ id: s.id, name: s.name, region: s.region, cipher: s.cipher })), aviso };
}
route('POST', '/api/connections/tiktok/assumir', c => {
  requireRole(me(c), 'administrador');
  if (!isOwner(c.state.broker)) throw new AppError('NAO_DONO', 'Ative primeiro a responsabilidade pelos tokens (Mercado Livre e Shopee).', 409);
  if (c.body.confirm !== 'ASSUMIR TIKTOK') throw new AppError('CONFIRMACAO', 'Digite ASSUMIR TIKTOK para confirmar.', 400);
  let r; try { r = c.state.broker.assumeTikTok(); } catch (e: any) { throw new AppError('TIKTOK', String(e?.message ?? e), 400); }
  tiktokAudit(c, 'conexao.tiktok_assumida', r.imported);
  return r;
});
route('POST', '/api/connections/tiktok/devolver', c => {
  requireRole(me(c), 'administrador');
  if (c.body.confirm !== 'DEVOLVER TIKTOK') throw new AppError('CONFIRMACAO', 'Digite DEVOLVER TIKTOK para confirmar.', 400);
  const r = c.state.broker.releaseTikTok();
  tiktokAudit(c, 'conexao.tiktok_devolvida', r);
  return { devolvidas: r };
});
route('POST', '/api/connections/tiktok/link', c => {
  requireRole(me(c), 'administrador');
  const b = c.state.broker;
  if (!b.tiktokOwned()) throw new AppError('NAO_DONO', 'Assuma os tokens do TikTok antes de conectar contas.', 409);
  const nome = tiktokNome(String(c.body.nome ?? ''));
  const principal = b.app('tiktok');
  // App próprio da loja: chaves digitadas agora ou, em branco, as que a loja já usa.
  let own: TikTokApp | null = null;
  if (c.body.app === 'proprio') {
    const vazio = !String(c.body.app_key ?? '').trim() && !String(c.body.app_secret ?? '').trim();
    if (vazio && b.tiktokHasOwnApp(nome)) own = b.tiktokApp(nome);
    else try { own = tiktokAppFromForm(c.body as any, principal); } catch (e: any) { throw new AppError('APP', String(e?.message ?? e), 400); }
  }
  const app: TikTokApp = own ?? principal;
  const link = authorizationLink(app, randomBytes(16).toString('hex'));
  if (!link) throw new AppError('SEM_LINK', 'Falta o link de autorização do app (Partner Center). Coloque em C:\\tiktok-mcp\\config.json (link_autorizacao) e assuma de novo, ou abra o link pelo Partner Center.', 400);
  b.setPendingTikTokApp(nome, own);
  return { link, nome };
});
route('POST', '/api/connections/tiktok/codigo', async c => {
  requireRole(me(c), 'administrador');
  const r = await connectTikTokCode(c.state.broker, String(c.body.code ?? ''), String(c.body.nome ?? ''));
  tiktokAudit(c, 'conexao.tiktok_conectada', { conta: r.conta, lojas: r.shops.map(s => s.id), appProprio: r.appProprio });
  return r;
});
// Bling: só para ler o comprador da nota. As contas ficam em C:\bling-mcp\contas.json (dividido com o conector); a loja de cada uma, em bling_lojas.
const blingAudit = (c: Ctx, action: string, details: unknown) => c.db.prepare('INSERT INTO audit_events(at, user_id, action, entity, entity_id, details) VALUES (?,?,?,?,?,?)')
  .run(new Date().toISOString(), me(c).userId, action, 'canal', 'bling', JSON.stringify(details));
route('POST', '/api/connections/bling/link', c => {
  requireRole(me(c), 'administrador');
  const nome = tiktokNome(String(c.body.nome ?? ''));
  return { link: linkBling(nome, String(c.body.client_id ?? ''), String(c.body.client_secret ?? '')), nome };
});
route('POST', '/api/connections/bling/codigo', async c => {
  requireRole(me(c), 'administrador');
  const r = await conectarBling(tiktokNome(String(c.body.nome ?? '')), String(c.body.code ?? ''));
  blingAudit(c, 'conexao.bling_conectada', { conta: r.conta });
  return r;
});
route('POST', '/api/connections/bling/testar', c => { requireRole(me(c), 'administrador'); return testarBling(String(c.body.nome ?? '')); });
route('POST', '/api/connections/bling/loja', async c => {
  requireRole(me(c), 'administrador');
  const r = await ligarLoja(c.db, Number(c.body.shopId), String(c.body.conta ?? ''));
  blingAudit(c, 'conexao.bling_loja', { shopId: Number(c.body.shopId), conta: r.conta });
  return r;
});
// Shein: a CONTA PRINCIPAL da loja autoriza o app no site da Shein, que volta para /callback com um tempToken (ou o admin cola o endereço).
const sheinAudit = (c: Ctx, action: string, details: unknown) => c.db.prepare('INSERT INTO audit_events(at, user_id, action, entity, entity_id, details) VALUES (?,?,?,?,?,?)')
  .run(new Date().toISOString(), (c.actor as Actor | undefined)?.userId ?? null, action, 'canal', 'shein', JSON.stringify(details));
async function connectShein(c: Ctx, tempToken: string, by: { state?: string | null; conta?: string }) {
  const broker = c.state.broker;
  const p = broker.takePendingShein(by);
  if (!p) throw new AppError('SHEIN', 'Esta autorização já foi usada ou venceu. Gere o link de novo em Lojas conectadas.', 400);
  let r; try { r = broker.saveSheinAccount(p.conta, p.app, await sheinExchange(p.app, tempToken)); }
  catch (e: any) { broker.setPendingSheinApp(p.conta, p.app, p.state); throw new AppError('SHEIN', String(e?.message ?? e).slice(0, 300), 400); }
  let loja: string | null = null; let aviso: string | null = null;
  try { loja = (await new SheinChannel(broker).storeInfo(r.acc)).storeName ?? null; } catch (e: any) { aviso = `A loja foi autorizada, mas a Shein recusou a consulta: ${String(e?.message ?? e).slice(0, 240)}`; }
  if (r.renovada) aviso = `Esta loja já estava conectada como "${r.renovada}": a chave dela foi renovada.`;
  else if (r.duplicada) aviso = `Esta loja já sincroniza pela conta "${r.duplicada}", então "${r.acc.name}" entrou pausada para os pedidos não virem em dobro.`;
  sheinAudit(c, 'conexao.shein_conectada', { conta: r.acc.name, supplierId: r.acc.external_id });
  return { conta: r.acc.name, loja, aviso };
}
route('POST', '/api/connections/shein/link', c => {
  requireRole(me(c), 'administrador');
  const b = c.state.broker; const nome = tiktokNome(String(c.body.nome ?? ''));
  const vazio = !String(c.body.appid ?? '').trim() && !String(c.body.app_secret ?? '').trim();
  const igual = String(c.body.mesmo_app ?? '').trim();
  let app: SheinApp | null = vazio ? b.sheinApp(igual || nome) : null;
  if (app) app = { appid: app.appid, app_secret: app.app_secret };
  else try { app = sheinAppFromForm(c.body as any); } catch (e: any) { throw new AppError('APP', String(e?.message ?? e), 400); }
  const state = randomBytes(24).toString('hex');
  b.setPendingSheinApp(nome, app, state);
  return { link: sheinAuthLink(app, `${publicBase(c)}/api/connections/shein/callback`, state), nome };
});
route('POST', '/api/connections/shein/codigo', async c => {
  requireRole(me(c), 'administrador');
  let t; try { t = sheinTempToken(String(c.body.code ?? '')); } catch (e: any) { throw new AppError('CODIGO', String(e?.message ?? e), 400); }
  return connectShein(c, t.tempToken, { conta: tiktokNome(String(c.body.nome ?? '')), state: t.state });
});
route('GET', '/api/connections/shein/callback', async c => {
  let ok = false; let message: string;
  try {
    const state = String(c.query.get('state') ?? ''); if (!state) throw new Error('A Shein não devolveu a identificação desta autorização.');
    const r = await connectShein(c, sheinTempToken(String(c.query.get('tempToken') ?? '')).tempToken, { state });
    ok = true; message = `${r.conta} foi conectada ao Checkout.${r.aviso ? ' ' + r.aviso : ''}`;
  } catch (e: any) { message = String(e?.message ?? e).slice(0, 300); }
  return oauthPage(c, ok, message);
}, false);
/** Endereço deste servidor visto pelo navegador (para a loja voltar depois de autorizar). */
function publicBase(c: Ctx) {
  const host = String(c.req.headers.host ?? 'localhost:3000');
  const proto = String(c.req.headers['x-forwarded-proto'] ?? (host.startsWith('localhost') ? 'http' : 'https')).split(',')[0].trim();
  const publicUrl = process.env.EZOO_PUBLIC_URL;
  if (publicUrl) { try { return new URL(publicUrl).origin; } catch { throw new AppError('OAUTH_URL', 'Endereço público do servidor inválido.', 500); } }
  return `${proto}://${host}`;
}
function oauthPage(c: Ctx, ok: boolean, message: string) {
  const escape = (v: unknown) => String(v ?? '').replace(/[&<>"']/g, x => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[x]!));
  const color = ok ? '#176b45' : '#a32932';
  return raw(c.res, 200, 'text/html; charset=utf-8', `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="referrer" content="no-referrer"><title>Conexão de loja · Checkout</title><body style="font:16px system-ui;background:#f2f4f3;color:#17211b;padding:40px"><main style="max-width:560px;margin:10vh auto;background:white;padding:28px;border-radius:14px;border-top:5px solid ${color}"><h1>${ok ? 'Conta conectada' : 'Conexão não concluída'}</h1><p>${escape(message)}</p><a href="/lojas">Voltar para Lojas conectadas</a></main></body></html>`);
}
route('GET', '/api/connections/oauth-config', c => {
  requireRole(me(c), 'administrador');
  const base = publicBase(c);
  return { channels: (['mercadolivre', 'shopee'] as Channel[]).map(ch => oauthConfigView(c.state.broker, ch, base)) };
});
route('POST', '/api/connections/oauth-config/:channel', c => {
  requireRole(me(c), 'administrador');
  const ch = c.params.channel as Channel;
  if (!['mercadolivre', 'shopee'].includes(ch)) throw new AppError('CANAL', 'Configuração OAuth disponível para Mercado Livre e Shopee.', 400);
  try { return saveOAuthConfig(c.state.broker, ch, c.body); }
  catch (e: any) { throw new AppError('OAUTH_CONFIG', String(e?.message ?? e), 400); }
});
route('POST', '/api/connections/oauth/:channel/start', c => {
  requireRole(me(c), 'administrador');
  if (!isOwner(c.state.broker)) throw new AppError('NAO_DONO', 'Ative a responsabilidade pelos tokens antes de conectar novas contas.', 409);
  const ch = c.params.channel as Channel;
  if (!['mercadolivre', 'shopee'].includes(ch)) throw new AppError('CANAL', 'Conexão OAuth disponível para Mercado Livre e Shopee.', 400);
  try {
    const r = startOAuth(c.state.broker, ch, String(c.body.nome ?? ''));
    c.db.prepare('INSERT INTO audit_events(at, user_id, action, entity, entity_id, details) VALUES (?,?,?,?,?,?)')
      .run(new Date().toISOString(), me(c).userId, 'conexao.oauth_iniciada', 'canal', ch, JSON.stringify({ nome: String(c.body.nome ?? '').slice(0, 80) }));
    return r;
  } catch (e: any) { throw new AppError('OAUTH_INICIO', String(e?.message ?? e), 400); }
});
route('GET', '/api/connections/oauth/:channel/callback', async c => {
  let message = 'Não foi possível conectar a conta.'; let ok = false;
  try {
    const ch = c.params.channel as Channel;
    if (!['mercadolivre', 'shopee'].includes(ch)) throw new Error('Canal OAuth inválido.');
    const result = await completeOAuth(c.state.broker, ch, c.query, String(c.req.headers.host ?? ''), new URL(c.req.url ?? '/', 'http://local').pathname);
    c.db.prepare('INSERT INTO audit_events(at, action, entity, entity_id, details) VALUES (?,?,?,?,?)')
      .run(new Date().toISOString(), 'conexao.oauth_concluida', 'canal', ch, JSON.stringify({ nome: result.name, externalId: result.externalId }));
    message = `${result.name} foi conectada ao Checkout.`; ok = true;
  } catch (e: any) { message = String(e?.message ?? e).slice(0, 260); }
  return oauthPage(c, ok, message);
}, false);
route('POST', '/api/connections/import', c => { requireRole(me(c), 'administrador'); if (isOwner(c.state.broker)) throw new AppError('JA_DONO', 'Este sistema já é o responsável pelos tokens; importar de novo sobrescreveria tokens novos com antigos.', 409); return { imported: c.state.broker.importFromConnectors() }; });
route('POST', '/api/connections/owner', c => {
  requireRole(me(c), 'administrador');
  if (c.body.confirm !== 'ASSUMIR TOKENS') throw new AppError('CONFIRMACAO', 'Digite ASSUMIR TOKENS para confirmar.', 400);
  return { report: activate(c.state.broker, `http://127.0.0.1:${config.port}`) };
});
route('POST', '/api/connections/owner/undo', c => {
  requireRole(me(c), 'administrador');
  if (c.body.confirm !== 'DEVOLVER TOKENS') throw new AppError('CONFIRMACAO', 'Digite DEVOLVER TOKENS para confirmar.', 400);
  // TikTok depende do mesmo broker.json: devolve antes, senão o conector ficaria pedindo token a um Checkout que não renova mais.
  const tk = c.state.broker.tiktokOwned() ? c.state.broker.releaseTikTok().map(x => `TikTok devolvido: ${x}`) : [];
  return { report: [...tk, ...deactivate(c.state.broker)] };
});
// Desconectar/reconectar uma loja do Checkout (não mexe no token nem nos conectores do Claude).
route('POST', '/api/connections/accounts/:id/desconectar', c => {
  requireRole(me(c), 'administrador');
  const on = c.body.reconectar !== true;
  const a = c.state.broker.setDisconnected(id(c), on);
  if (!a) throw new AppError('NAO_ENCONTRADA', 'Loja não encontrada.', 404);
  c.db.prepare('INSERT INTO audit_events(at, user_id, action, entity, entity_id, details) VALUES (?,?,?,?,?,?)')
    .run(new Date().toISOString(), me(c).userId, on ? 'conexao.desconectada' : 'conexao.reconectada', 'channel_account', `${a.channel}/${a.name}`, '{}');
  return { ok: true };
});
route('POST', '/api/connections/accounts/:id', c => {
  requireRole(me(c), 'administrador');
  if (c.body.labelsEnabled === true && c.body.confirm !== 'LIGAR ETIQUETAS') throw new AppError('CONFIRMACAO', 'Etiqueta oficial muda o pedido no marketplace (fica "impresso"). Digite LIGAR ETIQUETAS para confirmar.', 400);
  c.state.broker.setFlags(id(c), { syncEnabled: c.body.syncEnabled, labelsEnabled: c.body.labelsEnabled });
  const a = c.state.broker.db.prepare('SELECT channel, name FROM channel_accounts WHERE id = ?').get(id(c)) as any;
  c.db.prepare('INSERT INTO audit_events(at, user_id, action, entity, entity_id, details) VALUES (?,?,?,?,?,?)').run(new Date().toISOString(), me(c).userId, 'conexao.alterada', 'channel_account', `${a?.channel}/${a?.name}`, JSON.stringify({ syncEnabled: c.body.syncEnabled, labelsEnabled: c.body.labelsEnabled }));
  return { ok: true };
});
route('POST', '/api/connections/test/:id', async c => {
  requireRole(me(c), 'administrador');
  const a = c.state.broker.db.prepare('SELECT * FROM channel_accounts WHERE id = ?').get(id(c)) as any;
  if (!a) throw new AppError('NAO_ENCONTRADO', 'Conta não encontrada.', 404);
  if (a.channel === 'amazon') return { ok: true, info: 'Amazon usa o token do conector existente (sem conflito).' };
  if (a.channel === 'shein') {
    try { const s = await new SheinChannel(c.state.broker).storeInfo(a); return { ok: true, info: `Shein respondeu${s.storeName ? `: ${s.storeName}` : ''} (chave sem validade).` }; }
    catch (e: any) { throw new AppError('SHEIN', String(e?.message ?? e).slice(0, 300), 502); }
  }
  if (a.channel === 'tiktok' && !c.state.broker.tiktokOwned()) return { ok: true, info: `TikTok Shop ainda usa o token do conector ${CONNECTOR_PATHS.tiktok.dir}. Assuma os tokens TikTok para o Checkout cuidar deles.` };
  if (!isOwner(c.state.broker)) throw new AppError('NAO_DONO', 'Ative a responsabilidade pelos tokens antes de testar.', 409);
  if (a.channel === 'tiktok') { // consulta de verdade: o token pode valer e mesmo assim o app não ter permissão
    const tk = new TikTokChannel(c.state.broker); const now = Math.floor(Date.now() / 1000);
    try {
      const shops = await tk.shops(a);
      const r = await tk.searchOrders(a, now - 30 * 86400, now, 500);
      return { ok: true, info: `TikTok respondeu: ${shops.map(s => s.name || s.id).join(', ')} — ${r.capped ? 'mais de ' : ''}${r.orders.length} pedido(s) nos últimos 30 dias.` };
    } catch (e: any) { throw new AppError('TIKTOK', String(e?.message ?? e).slice(0, 400), 502); }
  }
  const t = await c.state.broker.getToken(a.channel as Channel, a.name);
  return { ok: true, validUntil: new Date(t.expires_at * 1000).toISOString() };
});
route('POST', '/api/mode', c => {
  requireRole(me(c), 'administrador');
  const m = c.body.mode === 'marketplaces' ? 'marketplaces' : 'demo';
  if (!c.state.switchMode) throw new AppError('INDISPONIVEL', 'Troca de modo indisponível.', 400);
  c.state.switchMode(m);
  return { ok: true, mode: m, aviso: 'Entre de novo: cada modo tem seu próprio banco e usuários.' };
});

// Cofre: conectores locais pedem o token (somente deste computador e com a chave do broker.json)
route('GET', '/api/broker/token', async c => {
  const ip = c.req.socket.remoteAddress ?? '';
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip)) throw new AppError('PROIBIDO', 'Somente acesso local.', 403);
  const key = c.state.broker.brokerKey();
  if (!key || c.req.headers['x-broker-key'] !== key) throw new AppError('PROIBIDO', 'Chave do broker inválida.', 403);
  const canal = String(c.query.get('canal')) as Channel; const conta = String(c.query.get('conta') ?? '');
  if (!['mercadolivre', 'shopee', 'tiktok'].includes(canal)) throw new AppError('CANAL', 'Canal inválido.', 400);
  if (canal === 'tiktok' && !c.state.broker.tiktokOwned()) throw new AppError('NAO_DONO', 'O Checkout não é o responsável pelos tokens do TikTok.', 409);
  try {
    const a = await c.state.broker.getToken(canal, conta, c.query.get('forcar') === '1');
    c.state.broker.log(canal, a.name, String(c.query.get('cliente') ?? 'desconhecido'), 'token', true);
    if (canal === 'tiktok') return { access_token: a.access_token, expira_em: a.expires_at, lojas: c.state.broker.tiktokShops(a.name),
      // o conector assina as chamadas: precisa do app desta conta (rota só local e com a chave do broker)
      ...(c.state.broker.tiktokHasOwnApp(a.name) ? (({ app_key, app_secret }) => ({ app: { app_key, app_secret } }))(c.state.broker.tiktokApp(a.name)!) : {}) };
    return canal === 'mercadolivre' ? { access_token: a.access_token, user_id: Number(a.external_id), expira_em: a.expires_at } : { access_token: a.access_token, shop_id: Number(a.external_id), expira_em: a.expires_at };
  } catch (e: any) {
    c.state.broker.log(canal, conta, String(c.query.get('cliente') ?? 'desconhecido'), 'token', false, e?.message);
    throw new AppError('TOKEN', String(e?.message ?? e), 502);
  }
}, false);

// Conector TikTok (autorizar.py) entrega o código de autorização para o Checkout trocar pelo token (só deste PC e com a chave).
route('POST', '/api/broker/tiktok/codigo', async c => {
  const ip = c.req.socket.remoteAddress ?? '';
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip)) throw new AppError('PROIBIDO', 'Somente acesso local.', 403);
  const key = c.state.broker.brokerKey();
  if (!key || c.req.headers['x-broker-key'] !== key) throw new AppError('PROIBIDO', 'Chave do broker inválida.', 403);
  const r = await connectTikTokCode(c.state.broker, String(c.body.code ?? ''), String(c.body.conta ?? ''));
  tiktokAudit(c, 'conexao.tiktok_conectada', { conta: r.conta, lojas: r.shops.map(s => s.id), via: 'autorizar.py' });
  return r;
}, false);

// Simulador (somente modo simulado): permite testar cancelamento, alteração e queda da fonte.
route('POST', '/api/simulator', async c => {
  requireRole(me(c), 'supervisor');
  if (!(c.provider instanceof MockOrderProvider)) throw new AppError('INDISPONIVEL', 'Simulador só existe no modo simulado.', 400);
  const p = c.provider; const b = c.body;
  switch (b.action) {
    case 'cancelar': if (!p.cancel(String(b.externalId))) throw new AppError('NAO_ENCONTRADO', 'Pedido não encontrado na fonte simulada.', 404); break;
    case 'alterar_qtd': if (!p.changeQty(String(b.externalId), String(b.lineId ?? 'L1'), Number(b.qty))) throw new AppError('NAO_ENCONTRADO', 'Pedido/linha não encontrados.', 404); break;
    case 'offline': p.setOffline(true); break;
    case 'online': p.setOffline(false); break;
    case 'repor_pedidos_demo': for (const o of DEMO_ORDERS) p.upsert(JSON.parse(JSON.stringify(o))); break;
    case 'gerar_carga': seedOrders(c.db, Math.min(500, Number(b.count ?? 50))); break;
    default: throw new AppError('ACAO', 'Ação desconhecida.', 400);
  }
  return { ok: true, sync: await runSync(c.db, p, me(c).userId) };
});

// ---------------------------------------------------------------- infraestrutura HTTP
function raw(res: ServerResponse, status: number, type: string, body: string | Buffer) { res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' }); res.end(body); return RAW; }
const RAW = Symbol('raw');
function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}
function cookie(req: IncomingMessage, name: string) {
  const m = (req.headers.cookie ?? '').split(';').map(s => s.trim()).find(s => s.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : undefined;
}
async function readBody(req: IncomingMessage): Promise<any> {
  if (req.method === 'GET' || req.method === 'HEAD') return {};
  const chunks: Buffer[] = []; let size = 0;
  for await (const ch of req) { size += ch.length; if (size > 5_000_000) throw new AppError('GRANDE', 'Requisição muito grande.', 413); chunks.push(ch as Buffer); }
  if (!chunks.length) return {};
  // Exige JSON em escrita (protege contra CSRF por formulário)
  if (!String(req.headers['content-type'] ?? '').includes('application/json')) throw new AppError('CONTENT_TYPE', 'Envie JSON.', 415);
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new AppError('JSON', 'JSON inválido.', 400); }
}

const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json', '.json': 'application/json', '.mp3': 'audio/mpeg' };
const PUBLIC = join(ROOT, 'public');
function serveStatic(pathname: string, res: ServerResponse) {
  let p = normalize(join(PUBLIC, decodeURIComponent(pathname)));
  if (!p.startsWith(PUBLIC)) return json(res, 403, { error: 'proibido' });
  if (!existsSync(p) || statSync(p).isDirectory()) p = join(PUBLIC, 'index.html'); // SPA
  res.writeHead(200, { 'Content-Type': MIME[extname(p)] ?? 'application/octet-stream', 'Cache-Control': extname(p) === '.html' ? 'no-store' : 'no-cache',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
  res.end(readFileSync(p));
}

export function createApp(state: AppState) {
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    if (!url.pathname.startsWith('/api/')) return serveStatic(url.pathname, res);
    const { db, provider } = state;
    if (url.pathname === '/api/import/upseller-mappings') {
      // CORS + acesso à rede local só para a página do UpSeller
      if (req.headers.origin === UP_ORIGIN) {
        res.setHeader('Access-Control-Allow-Origin', UP_ORIGIN);
        res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'content-type, x-import-key');
        res.setHeader('Access-Control-Allow-Private-Network', 'true');
        res.setHeader('Vary', 'Origin');
      }
      if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    }
    const r = routes.find(r => r.method === req.method && r.re.test(url.pathname));
    if (!r) return json(res, 404, { error: 'ROTA', message: 'Rota não encontrada.' });
    const m = url.pathname.match(r.re)!;
    const params: Record<string, string> = {}; r.keys.forEach((k, i) => (params[k] = m[i + 1]));
    const token = cookie(req, 'ezoo_sess');
    try {
      const actor = actorFromToken(db, token);
      if (r.auth && !actor) throw new AppError('NAO_AUTENTICADO', 'Sessão de login expirada. Entre novamente.', 401);
      const body = await readBody(req);
      const out = await r.h({ db, provider, state, req, res, params, query: url.searchParams, body, actor, token });
      if (out !== RAW) json(res, 200, out ?? null);
    } catch (e: any) {
      if (e instanceof AppError) return json(res, e.status, { error: e.code, message: e.message, ...e.extra });
      console.error('[erro]', req.method, url.pathname, e?.message);
      json(res, 500, { error: 'INTERNO', message: 'Erro interno. A operação não foi concluída; tente de novo ou chame a supervisão.' });
    }
  });
}

// ---------------------------------------------------------------- inicialização
const modeFile = () => join(config.dataDir, 'modo.txt');
export function readMode(): Mode {
  if (existsSync(modeFile())) return readFileSync(modeFile(), 'utf8').trim() === 'marketplaces' ? 'marketplaces' : 'demo';
  return process.env.ORDER_PROVIDER === 'marketplaces' ? 'marketplaces' : 'demo';
}
export function buildState(broker: TokenBroker, mode: Mode, dbFileFor: (m: Mode) => string): AppState {
  const db = openDb(dbFileFor(mode));
  db.prepare("UPDATE sync_runs SET status = 'interrompida', finished_at = ? WHERE status = 'executando'").run(new Date().toISOString());
  if (!(db.prepare('SELECT COUNT(*) n FROM users').get() as any).n) {
    seed(db, { demo: mode === 'demo' });
    console.log(mode === 'demo' ? '[inicial] Banco de DEMONSTRAÇÃO criado com dados fictícios.' : '[inicial] Banco de MARKETPLACES criado (sem catálogo; importe a planilha em Produtos).');
  }
  const provider: OrderProvider = mode === 'marketplaces' ? new MarketplacesProvider(broker) : config.provider === 'upseller' ? new UpSellerProvider() : new MockOrderProvider(db);
  return { db, provider, broker, mode };
}

if (import.meta.main) {
  if (isCloudSyncedPath(config.dataDir)) {
    console.error(`\n[ERRO] DATA_DIR (${config.dataDir}) está numa pasta sincronizada (OneDrive/Dropbox). Isso corrompe o banco. Use uma pasta local.\n`);
    process.exit(1);
  }
  const dbFileFor = (m: Mode) => join(config.dataDir, m === 'marketplaces' ? 'ezoo-marketplaces.db' : 'ezoo-checkout.db');
  const broker = new TokenBroker(config.dataDir);
  // MODO_INICIAL (no .env): força o modo ao ligar — o atalho abre sempre em produção (marketplaces).
  // A troca pela tela continua valendo até o próximo início.
  const inicial = process.env.MODO_INICIAL;
  if (inicial === 'marketplaces' || inicial === 'demo') { if (readMode() !== inicial) writeFileSync(modeFile(), inicial); }
  const state = buildState(broker, readMode(), dbFileFor);
  console.log(`[Checkout] modo: ${state.mode === 'marketplaces' ? 'PEDIDOS REAIS (produção)' : 'demonstração'} · dados em ${config.dataDir}`);
  state.switchMode = (m: Mode) => {
    if (m === state.mode) return;
    writeFileSync(modeFile(), m);
    const next = buildState(broker, m, dbFileFor);
    const old = state.db;
    state.db = next.db; state.provider = next.provider; state.mode = m;
    try { old.close(); } catch { }
    console.log(`[modo] agora: ${m}`);
    runSync(state.db, state.provider).then(() => state.mode === 'marketplaces' && state.provider instanceof MarketplacesProvider
      ? processAutomaticInvoices(state.db, broker, state.provider, config.dataDir) : null).catch(() => {});
  };
  if (state.mode === 'marketplaces') try {
    const r = sl.importSavedLabels(state.db, config.dataDir);
    if (r) console.log(`[etiquetas guardadas] ${r.saved} registradas${r.missing ? `, ${r.missing} sem arquivo` : ''}`);
  } catch (e: any) { console.error('[etiquetas guardadas]', e?.message); }
  if (isOwner(broker)) broker.ensureBrokerFile(`http://127.0.0.1:${config.port}`);
  const server = createApp(state);
  server.listen(config.port, config.host, async () => {
    console.log(`\n Checkout v${VERSION} — modo: ${state.mode === 'demo' ? 'DEMONSTRAÇÃO (dados fictícios)' : 'MARKETPLACES (pedidos reais, leitura)'}`);
    console.log(` Dados: ${config.dataDir}`);
    console.log(` Dono dos tokens ML/Shopee: ${isOwner(broker) ? 'SIM (conectores do Claude pedem o token aqui)' : 'não'}`);
    console.log(` Neste computador:   http://localhost:${config.port}`);
    for (const u of lanUrls()) console.log(` Outras estações:    ${u}`);
    console.log(' Para parar: feche esta janela ou Ctrl+C.\n');
    await runSync(state.db, state.provider).then(() => state.mode === 'marketplaces' && state.provider instanceof MarketplacesProvider
      ? processAutomaticInvoices(state.db, broker, state.provider, config.dataDir) : null).catch(() => {});
  });
  // Sincronização (o provedor de marketplaces respeita intervalos por canal) e expiração de sessões
  setInterval(() => {
    runSync(state.db, state.provider).then(() => state.mode === 'marketplaces' && state.provider instanceof MarketplacesProvider
      ? processAutomaticInvoices(state.db, broker, state.provider, config.dataDir) : null).catch(() => {});
  }, 60_000).unref();
  // Notas da Shopee que esperavam os minutos que ela exige depois da autorização
  let enviandoNotas = false;
  setInterval(() => {
    if (enviandoNotas || state.mode !== 'marketplaces' || !(state.provider instanceof MarketplacesProvider)) return;
    enviandoNotas = true;
    const prov = state.provider;
    sendWaitingShopee(state.db, prov, config.dataDir).catch(e => console.error('[nota shopee]', e?.message))
      .then(() => confirmarEntregas(state.db, prov, config.dataDir)).catch(e => console.error('[confirmar nota]', e?.message)).finally(() => { enviandoNotas = false; });
  }, 15_000).unref();
  // Marca a coleta dos pedidos com nota aceita, nas lojas com a opção ligada
  let organizando = false;
  setInterval(() => {
    if (organizando || state.mode !== 'marketplaces' || !(state.provider instanceof MarketplacesProvider)) return;
    organizando = true;
    organizarEnvios(state.db, state.provider).catch(e => console.error('[organizar envio]', e?.message)).finally(() => { organizando = false; });
  }, 15_000).unref();
  setInterval(() => { try { co.expireStaleSessions(state.db, OPTS()); } catch {} }, 30_000).unref();
  // Resposta automática fora do expediente: a cada 2 min (não faz nada se estiver desligada ou no expediente)
  setInterval(() => { const src = messagesFor(state); if (src) ar.runAutoReply(state.db, src).catch(e => console.error('[resposta automática]', e.message)); }, 120_000).unref();
  // Mantém as cadeias de token vivas (Shopee: refresh vale 30 dias; ML: 6 meses) quando este sistema é o responsável.
  const keepAlive = async () => {
    if (!isOwner(broker)) return;
    for (const a of broker.accounts().filter(x => x.channel === 'mercadolivre' || x.channel === 'shopee' || (x.channel === 'tiktok' && !!x.refresh_token && broker.tiktokOwned())))
      if (a.expires_at < Date.now() / 1000) await broker.getToken(a.channel, a.name).catch(e => console.error('[token]', a.channel, a.name, e.message));
  };
  setTimeout(keepAlive, 15_000).unref(); setInterval(keepAlive, 3 * 3600_000).unref();
  setInterval(() => { try { pr.cleanupLabels(state.db, config.dataDir, pr.LABEL_RETENTION_DAYS); } catch {} }, 6 * 3600_000).unref();
  const stop = () => { server.close(); try { state.db.close(); } catch {} process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}
