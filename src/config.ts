import { join } from 'node:path';
import { homedir } from 'node:os';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));

// Carrega .env simples (CHAVE=valor) da raiz, sem dependências.
const envFile = join(ROOT, '.env');
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

function defaultDataDir(): string {
  // Fora do OneDrive de propósito: SQLite + sincronização de nuvem = risco de corrupção.
  const base = process.env.LOCALAPPDATA || join(homedir(), '.local', 'share');
  return join(base, 'ezoo-checkout', 'data');
}

export const config = {
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '0.0.0.0',
  dataDir: process.env.DATA_DIR || defaultDataDir(),
  provider: (process.env.ORDER_PROVIDER || 'mock') as 'mock' | 'upseller',
  // Sessão de conferência expira após N minutos sem atividade.
  checkoutIdleMinutes: Number(process.env.CHECKOUT_IDLE_MINUTES || 15),
  loginHours: Number(process.env.LOGIN_HOURS || 12),
  timezone: 'America/Sao_Paulo',
};

export function isCloudSyncedPath(p: string): boolean {
  return /onedrive|dropbox|google drive|icloud/i.test(p);
}
