import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'ezoo-emitindo-'));
const { createApp, buildState } = await import('../src/server.ts');
const { hashPassword } = await import('../src/domain/auth.ts');
const { TokenBroker } = await import('../src/channels/broker.ts');

test('emitindo agora e enviando ao marketplace: cada nota no seu grupo; operador não vê', async () => {
  const state = buildState(new TokenBroker(process.env.DATA_DIR!), 'marketplaces', () => ':memory:'); const db = state.db;
  for (const [u, r] of [['sup-em', 'supervisor'], ['op-em', 'operador']]) db.prepare("INSERT INTO users(username,name,role,pass_hash,active,created_at) VALUES (?,?,?,?,1,'t')").run(u, u, r, hashPassword('senha-de-teste-1'));
  db.exec("INSERT INTO shops(id,source,platform,external_id,name) VALUES (90,'marketplaces','shopee','90','viva'),(91,'marketplaces','mercado','91','ml')");
  db.exec("INSERT INTO nfe_emitters(id,cnpj,razao,ie,crt,uf,cmun,xmun,lgr,nro,bairro,cep,created_at,updated_at) VALUES (50,'11222333000181','T','1',1,'SP','3550308','SP','R','1','B','01001000','t','t')");
  let k = 0; const agora = new Date().toISOString();
  const caso = (nome: string, o: { fila?: string; erro?: string; nota?: string; envio?: string; shop?: number; status?: string }) => {
    const shop = o.shop ?? 90;
    const oid = Number(db.prepare("INSERT INTO orders(source,shop_id,external_id,order_number,platform,status,content_hash,synced_at) VALUES ('marketplaces',?,?,?,?,?,'h','t')").run(shop, nome, nome, shop === 91 ? 'mercado' : 'shopee', o.status ?? 'pronto').lastInsertRowid);
    if (o.fila) db.prepare('INSERT INTO nfe_auto_queue(order_id,status,attempts,last_error,updated_at) VALUES (?,?,1,?,?)').run(oid, o.fila, o.erro ?? null, agora);
    if (o.nota) { const d = Number(db.prepare("INSERT INTO nfe_documents(order_id,emitter_id,ambiente,serie,numero,chave,c_nf,status,valor_total,created_at,updated_at) VALUES (?,50,1,1,?,?,'1',?,10,?,?)").run(oid, ++k, 'c' + k, o.nota, agora, agora).lastInsertRowid);
      if (o.envio) db.prepare('INSERT INTO nfe_marketplace_delivery(document_id,status,attempts,updated_at) VALUES (?,?,1,?)').run(d, o.envio, agora); }
  };
  caso('auto', { fila: 'processando' }); caso('auto-com-nota', { fila: 'processando', nota: 'processando', erro: 'SEFAZ' }); caso('manual', { nota: 'processando' });
  caso('espera', { fila: 'pendente' }); caso('parado', { fila: 'bloqueada' });
  caso('vai', { fila: 'emitida', nota: 'autorizada', envio: 'pendente' }); caso('indo', { nota: 'autorizada', envio: 'enviando' });
  caso('ml', { nota: 'autorizada', envio: 'processando', shop: 91 }); caso('falhou', { nota: 'autorizada', envio: 'erro' });
  caso('foi', { nota: 'autorizada', envio: 'enviado' }); caso('cancelado', { nota: 'autorizada', envio: 'pendente', status: 'cancelado' });
  const app = createApp(state); await new Promise<void>(r => app.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(app.address() as any).port}`;
  const entra = async (u: string) => { const r = await fetch(url + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: u, password: 'senha-de-teste-1', stationId: null }) }); return (r.headers.get('set-cookie') ?? '').split(';')[0]; };
  try {
    const r = await fetch(url + '/api/fiscal/emitindo', { headers: { Cookie: await entra('sup-em') } }); assert.equal(r.status, 200);
    const d: any = await r.json(); const nomes = (g: any) => g.itens.map((i: any) => i.pedido).sort();
    assert.deepEqual(nomes(d.emitindo), ['auto', 'auto-com-nota', 'manual']); assert.equal(d.emitindo.total, 3);
    assert.equal(d.emitindo.itens.find((i: any) => i.pedido === 'auto-com-nota').detalhe, 'SEFAZ');
    assert.deepEqual(nomes(d.fila), ['espera']); assert.equal(d.revisar, 1);
    assert.deepEqual(nomes(d.enviando), ['indo', 'vai']); assert.deepEqual(nomes(d.confirmar), ['ml']); assert.deepEqual(nomes(d.falhas), ['falhou']);
    assert.equal(d.enviadasUltimaHora, 1);
    assert.equal((await fetch(url + '/api/fiscal/emitindo', { headers: { Cookie: await entra('op-em') } })).status, 403);
  } finally { app.close(); app.closeAllConnections(); }
});
