// Extrator LOCAL de esquemas de um arquivo HAR.
// Gera apenas: método, caminho, status, nomes de parâmetros e a FORMA (chaves/tipos) do JSON.
// Nunca imprime valores, cookies, cabeçalhos, tokens nem dados de clientes.
// Uso: node tools/har-schema.mjs <arquivo.har> [--json] [--filter /api/]
import { readFileSync } from 'node:fs';

const file = process.argv[2];
if (!file) { console.error('Uso: node tools/har-schema.mjs <arquivo.har> [--json] [--filter /api/]'); process.exit(1); }
const asJson = process.argv.includes('--json');
const fi = process.argv.indexOf('--filter');
const filter = fi > 0 ? process.argv[fi + 1] : '/api/';

const har = JSON.parse(readFileSync(file, 'utf8'));
const entries = har.log?.entries ?? [];

function shape(v, depth = 0) {
  if (depth > 6) return '…';
  if (v === null) return 'null';
  if (Array.isArray(v)) {
    if (!v.length) return ['(vazio)'];
    // mescla chaves de até 5 elementos para capturar campos opcionais
    if (v.every(x => x && typeof x === 'object' && !Array.isArray(x))) {
      const merged = {};
      for (const x of v.slice(0, 5)) Object.assign(merged, x);
      return [shape(merged, depth + 1)];
    }
    return [shape(v[0], depth + 1)];
  }
  if (typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = shape(v[k], depth + 1);
    return o;
  }
  return typeof v; // string | number | boolean
}

function paramNames(req) {
  const names = new Set();
  const pd = req.postData;
  if (pd?.params?.length) pd.params.forEach(p => names.add(p.name));
  else if (pd?.text) {
    const mt = pd.mimeType || '';
    if (mt.includes('json')) { try { Object.keys(JSON.parse(pd.text)).forEach(k => names.add(k)); } catch {} }
    else if (mt.includes('urlencoded')) new URLSearchParams(pd.text).forEach((_, k) => names.add(k));
  }
  return [...names].sort();
}

const byKey = new Map();
for (const e of entries) {
  let u; try { u = new URL(e.request.url); } catch { continue; }
  if (filter && !u.pathname.includes(filter)) continue;
  const key = `${e.request.method} ${u.host}${u.pathname}`;
  const rec = byKey.get(key) ?? { method: e.request.method, host: u.host, path: u.pathname, count: 0, status: new Set(), query: new Set(), params: new Set(), reqMime: e.request.postData?.mimeType?.split(';')[0] ?? null, resMime: null, response: null };
  rec.count++;
  rec.status.add(e.response.status);
  u.searchParams.forEach((_, k) => rec.query.add(k));
  paramNames(e.request).forEach(p => rec.params.add(p));
  rec.resMime = e.response.content?.mimeType?.split(';')[0] ?? rec.resMime;
  const txt = e.response.content?.text;
  if (!rec.response && txt && (rec.resMime || '').includes('json')) {
    let t = txt; if (e.response.content.encoding === 'base64') t = Buffer.from(txt, 'base64').toString('utf8');
    try { rec.response = shape(JSON.parse(t)); } catch {}
  }
  byKey.set(key, rec);
}

const out = [...byKey.values()].map(r => ({ ...r, status: [...r.status], query: [...r.query].sort(), params: [...r.params].sort() }));
if (asJson) { console.log(JSON.stringify({ totalEntries: entries.length, endpoints: out }, null, 2)); }
else {
  console.log(`Total de requisições no HAR: ${entries.length}`);
  for (const r of out) console.log(`${r.method.padEnd(5)} ${r.path}  [${r.status.join(',')}] x${r.count}  params: ${[...r.query, ...r.params].join(', ') || '-'}`);
}
