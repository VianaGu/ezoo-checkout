// Exporta / importa a pasta de dados do Checkout (bancos SQLite, cofre de credenciais, certificado A1, configuração).
//   node tools/dados.mjs exportar <pasta-destino> [--com-tokens]   -> cria <pasta-destino>/checkout-dados-AAAA-MM-DD-HHMM/
//     Padrão (sem --com-tokens): os tokens do Mercado Livre, Shopee e UpSeller ficam de fora; no PC novo, reconecte em Conexões.
//     Com --com-tokens: leva os tokens e o PC novo já entra conectado (desligue o antigo, senão um derruba o token do outro).
//   node tools/dados.mjs importar <pasta-da-copia> [--substituir]
// Os bancos são copiados com "VACUUM INTO": a cópia sai consistente mesmo com o servidor ligado. O original nunca é alterado.
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readdirSync, statSync, cpSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const DATA = process.env.DATA_DIR || join(process.env.LOCALAPPDATA || join(homedir(), '.local', 'share'), 'ezoo-checkout', 'data');
const [cmd, alvo, ...flags] = process.argv.slice(2);
const comTokens = flags.includes('--com-tokens');
const substituir = flags.includes('--substituir');
const sai = (msg, code = 1) => { console.error(msg); process.exit(code); };
// não vão: etiquetas já impressas (o sistema baixa de novo) e arquivos auxiliares do SQLite
const PULAR = new Set(['etiquetas']);
const isDb = f => f.endsWith('.db');
const isWal = f => f.endsWith('.db-wal') || f.endsWith('.db-shm');
const temTabela = (db, t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);

/** Limpa a CÓPIA: logins abertos sempre saem; tokens só ficam com --com-tokens. */
function limparCopia(file) {
  const db = new DatabaseSync(file);
  if (temTabela(db, 'auth_sessions')) db.exec('DELETE FROM auth_sessions');
  if (!comTokens) {
    if (temTabela(db, 'channel_accounts')) db.exec("UPDATE channel_accounts SET access_token = NULL, refresh_token = NULL, expires_at = 0, last_error = 'Reconecte esta conta (cópia levada sem tokens).'");
    if (temTabela(db, 'oauth_flows')) db.exec('DELETE FROM oauth_flows');
    if (temTabela(db, 'channel_apps')) {
      for (const r of db.prepare('SELECT channel, config FROM channel_apps').all()) {
        const c = JSON.parse(r.config);
        if ('api_token' in c) { delete c.api_token; db.prepare('UPDATE channel_apps SET config = ? WHERE channel = ?').run(JSON.stringify(c), r.channel); }
      }
    }
  }
  db.exec('VACUUM'); // não deixa o conteúdo apagado nas páginas livres do arquivo
  db.close();
}

if (cmd === 'exportar') {
  if (!alvo) sai('Informe a pasta de destino.');
  if (!existsSync(DATA)) sai(`Pasta de dados não encontrada: ${DATA}`);
  const d = new Date(); const p = n => String(n).padStart(2, '0');
  const dest = join(alvo, `checkout-dados-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${comTokens ? '-com-tokens' : ''}`);
  mkdirSync(dest, { recursive: true });
  for (const f of readdirSync(DATA)) {
    if (PULAR.has(f) || isWal(f) || f.includes('.desativado-')) continue;
    if (f === 'broker.json' && !comTokens) continue; // chave local dos conectores: o PC novo gera outra
    const src = join(DATA, f);
    if (isDb(f)) {
      const db = new DatabaseSync(src, { readOnly: true });
      db.exec(`VACUUM INTO '${join(dest, f).replace(/'/g, "''")}'`);
      db.close();
      limparCopia(join(dest, f));
      console.log(`banco   ${f}`);
    } else {
      cpSync(src, join(dest, f), { recursive: true });
      console.log(`${statSync(src).isDirectory() ? 'pasta  ' : 'arquivo'} ${f}`);
    }
  }
  console.log('');
  console.log(comTokens
    ? 'COM tokens: o PC novo entra conectado. Desligue o servidor deste PC depois de instalar o novo.'
    : 'SEM tokens: no PC novo, reconecte cada conta em Conexões (as chaves dos apps e o certificado A1 foram junto).');
  console.log(`Cópia pronta em: ${dest}`);
} else if (cmd === 'importar') {
  if (!alvo || !existsSync(alvo)) sai('Informe a pasta da cópia (checkout-dados-...).');
  if (!readdirSync(alvo).some(isDb)) sai('Essa pasta não parece uma cópia de dados do Checkout (nenhum .db).');
  if (existsSync(DATA) && readdirSync(DATA).some(isDb)) {
    if (!substituir) sai(`Este PC já tem dados em ${DATA}.\nPara trocar pelos da cópia, rode de novo com --substituir (os atuais são guardados ao lado, renomeados).`);
    const bak = `${DATA}-antes-da-importacao-${Date.now()}`;
    renameSync(DATA, bak);
    console.log(`Dados atuais guardados em: ${bak}`);
  }
  mkdirSync(DATA, { recursive: true });
  cpSync(alvo, DATA, { recursive: true });
  console.log(`Dados importados para: ${DATA}`);
} else {
  sai('Uso: node tools/dados.mjs exportar <pasta> [--com-tokens] | importar <pasta> [--substituir]');
}
