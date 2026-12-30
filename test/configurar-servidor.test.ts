// Configurador do servidor: baixa de qualquer PC (só administrador) e o arquivo se protege quando roda fora do servidor.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { hostname, networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';

test('configurador do servidor: administrador baixa pela rede, operador não', async () => {
  process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'cfgsrv-'));
  const { createApp } = await import('../src/server.ts');
  const { openDb } = await import('../src/db.ts');
  const { login, hashPassword } = await import('../src/domain/auth.ts');
  const db = openDb(':memory:'); const ts = new Date().toISOString();
  for (const [u, r] of [['adm', 'administrador'], ['op', 'operador']]) db.prepare('INSERT INTO users(username, name, role, pass_hash, created_at) VALUES (?,?,?,?,?)').run(u, u, r, hashPassword('teste123'), ts);
  const app = createApp({ db, provider: {} as any, broker: {} as any, mode: 'demo' });
  await new Promise<void>(r => app.listen(0, '0.0.0.0', r));
  try {
    // pelo IP da rede o servidor vê um endereço que não é 127.0.0.1, como numa estação
    const ip = Object.values(networkInterfaces()).flat().find(i => i && i.family === 'IPv4' && !i.internal)?.address ?? '127.0.0.1';
    const get = (u?: string) => fetch(`http://${ip}:${(app.address() as any).port}/api/servidor/configurar-servidor.cmd`, { headers: u ? { cookie: `ezoo_sess=${login(db, u, 'teste123', null, 1).token}` } : {} });
    const ok = await get('adm'); assert.equal(ok.status, 200);
    assert.match(ok.headers.get('content-disposition') ?? '', /Configurar-servidor\.cmd/); assert.match(await ok.text(), /-EncodedCommand/);
    assert.equal((await get('op')).status, 403); assert.equal((await get()).status, 401);
  } finally { app.close(); app.closeAllConnections(); }
});

test('configurador do servidor: em outro PC avisa e só segue digitando SERVIDOR', { skip: process.platform !== 'win32' }, async () => {
  const { serverSetupCmd } = await import('../src/server.ts');
  const dir = join(mkdtempSync(join(tmpdir(), 'cfgsrv-')), "Área d'água"); mkdirSync(dir);
  const ps1 = join(dir, 'falso.ps1'); writeFileSync(ps1, "Write-Host 'RODOU'");
  const vazio = mkdtempSync(join(tmpdir(), 'cfgsrv-'));
  const roda = (alvo: string, servidor: string, digita: string) => {
    const f = join(vazio, 'c.cmd'); const txt = serverSetupCmd(alvo, servidor, 'http://1.2.3.4:3000/x.cmd');
    assert.ok(Math.max(...txt.split('\r\n').map(l => l.length)) < 8000, 'linha cabe no limite do .cmd'); writeFileSync(f, txt);
    return spawnSync('cmd.exe', ['/d', '/c', f], { input: digita + '\r\n', encoding: 'utf8', env: { ...process.env, LOCALAPPDATA: vazio } }).stdout;
  };
  const aqui = roda(ps1, hostname(), ''); assert.match(aqui, /RODOU/); assert.doesNotMatch(aqui, /ATENCAO/);
  const nega = roda(ps1, 'OUTRO-PC', ''); assert.match(nega, /ATENCAO/); assert.match(nega, /1\.2\.3\.4/); assert.doesNotMatch(nega, /RODOU/);
  assert.match(roda(ps1, 'OUTRO-PC', 'SERVIDOR'), /RODOU/);
  const sem = roda(join(dir, 'nao-existe.ps1'), 'OUTRO-PC', ''); assert.match(sem, /nao esta instalado aqui/); assert.doesNotMatch(sem, /RODOU/);
});
