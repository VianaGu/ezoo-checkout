// Diagnóstico: pede o token TikTok ao Checkout ligado e roda a busca de pedidos do Checkout (só leitura). Uso: node tools/diagnostico-tiktok.ts
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os'; import { join } from 'node:path';
import { TokenBroker } from '../src/channels/broker.ts';
import { TikTokChannel } from '../src/providers/tiktok.ts';
const cfg = JSON.parse(readFileSync('C:/tiktok-mcp/config.json', 'utf8'));
const bj = JSON.parse(readFileSync(cfg.token_pelo_checkout, 'utf8'));
const r = await fetch(`${bj.url}/api/broker/token?canal=tiktok&conta=gama&cliente=diagnostico`, { headers: { 'X-Broker-Key': bj.key } });
const t: any = await r.json(); if (!r.ok) { console.log('broker', r.status, t.message); process.exit(1); }
console.log('lojas no Checkout:', JSON.stringify(t.lojas));
const b = new TokenBroker(mkdtempSync(join(tmpdir(), 'diag-')));
b.upsertApp('tiktok', { app_key: cfg.app_key, app_secret: cfg.app_secret, shops: { gama: t.lojas } });
b.upsertAccount('tiktok', 'gama', { externalId: 'x', accessToken: t.access_token, refreshToken: 'nao-usar', expiresAt: t.expira_em });
const ch = new TikTokChannel(b);
try { const os = await ch.listOrders(b.account('tiktok', 'gama')!); console.log('pedidos:', os.length); for (const o of os) console.log(o.externalId, o.status, o.sourceStatus, JSON.stringify(o.lines.map(l => [l.commercialSku, l.qty])), o.deadlineAt); }
catch (e: any) { console.log('ERRO listOrders:', e.message); }
