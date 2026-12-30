// QZ Tray: assinatura das mensagens para o QZ Tray reconhecer o Checkout e não pedir "Permitir" a cada impressão.
// O certificado (público) e a chave privada ficam na pasta de dados, em qz/ — nunca em public/ nem no instalador.
// Gerar uma vez: tools/qz-certificado.mjs (usa o openssl). Sem os arquivos, o QZ funciona do mesmo jeito,
// mas mostra a janela de "Permitir" ao conectar.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSign } from 'node:crypto';
import { AppError } from './errors.ts';

const files = (dataDir: string) => ({ cert: join(dataDir, 'qz', 'certificate.pem'), key: join(dataDir, 'qz', 'private-key.pem') });

export function qzCertificate(dataDir: string): string | null {
  const f = files(dataDir);
  return existsSync(f.cert) && existsSync(f.key) ? readFileSync(f.cert, 'utf8') : null;
}

/** Assina com SHA512 + RSA (o que o qz-tray.js espera com setSignatureAlgorithm('SHA512')), em base64. */
export function qzSign(dataDir: string, request: string): string {
  const f = files(dataDir);
  if (!existsSync(f.key)) throw new AppError('QZ_SEM_CERTIFICADO', 'Certificado do QZ Tray não configurado neste servidor.', 404);
  if (typeof request !== 'string' || !request || request.length > 100_000) throw new AppError('DADOS', 'Pedido de assinatura inválido.', 400);
  return createSign('RSA-SHA512').update(request).sign(readFileSync(f.key, 'utf8'), 'base64');
}
