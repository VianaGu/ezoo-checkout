import { scryptSync, randomBytes, timingSafeEqual } from 'node:crypto';
import type { DB } from '../db.ts';
import { now, audit } from '../db.ts';
import { AppError } from './errors.ts';
import type { Actor, Role } from './errors.ts';

export function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  const hash = scryptSync(pw, salt, 32);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}
export function verifyPassword(pw: string, stored: string): boolean {
  const [alg, saltHex, hashHex] = stored.split('$');
  if (alg !== 'scrypt') return false;
  const expected = Buffer.from(hashHex, 'hex');
  const got = scryptSync(pw, Buffer.from(saltHex, 'hex'), expected.length);
  return timingSafeEqual(expected, got);
}

export function login(db: DB, username: string, password: string, stationId: number | null, hours: number) {
  const u = db.prepare('SELECT * FROM users WHERE username = ? AND active = 1').get(String(username ?? '').trim().toLowerCase()) as any;
  if (!u || !verifyPassword(String(password ?? ''), u.pass_hash)) {
    audit(db, { action: 'login.falhou', details: { username: String(username ?? '').slice(0, 40) } });
    throw new AppError('LOGIN_INVALIDO', 'Usuário ou senha inválidos.', 401);
  }
  let warehouseId: number | null = null;
  if (stationId) {
    const st = db.prepare('SELECT * FROM stations WHERE id = ? AND active = 1').get(stationId) as any;
    if (!st) throw new AppError('ESTACAO_INVALIDA', 'Estação inválida.', 400);
    warehouseId = st.warehouse_id;
  }
  const token = randomBytes(32).toString('hex');
  const exp = new Date(Date.now() + hours * 3600_000).toISOString();
  db.prepare('INSERT INTO auth_sessions(token, user_id, station_id, warehouse_id, created_at, expires_at) VALUES (?,?,?,?,?,?)').run(token, u.id, stationId, warehouseId, now(), exp);
  audit(db, { userId: u.id, stationId, action: 'login.ok' });
  return { token, expiresAt: exp };
}

export function actorFromToken(db: DB, token: string | undefined): (Actor & { username: string; stationName: string | null; warehouseName: string | null }) | null {
  if (!token) return null;
  const r = db.prepare(`SELECT a.*, u.name, u.username, u.role, u.active, st.name AS station_name, w.name AS warehouse_name
                          FROM auth_sessions a JOIN users u ON u.id = a.user_id LEFT JOIN stations st ON st.id = a.station_id
                          LEFT JOIN warehouses w ON w.id = a.warehouse_id WHERE a.token = ?`).get(token) as any;
  if (!r || !r.active || Date.parse(r.expires_at) < Date.now()) return null;
  return { userId: r.user_id, role: r.role as Role, stationId: r.station_id, name: r.name, username: r.username, stationName: r.station_name, warehouseName: r.warehouse_name };
}

export function logout(db: DB, token: string) { db.prepare('DELETE FROM auth_sessions WHERE token = ?').run(token); }
