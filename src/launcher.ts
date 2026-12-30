// Abre o Checkout como aplicativo de desktop (janela própria, sem barra do navegador).
//   node src/launcher.ts --servidor        -> liga o servidor neste PC (se ainda não estiver rodando) e abre a janela
//   node src/launcher.ts --url http://IP:3000 -> estação: só abre a janela apontando para o servidor do galpão
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { config, ROOT } from './config.ts';

const args = process.argv.slice(2);
const isServer = args.includes('--servidor');
const urlArg = args[args.indexOf('--url') + 1];
const stationFile = join(ROOT, 'estacao-servidor.txt');

async function healthy(url: string) {
  try { const r = await fetch(url + '/api/health', { signal: AbortSignal.timeout(1500) }); return r.ok; } catch { return false; }
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

function openAppWindow(url: string) {
  const target = url + '/pedidos';
  if (process.platform === 'win32') {
    // Edge vem com o Windows; --app abre janela de aplicativo. Chrome como alternativa.
    const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const pf = process.env.ProgramFiles ?? 'C:\\Program Files';
    const candidates = [join(pf86, 'Microsoft\\Edge\\Application\\msedge.exe'), join(pf, 'Microsoft\\Edge\\Application\\msedge.exe'),
      join(pf, 'Google\\Chrome\\Application\\chrome.exe'), join(pf86, 'Google\\Chrome\\Application\\chrome.exe'),
      join(process.env.LOCALAPPDATA ?? '', 'Google\\Chrome\\Application\\chrome.exe')];
    const exe = candidates.find(p => existsSync(p));
    // Perfil próprio = instância separada do navegador, para o --kiosk-printing valer (impressão direta na impressora padrão)
    const profile = join(process.env.LOCALAPPDATA ?? ROOT, 'ezoo-checkout', 'janela-app');
    if (exe) { spawn(exe, [`--app=${target}`, `--user-data-dir=${profile}`, '--kiosk-printing', '--window-size=1400,900', '--autoplay-policy=no-user-gesture-required', '--no-first-run'], { detached: true, stdio: 'ignore' }).unref(); return; }
    spawn('cmd', ['/c', 'start', '', target], { detached: true, stdio: 'ignore' }).unref();
  } else if (process.platform === 'darwin') spawn('open', [target], { detached: true, stdio: 'ignore' }).unref();
  else spawn('xdg-open', [target], { detached: true, stdio: 'ignore' }).unref();
}

async function main() {
  if (isServer) {
    const url = `http://localhost:${config.port}`;
    if (!(await healthy(url))) {
      console.log('Ligando o servidor do Checkout…');
      // Nova janela de console com o log do servidor (fechar a janela = desligar o servidor)
      const serverTs = join(ROOT, 'src', 'server.ts');
      if (process.platform === 'win32') {
        // Janela de console própria, minimizada e com título: mostra o log/endereços; fechar = desligar o servidor.
        const cmdLine = `/d /c start "Checkout - SERVIDOR (nao feche)" /min "${process.execPath}" --disable-warning=ExperimentalWarning "${serverTs}"`;
        spawn(process.env.ComSpec || 'cmd.exe', [cmdLine], { cwd: ROOT, detached: true, stdio: 'ignore', windowsVerbatimArguments: true }).unref();
      } else {
        spawn(process.execPath, ['--disable-warning=ExperimentalWarning', serverTs], { cwd: ROOT, detached: true, stdio: 'ignore' }).unref();
      }
      for (let i = 0; i < 40 && !(await healthy(url)); i++) await sleep(500);
      if (!(await healthy(url))) { console.error('O servidor não respondeu. Rode "npm start" para ver o erro.'); process.exit(1); }
    }
    openAppWindow(url);
    return;
  }
  let url = urlArg && urlArg.startsWith('http') ? urlArg : (existsSync(stationFile) ? readFileSync(stationFile, 'utf8').trim() : '');
  if (!url) { console.error('Informe o endereço do servidor: abrir-estacao.bat http://IP-DO-SERVIDOR:3000'); process.exit(1); }
  url = url.replace(/\/+$/, '');
  if (urlArg) writeFileSync(stationFile, url);
  if (!(await healthy(url))) console.warn(`Aviso: servidor ${url} não respondeu agora. A janela abrirá mesmo assim; verifique se o PC servidor está ligado.`);
  openAppWindow(url);
}
main();
