// Importa do UpSeller a COMPOSIÇÃO DOS KITS e os CÓDIGOS DE BARRAS dos produtos.
// Linhas: "K > SKU_KIT > SKU_COMPONENTE > QTD"  e  "C > SKU > código1|código2"
import type { DB } from '../db.ts';
import { tx, now, audit } from '../db.ts';

export function importKitsAndCodes(db: DB, text: string, userId?: number) {
  const kits = new Map<string, Map<string, number>>();
  const codes = new Map<string, string[]>();
  for (const raw of text.split(/\r?\n/)) {
    const parts = raw.split(' > ').map(s => s.trim());
    if (parts[0] === 'K' && parts.length >= 4) {
      const k = parts[1].toUpperCase(), c = parts[2].toUpperCase(), n = Math.max(1, Number(parts[3]) | 0);
      if (!kits.has(k)) kits.set(k, new Map());
      kits.get(k)!.set(c, (kits.get(k)!.get(c) ?? 0) + n);
    } else if (parts[0] === 'C' && parts.length >= 3) {
      const list = parts[2].split('|').map(s => s.trim()).filter(s => /^[0-9A-Za-z.-]{4,40}$/.test(s));
      if (list.length) codes.set(parts[1].toUpperCase(), list);
    }
  }
  const st = { kits: 0, kitsUnchanged: 0, kitsMissing: [] as string[], componentsMissing: [] as string[], codes: 0, codesShared: [] as string[], productsMissing: [] as string[] };
  tx(db, () => {
    for (const [kitSku, comps] of kits) {
      const kit = db.prepare('SELECT id FROM kits WHERE sku = ?').get(kitSku) as any;
      if (!kit) { st.kitsMissing.push(kitSku); continue; }
      const resolved: [number, number][] = []; let ok = true;
      for (const [c, n] of comps) {
        const p = db.prepare('SELECT id FROM products WHERE sku = ?').get(c) as any;
        if (!p) { st.componentsMissing.push(`${kitSku}: ${c}`); ok = false; } else resolved.push([p.id, n]);
      }
      if (!ok) continue; // kit incompleto continua bloqueando a conferência
      // mesma composição da versão ativa? não cria versão nova
      const act = db.prepare('SELECT id FROM kit_versions WHERE kit_id = ? AND active = 1').get(kit.id) as any;
      if (act) {
        const cur = (db.prepare('SELECT product_id, qty FROM kit_components WHERE kit_version_id = ?').all(act.id) as any[]).map(r => `${r.product_id}:${r.qty}`).sort().join(',');
        if (cur === resolved.map(([a, b]) => `${a}:${b}`).sort().join(',')) { st.kitsUnchanged++; continue; }
      }
      const ver = ((db.prepare('SELECT MAX(version) v FROM kit_versions WHERE kit_id = ?').get(kit.id) as any).v ?? 0) + 1;
      db.prepare('UPDATE kit_versions SET active = 0 WHERE kit_id = ?').run(kit.id);
      const vid = Number(db.prepare("INSERT INTO kit_versions(kit_id, version, active, created_at, created_by, note) VALUES (?,?,1,?,?, 'importado do UpSeller')").run(kit.id, ver, now(), userId ?? null).lastInsertRowid);
      for (const [pid, n] of resolved) db.prepare('INSERT INTO kit_components(kit_version_id, product_id, qty) VALUES (?,?,?)').run(vid, pid, n);
      st.kits++;
    }
    for (const [sku, list] of codes) {
      const p = db.prepare('SELECT id FROM products WHERE sku = ?').get(sku) as any;
      if (!p) { st.productsMissing.push(sku); continue; }
      for (const code of list) {
        const kind = /^\d{8}$|^\d{12,14}$/.test(code) ? (code.length === 14 ? 'DUN14' : 'EAN') : 'UPSELLER';
        const other = db.prepare('SELECT pr.sku FROM product_barcodes b JOIN products pr ON pr.id = b.product_id WHERE b.code = ? AND b.product_id <> ?').get(code, p.id) as any;
        if (other) st.codesShared.push(`${code}: ${sku} e ${other.sku}`); // fica ambíguo => leitura bloqueada (seguro)
        db.prepare('INSERT OR IGNORE INTO product_barcodes(code, product_id, kind, units) VALUES (?,?,?,1)').run(code, p.id, kind);
        st.codes++;
      }
    }
    audit(db, { userId, action: 'catalogo.kits_codigos_upseller', details: { kits: st.kits, codes: st.codes, kitsMissing: st.kitsMissing.length, componentsMissing: st.componentsMissing.length } });
  });
  return st;
}
