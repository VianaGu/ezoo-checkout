// Corrige um defeito da @treeunfe/shared no Windows: ela procura a própria pasta com '@treeunfe/shared'
// (barra normal) num caminho com barras invertidas, não acha e cai em node_modules/resources (inexistente),
// quebrando o carregamento dos certificados ICP-Brasil e dos schemas XSD. Roda no postinstall; é idempotente.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'node_modules', '@treeunfe', 'shared', 'dist');
const MARK = '/*ezoo-win-path*/';
let patched = 0;
for (const f of ['index.mjs', 'index.cjs']) {
  const p = join(root, f);
  if (!existsSync(p)) continue;
  let s = readFileSync(p, 'utf8');
  if (s.includes(MARK)) continue;
  const before = s;
  s = s.replace(/(function findPackageRoot(?:\$1)?\(currentDir\) \{)/g, `$1 ${MARK} currentDir = String(currentDir).split('\\\\').join('/');`);
  if (s !== before) { writeFileSync(p, s); patched++; }
}
console.log(`patch-treeunfe: ${patched} arquivo(s) corrigido(s)`);
