// Diagnóstico: gera a etiqueta da Shopee num formato e mostra SÓ o tipo de arquivo e o tamanho da página (sem conteúdo).
// Uso: node tools/teste-etiqueta-shopee.ts <loja> <order_sn> [NORMAL_AIR_WAYBILL|THERMAL_AIR_WAYBILL]
import { createHmac } from 'node:crypto';
import { inflateRawSync, inflateSync } from 'node:zlib';
import { config } from '../src/config.ts';
import { TokenBroker } from '../src/channels/broker.ts';
import { ShopeeChannel } from '../src/providers/shopee.ts';

const [loja, sn, tipo] = process.argv.slice(2);
const broker = new TokenBroker(config.dataDir);
const acc = broker.account('shopee', loja)!;
const ch = new ShopeeChannel(broker) as any;
const app = broker.app('shopee');
const tr = await ch.call(acc, 'GET', 'logistics/get_tracking_number', { order_sn: sn });

function zipEntries(b: Buffer) {
  let e = -1; for (let i = b.length - 22; i >= 0; i--) if (b.readUInt32LE(i) === 0x06054b50) { e = i; break; }
  const out: { name: string; data: Buffer }[] = []; let o = b.readUInt32LE(e + 16);
  for (let k = 0; k < b.readUInt16LE(e + 10); k++) {
    const m = b.readUInt16LE(o + 10), cs = b.readUInt32LE(o + 20), nl = b.readUInt16LE(o + 28), xl = b.readUInt16LE(o + 30), cl = b.readUInt16LE(o + 32), lo = b.readUInt32LE(o + 42);
    const name = b.toString('utf8', o + 46, o + 46 + nl);
    const ln = b.readUInt16LE(lo + 26), lx = b.readUInt16LE(lo + 28); const raw = b.subarray(lo + 30 + ln + lx, lo + 30 + ln + lx + cs);
    out.push({ name, data: m === 8 ? inflateRawSync(raw) : raw }); o += 46 + nl + xl + cl;
  }
  return out;
}
function pdfInfo(d: Buffer) {
  let txt = d.toString('latin1');
  const extra: string[] = [];
  const marker = 'stream';
  let pos = 0;
  while ((pos = txt.indexOf(marker, pos)) >= 0) {
    if (txt.slice(pos - 3, pos) === 'end') { pos += 6; continue; }
    let start = pos + marker.length;
    if (txt[start] === '\r') start++;
    if (txt[start] === '\n') start++;
    const end = txt.indexOf('endstream', start); if (end < 0) break;
    try { extra.push(inflateSync(d.subarray(start, end)).toString('latin1')); } catch { /* não comprimido */ }
    pos = end + 9;
  }
  const all = txt + '\n' + extra.join('\n');
  const boxes = [...all.matchAll(/\/MediaBox\s*\[\s*([\d.\s-]+)\]/g)].map(x => x[1].trim().split(/\s+/).map(Number))
    .map(([a, b, c, e]) => `${((c - a) * 25.4 / 72).toFixed(0)}x${((e - b) * 25.4 / 72).toFixed(0)}mm`);
  return `PDF, páginas: ${(all.match(/\/Type\s*\/Page(?!s)/g) ?? []).length}, tamanhos: ${[...new Set(boxes)].join(', ') || '?'}`;
}
const describe = (d: Buffer) => d.subarray(0, 4).toString() === '%PDF' ? pdfInfo(d)
  : d.toString('latin1', 0, 300).includes('^XA') ? 'ZPL (texto da Zebra)' : d.subarray(0, 4).toString('hex');

for (const type of tipo ? [tipo] : ['NORMAL_AIR_WAYBILL']) {
  try {
    await ch.call(acc, 'POST', 'logistics/create_shipping_document', {}, { order_list: [{ order_sn: sn, tracking_number: tr.tracking_number, shipping_document_type: type }] });
    for (let i = 0; i < 10; i++) { const st = await ch.call(acc, 'POST', 'logistics/get_shipping_document_result', {}, { order_list: [{ order_sn: sn, shipping_document_type: type }] }); if (st.result_list?.[0]?.status === 'READY') break; await new Promise(r => setTimeout(r, 1500)); }
    const t = await broker.getToken('shopee', acc.name); const path = '/api/v2/logistics/download_shipping_document'; const ts = Math.floor(Date.now() / 1000);
    const sign = createHmac('sha256', String(app.partner_key)).update(`${app.partner_id}${path}${ts}${t.access_token}${acc.external_id}`).digest('hex');
    const r = await fetch(`${app.host}${path}?partner_id=${app.partner_id}&timestamp=${ts}&access_token=${t.access_token}&shop_id=${acc.external_id}&sign=${sign}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ shipping_document_type: type, order_list: [{ order_sn: sn }] }) });
    const d = Buffer.from(await r.arrayBuffer());
    if (d.subarray(0, 2).toString() === 'PK') for (const e of zipEntries(d)) console.log(type, '-> ZIP com', e.name, '=>', describe(e.data));
    else { console.log(type, '->', r.headers.get('content-type'), '=>', describe(d)); }
  } catch (e: any) { console.log(type, 'erro:', e.message); }
}
