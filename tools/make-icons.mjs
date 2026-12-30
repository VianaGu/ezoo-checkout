// Gera public/icon.ico e public/icon-192.png / icon-512.png sem dependências (rasterização simples).
import { deflateSync } from 'node:zlib';
import { writeFileSync } from 'node:fs';

function draw(S) {
  const px = Buffer.alloc(S * S * 4);
  const set = (x, y, [r, g, b]) => { const i = (y * S + x) * 4; px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = 255; };
  const u = v => (v / 128) * S;
  const inRound = (x, y, x0, y0, x1, y1, rad) => {
    if (x < x0 || x > x1 || y < y0 || y > y1) return false;
    const cx = Math.min(Math.max(x, x0 + rad), x1 - rad), cy = Math.min(Math.max(y, y0 + rad), y1 - rad);
    return (x - cx) ** 2 + (y - cy) ** 2 <= rad ** 2;
  };
  const distSeg = (x, y, ax, ay, bx, by) => { const dx = bx - ax, dy = by - ay; const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy))); return Math.hypot(x - ax - t * dx, y - ay - t * dy); };
  const G = [15, 61, 46], Y = [244, 197, 66];
  for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) {
    const X = x + 0.5, Yy = y + 0.5;
    if (!inRound(X, Yy, 0, 0, S, S, u(28))) continue;
    let c = G;
    if (inRound(X, Yy, u(26), u(40), u(102), u(98), u(6))) c = Y;
    if (Math.abs(Yy - u(52)) < u(2.5) && X > u(26) && X < u(102)) c = G;
    if (distSeg(X, Yy, u(46), u(72), u(58), u(84)) < u(4.5) || distSeg(X, Yy, u(58), u(84), u(82), u(58)) < u(4.5)) c = G;
    if (distSeg(X, Yy, u(40), u(30), u(88), u(30)) < u(3)) c = Y;
    set(x, y, c);
  }
  return px;
}
function crc32(buf) { let c, crc = ~0; for (const b of buf) { c = (crc ^ b) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; } return ~crc >>> 0; }
function chunk(type, data) { const l = Buffer.alloc(4); l.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td)); return Buffer.concat([l, td, c]); }
function png(S) {
  const px = draw(S); const rows = Buffer.alloc((S * 4 + 1) * S);
  for (let y = 0; y < S; y++) { rows[y * (S * 4 + 1)] = 0; px.copy(rows, y * (S * 4 + 1) + 1, y * S * 4, (y + 1) * S * 4); }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(S, 0); ihdr.writeUInt32BE(S, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
const out = new URL('../public/', import.meta.url);
writeFileSync(new URL('icon-192.png', out), png(192));
writeFileSync(new URL('icon-512.png', out), png(512));
const sizes = [16, 32, 48, 256]; const imgs = sizes.map(png);
const head = Buffer.alloc(6 + 16 * sizes.length); head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(sizes.length, 4);
let off = head.length;
sizes.forEach((s, i) => { const e = 6 + i * 16; head[e] = s >= 256 ? 0 : s; head[e + 1] = s >= 256 ? 0 : s; head.writeUInt16LE(1, e + 4); head.writeUInt16LE(32, e + 6); head.writeUInt32LE(imgs[i].length, e + 8); head.writeUInt32LE(off, e + 12); off += imgs[i].length; });
writeFileSync(new URL('icon.ico', out), Buffer.concat([head, ...imgs]));
console.log('Ícones gerados em public/');
