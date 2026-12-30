import type { DB } from '../db.ts';
import { AppError } from './errors.ts';
import type { Actor } from './errors.ts';

/** Lojas liberadas para o login. null = todas (administrador, ou usuário sem restrição cadastrada). */
export function allowedShops(db: DB, actor: Actor | undefined): { platform: string; name: string }[] | null {
  if (!actor || actor.role === 'administrador') return null;
  const rows = db.prepare('SELECT platform, name FROM user_shops WHERE user_id = ?').all(actor.userId) as any[];
  return rows.length ? rows : null;
}

/** Trecho SQL que limita aos pedidos das lojas liberadas. Usa os apelidos o (orders) e s (shops). */
export function shopScope(db: DB, actor: Actor | undefined, o = 'o', s = 's'): { sql: string | null; args: any[] } {
  if (!allowedShops(db, actor)) return { sql: null, args: [] };
  return { sql: `EXISTS (SELECT 1 FROM user_shops us WHERE us.user_id = ? AND us.platform = ${o}.platform AND us.name = ${s}.name)`, args: [actor!.userId] };
}

/** Igual a shopScope, mas sempre devolve um trecho usável em WHERE ("1=1" quando não há restrição). */
export function shopWhere(db: DB, actor: Actor | undefined, o = 'o', s = 's') {
  const sc = shopScope(db, actor, o, s);
  return { sql: sc.sql ?? '1=1', args: sc.args };
}

export function canSeeOrder(db: DB, actor: Actor | undefined, orderId: number): boolean {
  const sc = shopScope(db, actor);
  if (!sc.sql) return true;
  return !!db.prepare(`SELECT 1 FROM orders o JOIN shops s ON s.id = o.shop_id WHERE o.id = ? AND ${sc.sql}`).get(orderId, ...sc.args);
}

export function assertOrderAllowed(db: DB, actor: Actor | undefined, orderId: number) {
  if (!canSeeOrder(db, actor, orderId)) throw new AppError('LOJA_NAO_LIBERADA', 'Este pedido é de uma loja que não está liberada para o seu login.', 403);
}

export function assertPackageAllowed(db: DB, actor: Actor | undefined, packageId: number) {
  const p = db.prepare('SELECT order_id FROM packages WHERE id = ?').get(packageId) as any;
  if (p) assertOrderAllowed(db, actor, p.order_id);
}

/** Lojas cadastradas de cada usuário (para a tela de usuários). */
export function userShopsMap(db: DB): Record<number, string[]> {
  const out: Record<number, string[]> = {};
  for (const r of db.prepare('SELECT user_id, platform, name FROM user_shops ORDER BY platform, name').all() as any[]) (out[r.user_id] ??= []).push(`${r.platform}:${r.name}`);
  return out;
}

export function setUserShops(db: DB, userId: number, shops: string[]) {
  db.prepare('DELETE FROM user_shops WHERE user_id = ?').run(userId);
  const ins = db.prepare('INSERT OR IGNORE INTO user_shops(user_id, platform, name) VALUES (?,?,?)');
  for (const s of shops) { const i = String(s).indexOf(':'); if (i > 0) ins.run(userId, String(s).slice(0, i), String(s).slice(i + 1)); }
}
