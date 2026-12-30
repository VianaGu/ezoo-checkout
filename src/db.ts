import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { ROOT } from './config.ts';

export type DB = DatabaseSync;

export function openDb(file: string): DB {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
  migrate(db);
  return db;
}

export function migrate(db: DB): string[] {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const dir = join(ROOT, 'src', 'migrations');
  const done = new Set((db.prepare('SELECT name FROM schema_migrations').all() as any[]).map(r => r.name));
  const applied: string[] = [];
  for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
    if (done.has(f)) continue;
    tx(db, () => {
      db.exec(readFileSync(join(dir, f), 'utf8'));
      db.prepare('INSERT INTO schema_migrations(name, applied_at) VALUES (?, ?)').run(f, now());
    });
    applied.push(f);
  }
  return applied;
}

/** Transação exclusiva de escrita (BEGIN IMMEDIATE). Reentrante: se já houver transação, apenas executa. */
export function tx<T>(db: DB, fn: () => T): T {
  if ((db as any).isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { try { db.exec('ROLLBACK'); } catch {} throw e; }
}

export const now = () => new Date().toISOString();

export function audit(db: DB, a: { userId?: number | null; stationId?: number | null; action: string; entity?: string; entityId?: string | number; details?: unknown }) {
  db.prepare('INSERT INTO audit_events(at, user_id, station_id, action, entity, entity_id, details) VALUES (?,?,?,?,?,?,?)')
    .run(now(), a.userId ?? null, a.stationId ?? null, a.action, a.entity ?? null, a.entityId != null ? String(a.entityId) : null,
      a.details != null ? JSON.stringify(a.details) : null);
}

export function getSetting(db: DB, key: string, def = ''): string {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as any;
  return r ? r.value : def;
}
export function setSetting(db: DB, key: string, value: string) {
  db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}
