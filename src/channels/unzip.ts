// Extrai o primeiro arquivo de um ZIP (stored ou deflate) — suficiente para a etiqueta ZPL do Mercado Livre.
import { inflateRawSync } from 'node:zlib';

export function unzipFirst(buf: Buffer): Buffer {
  if (buf.readUInt32LE(0) !== 0x04034b50) throw new Error('Arquivo não é ZIP.');
  // Usa o diretório central (tamanhos confiáveis mesmo com data descriptor)
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 66000); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('ZIP sem diretório central.');
  const cd = buf.readUInt32LE(eocd + 16);
  if (buf.readUInt32LE(cd) !== 0x02014b50) throw new Error('ZIP inválido.');
  const method = buf.readUInt16LE(cd + 10), csize = buf.readUInt32LE(cd + 20), local = buf.readUInt32LE(cd + 42);
  const nameLen = buf.readUInt16LE(local + 26), extraLen = buf.readUInt16LE(local + 28);
  const start = local + 30 + nameLen + extraLen;
  const data = buf.subarray(start, start + csize);
  if (method === 0) return Buffer.from(data);
  if (method === 8) return inflateRawSync(data);
  throw new Error(`Compressão ZIP não suportada (${method}).`);
}
