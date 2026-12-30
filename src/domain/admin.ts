// Consultas e cadastros de apoio: pedidos, catálogo, kits, histórico, dashboard, supervisão, configurações.
import type { DB } from '../db.ts';
import { shopScope, shopWhere, userShopsMap, setUserShops, assertPackageAllowed } from './shop-access.ts';
import { tx, now, audit } from '../db.ts';
import { AppError, requireRole } from './errors.ts';
import type { Actor } from './errors.ts';
import { hashPassword } from './auth.ts';

export function listOrders(db: DB, q: { search?: string; status?: string; limit?: number; actor?: Actor }) {
  const where: string[] = []; const args: any[] = [];
  const sc = shopScope(db, q.actor); if (sc.sql) { where.push(sc.sql); args.push(...sc.args); }
  if (q.search) { where.push('(o.order_number LIKE ? OR p.tracking_code LIKE ? OR s.name LIKE ?)'); const s = `%${q.search}%`; args.push(s, s, s); }
  if (q.status) { where.push('p.check_status = ?'); args.push(q.status); }
  return db.prepare(`SELECT p.id AS package_id, p.volume_no, p.volume_total, p.tracking_code, p.check_status, p.print_status, p.ship_status,
                            o.order_number, o.platform, o.status AS order_status, o.fulfill_external, o.deadline_at, o.synced_at, s.name AS shop_name,
                            (SELECT GROUP_CONCAT(ol.qty || 'x ' || ol.commercial_sku, ', ') FROM package_lines pl JOIN order_lines ol ON ol.id = pl.order_line_id WHERE pl.package_id = p.id) AS items
                       FROM packages p JOIN orders o ON o.id = p.order_id JOIN shops s ON s.id = o.shop_id
                      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                      ORDER BY (o.status = 'pronto' AND o.fulfill_external = 0) DESC, CASE p.check_status WHEN 'em_conferencia' THEN 0 WHEN 'pendente' THEN 1 WHEN 'excecao' THEN 2 ELSE 3 END, o.deadline_at
                      LIMIT ?`).all(...args, Math.min(q.limit ?? 300, 1000));
}

export function listProducts(db: DB) {
  const rows = db.prepare('SELECT * FROM products ORDER BY name, variant').all() as any[];
  for (const r of rows) r.barcodes = db.prepare('SELECT code, kind, units FROM product_barcodes WHERE product_id = ?').all(r.id);
  const mappings = db.prepare(`SELECT m.*, p.sku AS product_sku, k.sku AS kit_sku FROM sku_mappings m LEFT JOIN products p ON p.id = m.product_id
                                 LEFT JOIN kits k ON k.id = m.kit_id ORDER BY m.platform, m.commercial_sku`).all();
  return { products: rows, mappings };
}

export function saveProduct(db: DB, actor: Actor, b: any) {
  // nome curto padrão = simplificado
  requireRole(actor, 'supervisor');
  const sku = String(b.sku ?? '').trim().toUpperCase(); const name = String(b.name ?? '').trim();
  if (!sku || !name) throw new AppError('DADOS', 'SKU e nome são obrigatórios.', 400);
  return tx(db, () => {
    const ex = db.prepare('SELECT id FROM products WHERE sku = ?').get(sku) as any;
    let id: number;
    if (ex) { db.prepare('UPDATE products SET name = ?, variant = ?, image_url = COALESCE(?, image_url), active = ? WHERE id = ?').run(name, b.variant || null, b.imageUrl || null, b.active === false ? 0 : 1, ex.id); id = ex.id; }
    else id = Number(db.prepare('INSERT INTO products(sku, name, variant, image_url, created_at) VALUES (?,?,?,?,?)').run(sku, name, b.variant || null, b.imageUrl || null, now()).lastInsertRowid);
    audit(db, { userId: actor.userId, action: ex ? 'produto.alterado' : 'produto.criado', entity: 'product', entityId: id, details: { sku } });
    return { id };
  });
}

export function addBarcode(db: DB, actor: Actor, productId: number, b: any) {
  requireRole(actor, 'supervisor');
  const code = String(b.code ?? '').trim(); const units = Math.max(1, Number(b.units ?? 1) | 0);
  if (!/^[0-9A-Za-z\-]{4,40}$/.test(code)) throw new AppError('DADOS', 'Código inválido.', 400);
  const others = db.prepare('SELECT p.sku FROM product_barcodes b JOIN products p ON p.id = b.product_id WHERE b.code = ? AND b.product_id <> ?').all(code, productId) as any[];
  db.prepare('INSERT OR REPLACE INTO product_barcodes(code, product_id, kind, units) VALUES (?,?,?,?)').run(code, productId, b.kind || 'EAN', units);
  audit(db, { userId: actor.userId, action: 'codigo.vinculado', entity: 'product', entityId: productId, details: { code, units } });
  return { ok: true, warning: others.length ? `Atenção: código também vinculado a ${others.map(o => o.sku).join(', ')} — leituras dele serão bloqueadas como ambíguas.` : null };
}

export function removeBarcode(db: DB, actor: Actor, productId: number, code: string) {
  requireRole(actor, 'supervisor');
  db.prepare('DELETE FROM product_barcodes WHERE product_id = ? AND code = ?').run(productId, code);
  audit(db, { userId: actor.userId, action: 'codigo.removido', entity: 'product', entityId: productId, details: { code } });
  return { ok: true };
}

export function saveMapping(db: DB, actor: Actor, b: any) {
  requireRole(actor, 'supervisor');
  const platform = String(b.platform ?? '').trim(); const sku = String(b.commercialSku ?? '').trim();
  if (!platform || !sku) throw new AppError('DADOS', 'Plataforma e SKU do anúncio são obrigatórios.', 400);
  const findProduct = (s: string) => db.prepare('SELECT id FROM products WHERE sku = ?').get(s.trim().toUpperCase()) as any;
  const findKit = (s: string) => db.prepare('SELECT id FROM kits WHERE sku = ?').get(s.trim().toUpperCase()) as any;
  let product = b.productSku ? findProduct(String(b.productSku)) : null;
  let kit = b.kitSku ? findKit(String(b.kitSku)) : null;
  // digitou o SKU de um kit no campo de produto (ou o contrário): usa o que existir com esse SKU
  if (b.productSku && !product && !kit) kit = findKit(String(b.productSku));
  if (b.kitSku && !kit && !product) product = findProduct(String(b.kitSku));
  if (!!product === !!kit) throw new AppError('DADOS', 'Informe um SKU físico OU um kit existente.', 400);
  // O anúncio pode trazer o SKU com espaço/quebra de linha escondida ("KIT-X\n"): o pedido guarda assim, então o vínculo
  // é gravado também para essas formas, senão o pedido continua sem vínculo.
  const raw = String(b.commercialSku ?? '');
  const hidden = (db.prepare(`SELECT DISTINCT ol.commercial_sku s FROM order_lines ol JOIN orders o ON o.id = ol.order_id
    WHERE o.platform = ? AND ol.commercial_sku <> ? AND trim(ol.commercial_sku, ' ' || char(9) || char(10) || char(13)) = ?`).all(platform, sku, sku) as any[]).map(r => r.s);
  const forms = [...new Set([sku, ...(raw !== sku ? [raw] : []), ...hidden])];
  const save = db.prepare(`INSERT INTO sku_mappings(platform, commercial_sku, product_id, kit_id, verified, created_at) VALUES (?,?,?,?,?,?)
              ON CONFLICT(platform, commercial_sku) DO UPDATE SET product_id = excluded.product_id, kit_id = excluded.kit_id, verified = excluded.verified`);
  tx(db, () => { for (const f of forms) save.run(platform, f, product?.id ?? null, kit?.id ?? null, b.verified ? 1 : 0, now()); });
  audit(db, { userId: actor.userId, action: 'vinculo.salvo', entity: 'sku_mapping', entityId: `${platform}:${sku}`, details: b });
  return { ok: true };
}

export function listKits(db: DB) {
  const kits = db.prepare('SELECT * FROM kits ORDER BY name').all() as any[];
  for (const k of kits) {
    k.versions = db.prepare('SELECT * FROM kit_versions WHERE kit_id = ? ORDER BY version DESC').all(k.id);
    for (const v of k.versions) v.components = db.prepare('SELECT c.qty, p.sku, p.name, p.variant FROM kit_components c JOIN products p ON p.id = c.product_id WHERE c.kit_version_id = ?').all(v.id);
  }
  return kits;
}

/** Nova versão de composição: a anterior é desativada mas preservada; sessões antigas guardam snapshot próprio. */
export function saveKitVersion(db: DB, actor: Actor, b: any) {
  requireRole(actor, 'supervisor');
  const sku = String(b.sku ?? '').trim().toUpperCase(); const name = String(b.name ?? '').trim();
  const comps = (Array.isArray(b.components) ? b.components : []).map((c: any) => ({ sku: String(c.sku).trim().toUpperCase(), qty: Number(c.qty) | 0 }));
  if (!sku || !name || !comps.length || comps.some((c: any) => c.qty < 1)) throw new AppError('DADOS', 'Informe SKU, nome e componentes com quantidade ≥ 1.', 400);
  return tx(db, () => {
    let kit = db.prepare('SELECT * FROM kits WHERE sku = ?').get(sku) as any;
    if (!kit) kit = { id: Number(db.prepare('INSERT INTO kits(sku, name, created_at) VALUES (?,?,?)').run(sku, name, now()).lastInsertRowid) };
    else db.prepare('UPDATE kits SET name = ? WHERE id = ?').run(name, kit.id);
    const ver = ((db.prepare('SELECT MAX(version) v FROM kit_versions WHERE kit_id = ?').get(kit.id) as any).v ?? 0) + 1;
    db.prepare('UPDATE kit_versions SET active = 0 WHERE kit_id = ?').run(kit.id);
    const vid = Number(db.prepare('INSERT INTO kit_versions(kit_id, version, active, created_at, created_by, note) VALUES (?,?,1,?,?,?)').run(kit.id, ver, now(), actor.userId, b.note || null).lastInsertRowid);
    for (const c of comps) {
      const p = db.prepare('SELECT id FROM products WHERE sku = ?').get(c.sku) as any;
      if (!p) throw new AppError('DADOS', `Produto ${c.sku} não existe no catálogo.`, 400);
      db.prepare('INSERT INTO kit_components(kit_version_id, product_id, qty) VALUES (?,?,?)').run(vid, p.id, c.qty);
    }
    audit(db, { userId: actor.userId, action: 'kit.nova_versao', entity: 'kit', entityId: kit.id, details: { sku, version: ver, comps } });
    return { kitId: kit.id, version: ver };
  });
}

export function history(db: DB, q: { search?: string; limit?: number; actor?: Actor }) {
  const s = q.search ? `%${q.search}%` : null;
  const sc = shopWhere(db, q.actor, 'o', 'sh');
  const sessions = db.prepare(`SELECT cs.id, cs.status, cs.started_at, cs.finished_at, cs.error_count, cs.finish_note, u.name AS operator, st.name AS station,
                                      o.order_number, p.volume_no, p.volume_total, p.tracking_code, p.id AS package_id, sh.name AS shop_name, p.print_status,
                                      (SELECT SUM(expected) FROM checkout_lines WHERE session_id = cs.id) AS units
                                 FROM checkout_sessions cs JOIN users u ON u.id = cs.user_id LEFT JOIN stations st ON st.id = cs.station_id
                                 JOIN packages p ON p.id = cs.package_id JOIN orders o ON o.id = p.order_id JOIN shops sh ON sh.id = o.shop_id
                                WHERE (? IS NULL OR o.order_number LIKE ? OR p.tracking_code LIKE ? OR u.name LIKE ?) AND ${sc.sql}
                                ORDER BY cs.id DESC LIMIT ?`).all(s, s, s, s, ...sc.args, Math.min(q.limit ?? 200, 1000));
  return sessions;
}

export function sessionDetail(db: DB, id: number, actor?: Actor) {
  const pk = db.prepare('SELECT package_id FROM checkout_sessions WHERE id = ?').get(id) as any;
  if (pk) assertPackageAllowed(db, actor, pk.package_id);
  const scans = db.prepare(`SELECT se.*, p.sku, u.name AS operator FROM scan_events se LEFT JOIN products p ON p.id = se.product_id LEFT JOIN users u ON u.id = se.user_id WHERE se.session_id = ? ORDER BY se.id`).all(id);
  const prints = db.prepare(`SELECT j.*, (SELECT json_group_array(json_object('n', a.attempt_no, 'status', a.status, 'driver', a.driver, 'error', a.error, 'at', a.created_at)) FROM print_attempts a WHERE a.job_id = j.id) AS attempts
                               FROM print_jobs j WHERE j.package_id = (SELECT package_id FROM checkout_sessions WHERE id = ?) ORDER BY j.id`).all(id) as any[];
  for (const p of prints) p.attempts = JSON.parse(p.attempts);
  return { scans, prints };
}

export function auditLog(db: DB, limit = 200) {
  return db.prepare(`SELECT a.*, u.name AS user_name, st.name AS station_name FROM audit_events a LEFT JOIN users u ON u.id = a.user_id
                       LEFT JOIN stations st ON st.id = a.station_id ORDER BY a.id DESC LIMIT ?`).all(Math.min(limit, 2000));
}

function pct(sorted: number[], p: number) { if (!sorted.length) return null; const i = Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1); return sorted[i]; }

export function dashboard(db: DB, days = 1, actor?: Actor) {
  const since = new Date(Date.now() - days * 86400_000).toISOString();
  const sc = shopWhere(db, actor, 'o', 'sh');
  // as contagens abaixo respeitam as lojas liberadas para o login
  const PKG = 'JOIN orders o ON o.id = p.order_id JOIN shops sh ON sh.id = o.shop_id';
  const done = db.prepare(`SELECT cs.user_id, u.name, cs.error_count, cs.started_at, cs.finished_at, (SELECT SUM(expected) FROM checkout_lines WHERE session_id = cs.id) AS units
                             FROM checkout_sessions cs JOIN users u ON u.id = cs.user_id JOIN packages p ON p.id = cs.package_id ${PKG}
                            WHERE cs.status = 'concluida' AND cs.finished_at >= ? AND ${sc.sql}`).all(since, ...sc.args) as any[];
  const byOp = new Map<string, any>();
  for (const s of done) {
    const o = byOp.get(s.name) ?? { operator: s.name, volumes: 0, units: 0, firstPass: 0, times: [] as number[] };
    o.volumes++; o.units += s.units ?? 0; if (!s.error_count) o.firstPass++;
    o.times.push((Date.parse(s.finished_at) - Date.parse(s.started_at)) / 1000); byOp.set(s.name, o);
  }
  const operators = [...byOp.values()].map(o => { const t = o.times.sort((a: number, b: number) => a - b); return { operator: o.operator, volumes: o.volumes, units: o.units, firstPassRate: o.volumes ? o.firstPass / o.volumes : null, medianSec: pct(t, 0.5), p90Sec: pct(t, 0.9) }; });
  const allT = done.map(s => (Date.parse(s.finished_at) - Date.parse(s.started_at)) / 1000).sort((a, b) => a - b);
  const SE = `JOIN checkout_sessions cs ON cs.id = se.session_id JOIN packages p ON p.id = cs.package_id ${PKG}`;
  const errorsByType = db.prepare(`SELECT se.result, COUNT(*) n FROM scan_events se ${SE} WHERE se.result <> 'ok' AND se.created_at >= ? AND ${sc.sql} GROUP BY se.result ORDER BY n DESC`).all(since, ...sc.args);
  const errorsBySku = db.prepare(`SELECT COALESCE(pr.sku, se.code) AS sku, se.result, COUNT(*) n FROM scan_events se LEFT JOIN products pr ON pr.id = se.product_id ${SE}
                                   WHERE se.result <> 'ok' AND se.created_at >= ? AND ${sc.sql} GROUP BY 1, 2 ORDER BY n DESC LIMIT 15`).all(since, ...sc.args);
  const pending = db.prepare(`SELECT p.check_status, COUNT(*) n FROM packages p ${PKG} WHERE o.status = 'pronto' AND o.fulfill_external = 0 AND ${sc.sql} GROUP BY 1`).all(...sc.args);
  const reprints = (db.prepare(`SELECT COUNT(*) n FROM print_jobs j JOIN packages p ON p.id = j.package_id ${PKG} WHERE j.is_reprint = 1 AND j.created_at >= ? AND ${sc.sql}`).get(since, ...sc.args) as any).n;
  const printFailures = (db.prepare(`SELECT COUNT(*) n FROM print_attempts a JOIN print_jobs j ON j.id = a.job_id JOIN packages p ON p.id = j.package_id ${PKG} WHERE a.status = 'falhou' AND a.created_at >= ? AND ${sc.sql}`).get(since, ...sc.args) as any).n;
  const syncFailures = (db.prepare("SELECT COUNT(*) n FROM sync_runs WHERE status = 'falhou' AND started_at >= ?").get(since) as any).n;
  const lastSync = db.prepare("SELECT * FROM sync_runs ORDER BY id DESC LIMIT 1").get() as any;
  const openExceptions = (db.prepare(`SELECT COUNT(*) n FROM checkout_exceptions e JOIN packages p ON p.id = e.package_id ${PKG} WHERE e.status = 'aberta' AND ${sc.sql}`).get(...sc.args) as any).n;
  return {
    since, totals: { volumes: done.length, units: done.reduce((a, s) => a + (s.units ?? 0), 0), firstPassRate: done.length ? done.filter(s => !s.error_count).length / done.length : null, medianSec: pct(allT, 0.5), p90Sec: pct(allT, 0.9) },
    operators, errorsByType, errorsBySku, pending, reprints, printFailures, syncFailures, lastSync, openExceptions,
  };
}

export function supervision(db: DB, actor?: Actor) {
  const sc = shopWhere(db, actor, 'o', 'sh');
  const exceptions = db.prepare(`SELECT e.*, o.order_number, p.volume_no, p.volume_total, p.tracking_code, sh.name AS shop_name, u.name AS requested_by_name, r.name AS resolved_by_name
                                   FROM checkout_exceptions e JOIN packages p ON p.id = e.package_id JOIN orders o ON o.id = p.order_id JOIN shops sh ON sh.id = o.shop_id
                                   LEFT JOIN users u ON u.id = e.requested_by LEFT JOIN users r ON r.id = e.resolved_by WHERE ${sc.sql} ORDER BY e.status, e.id DESC LIMIT 200`).all(...sc.args);
  const active = db.prepare(`SELECT cs.id, cs.started_at, cs.last_activity_at, u.name AS operator, st.name AS station, o.order_number, p.volume_no, p.volume_total,
                                    (SELECT SUM(checked) FROM checkout_lines WHERE session_id = cs.id) AS checked, (SELECT SUM(expected) FROM checkout_lines WHERE session_id = cs.id) AS expected
                               FROM checkout_sessions cs JOIN users u ON u.id = cs.user_id LEFT JOIN stations st ON st.id = cs.station_id
                               JOIN packages p ON p.id = cs.package_id JOIN orders o ON o.id = p.order_id JOIN shops sh ON sh.id = o.shop_id WHERE cs.status = 'ativa' AND ${sc.sql} ORDER BY cs.started_at`).all(...sc.args);
  const failedPrints = db.prepare(`SELECT j.id, j.created_at, o.order_number, p.volume_no, p.volume_total, st.name AS station,
                                          (SELECT error FROM print_attempts WHERE job_id = j.id ORDER BY attempt_no DESC LIMIT 1) AS error
                                     FROM print_jobs j JOIN packages p ON p.id = j.package_id JOIN orders o ON o.id = p.order_id JOIN shops sh ON sh.id = o.shop_id LEFT JOIN stations st ON st.id = j.station_id
                                    WHERE j.status = 'falhou' AND ${sc.sql} ORDER BY j.id DESC`).all(...sc.args);
  return { exceptions, active, failedPrints };
}

export function listStations(db: DB) { return db.prepare('SELECT s.*, w.name AS warehouse_name FROM stations s LEFT JOIN warehouses w ON w.id = s.warehouse_id ORDER BY s.name').all(); }

const DRIVERS = new Set(['navegador', 'simulado', 'simulado_falha', 'agente_local']);
export function saveStation(db: DB, actor: Actor, b: any) {
  requireRole(actor, 'administrador');
  const name = String(b.name ?? '').trim(); if (!name) throw new AppError('DADOS', 'Nome da estação obrigatório.', 400);
  const driver = DRIVERS.has(b.printerDriver) ? b.printerDriver : 'simulado';
  const fmt = b.labelFormat === 'zpl' ? 'zpl' : 'pdf';
  const wh = (db.prepare('SELECT id FROM warehouses ORDER BY id LIMIT 1').get() as any)?.id ?? null;
  // TikTok: campo ausente (tela antiga) mantém o que estava; vazio = igual ao Mercado Livre
  if (b.id && b.labelLayoutTiktok !== undefined) db.prepare('UPDATE stations SET label_layout_tiktok = ? WHERE id = ?')
    .run(['vertical', 'combinada', 'separada', 'so_oficial'].includes(b.labelLayoutTiktok) ? b.labelLayoutTiktok : null, b.id);
  if (b.id) db.prepare('UPDATE stations SET name = ?, printer_driver = ?, printer_name = ?, label_format = ?, label_size = ?, label_orientation = ?, label_layout = ?, label_layout_shopee = ?, auto_finalize = ?, active = ? WHERE id = ?')
    .run(name, driver, b.printerName || null, fmt, b.labelSize || '100x150', b.labelOrientation || 'retrato', ['so_oficial', 'separada', 'combinada'].includes(b.labelLayout) ? b.labelLayout : 'vertical', ['so_oficial', 'separada', 'vertical'].includes(b.labelLayoutShopee) ? b.labelLayoutShopee : 'combinada', b.autoFinalize ? 1 : 0, b.active === false ? 0 : 1, b.id);
  else db.prepare('INSERT INTO stations(name, warehouse_id, printer_driver, printer_name, label_format, label_size, label_orientation, auto_finalize) VALUES (?,?,?,?,?,?,?,?)')
    .run(name, wh, driver, b.printerName || null, fmt, b.labelSize || '100x150', b.labelOrientation || 'retrato', b.autoFinalize ? 1 : 0);
  audit(db, { userId: actor.userId, action: 'estacao.salva', entity: 'station', entityId: b.id ?? name, details: { driver, fmt } });
  return { ok: true };
}

export function listUsers(db: DB, actor: Actor) {
  requireRole(actor, 'administrador');
  const shops = userShopsMap(db);
  return (db.prepare('SELECT id, username, name, role, active, created_at FROM users WHERE deleted_at IS NULL ORDER BY name').all() as any[]).map(u => ({ ...u, shops: shops[u.id] ?? [] }));
}

/** Troca a senha de um usuário (administrador). Derruba as sessões abertas dele, menos a sessão atual de quem está trocando. */
export function setUserPassword(db: DB, actor: Actor, userId: number, password: unknown, currentToken?: string) {
  requireRole(actor, 'administrador');
  const pw = String(password ?? '');
  if (pw.length < 6) throw new AppError('DADOS', 'A senha precisa ter pelo menos 6 caracteres.', 400);
  const u = db.prepare('SELECT id, username FROM users WHERE id = ? AND deleted_at IS NULL').get(userId) as any;
  if (!u) throw new AppError('NAO_ENCONTRADO', 'Usuário não encontrado.', 404);
  db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(pw), u.id);
  db.prepare('DELETE FROM auth_sessions WHERE user_id = ? AND token <> ?').run(u.id, currentToken ?? '');
  audit(db, { userId: actor.userId, action: 'usuario.senha_alterada', entity: 'user', entityId: u.username });
  return { ok: true };
}

/** Exclui o login: sai da lista e não entra mais. O registro fica para o histórico continuar mostrando quem conferiu. */
export function deleteUser(db: DB, actor: Actor, userId: number) {
  requireRole(actor, 'administrador');
  if (userId === actor.userId) throw new AppError('DADOS', 'Você não pode excluir o seu próprio login.', 400);
  const u = db.prepare('SELECT * FROM users WHERE id = ? AND deleted_at IS NULL').get(userId) as any;
  if (!u) throw new AppError('NAO_ENCONTRADO', 'Usuário não encontrado.', 404);
  if (u.role === 'administrador' && u.active) {
    const admins = (db.prepare("SELECT COUNT(*) n FROM users WHERE role = 'administrador' AND active = 1 AND deleted_at IS NULL").get() as any).n;
    if (admins <= 1) throw new AppError('DADOS', 'Não dá para excluir o único administrador ativo.', 400);
  }
  tx(db, () => {
    // libera o nome de usuário para ser cadastrado de novo
    db.prepare('UPDATE users SET active = 0, deleted_at = ?, username = ? WHERE id = ?').run(now(), `${u.username}#excluido${u.id}`, u.id);
    db.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(u.id);
    db.prepare('DELETE FROM user_shops WHERE user_id = ?').run(u.id);
    audit(db, { userId: actor.userId, action: 'usuario.excluido', entity: 'user', entityId: u.username, details: { name: u.name, role: u.role } });
  });
  return { ok: true };
}
export function saveUser(db: DB, actor: Actor, b: any) {
  requireRole(actor, 'administrador');
  const username = String(b.username ?? '').trim().toLowerCase(); const role = b.role;
  if (!username || !['operador', 'supervisor', 'administrador'].includes(role)) throw new AppError('DADOS', 'Usuário e perfil válidos são obrigatórios.', 400);
  const ex = db.prepare('SELECT id, role FROM users WHERE username = ?').get(username) as any;
  if (ex && ex.role === 'administrador' && role !== 'administrador') {
    // Trocar o perfil de um administrador: nunca o próprio, e nunca deixar o sistema sem administrador ativo.
    if (ex.id === actor.userId) throw new AppError('PERFIL', 'Você não pode tirar o seu próprio perfil de administrador. Peça a outro administrador.', 400);
    const outros = (db.prepare("SELECT count(*) AS n FROM users WHERE role = 'administrador' AND active = 1 AND id <> ?").get(ex.id) as any).n;
    if (!outros) throw new AppError('PERFIL', 'Este é o único administrador ativo. Promova outra pessoa a administrador antes.', 400);
  }
  if (ex) {
    db.prepare('UPDATE users SET name = ?, role = ?, active = ? WHERE id = ?').run(b.name || username, role, b.active === false ? 0 : 1, ex.id);
    if (b.password) db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(hashPassword(String(b.password)), ex.id);
    if (b.active === false) db.prepare('DELETE FROM auth_sessions WHERE user_id = ?').run(ex.id);
  } else {
    if (!b.password || String(b.password).length < 6) throw new AppError('DADOS', 'Senha com pelo menos 6 caracteres.', 400);
    db.prepare('INSERT INTO users(username, name, role, pass_hash, created_at) VALUES (?,?,?,?,?)').run(username, b.name || username, role, hashPassword(String(b.password)), now());
  }
  if (Array.isArray(b.shops)) {
    const uid = (db.prepare('SELECT id FROM users WHERE username = ?').get(username) as any).id;
    setUserShops(db, uid, b.shops.map(String));
  }
  audit(db, { userId: actor.userId, action: 'usuario.salvo', entity: 'user', entityId: username, details: { role, active: b.active !== false, shops: Array.isArray(b.shops) ? b.shops.length || 'todas' : undefined } });
  return { ok: true };
}
