// Gera o certificado próprio do Checkout para o QZ Tray (uma vez por servidor) e, se pedido, libera ele no QZ Tray deste PC.
//   node tools/qz-certificado.mjs            -> gera em <dados>/qz/ se ainda não existir
//   node tools/qz-certificado.mjs --liberar  -> também roda "qz-tray-console --allow" para este PC não perguntar mais
// Precisa do openssl (vem com o Git para Windows). As estações liberam com o certificate.pem baixado de /api/qz/certificate.
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const DATA = process.env.DATA_DIR || join(process.env.LOCALAPPDATA || '.', 'ezoo-checkout', 'data');
const dir = join(DATA, 'qz');
const cert = join(dir, 'certificate.pem'), key = join(dir, 'private-key.pem');
mkdirSync(dir, { recursive: true });

if (existsSync(cert) && existsSync(key)) console.log('Certificado já existe:', cert);
else {
  const candidatos = ['openssl', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe', 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe'];
  const ossl = candidatos.find(c => { try { execFileSync(c, ['version'], { stdio: 'ignore' }); return true; } catch { return false; } });
  if (!ossl) { console.error('openssl não encontrado. Instale o Git para Windows ou gere em outro PC e copie a pasta qz.'); process.exit(1); }
  execFileSync(ossl, ['req', '-x509', '-newkey', 'rsa:2048', '-sha512', '-nodes', '-days', '7300', '-keyout', key, '-out', cert, '-subj', '/CN=Checkout eZoo/O=Grupo eZoo/C=BR'], { stdio: 'ignore' });
  console.log('Certificado gerado:', cert);
}

if (process.argv.includes('--liberar')) {
  const qz = 'C:\\Program Files\\QZ Tray\\qz-tray-console.exe';
  if (!existsSync(qz)) { console.error('QZ Tray não está instalado neste PC.'); process.exit(1); }
  // o qz-tray-console grava a liberação e às vezes não fecha sozinho: espera no máximo 20 s
  try { execFileSync(qz, ['--allow', cert], { stdio: 'ignore', timeout: 20000 }); } catch { /* segue */ }
  console.log('Certificado liberado no QZ Tray deste PC.');
}
