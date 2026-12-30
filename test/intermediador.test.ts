import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { INTERMEDIADOR_CNPJ, completarIntermediador, sugestaoIntermediador } from '../src/nfe/intermediador.ts';
import { validaCNPJ } from '../src/nfe/montar.ts';

const fakeProv = (falha = false) => ({
  broker: { account: (ch: string, name: string) => ({ name, external_id: '999', ch }) },
  ml: { get: async () => { if (falha) throw new Error('sem rede'); return { id: 900000006, nickname: 'ALFA COMERCIO' }; } },
  sp: { call: async () => ({ shop_name: 'Alfa' }) },
}) as any;

test('CNPJs fixos dos marketplaces são válidos', () => {
  for (const c of Object.values(INTERMEDIADOR_CNPJ)) assert.ok(validaCNPJ(c), c);
});

test('intermediador vem da API e é gravado na loja só quando faltava', async () => {
  const db = openDb(':memory:');
  try {
    db.prepare("INSERT INTO shops(source,platform,external_id,name) VALUES ('marketplaces','mercado','mercadolivre:alfa','alfa')").run();
    db.prepare("INSERT INTO shops(source,platform,external_id,name) VALUES ('marketplaces','shopee','shopee:alfa','alfa')").run();
    db.prepare("INSERT INTO shop_fiscal(shop_id) VALUES (1)").run();
    db.prepare("INSERT INTO shop_fiscal(shop_id, intermed_cnpj, intermed_id) VALUES (2, '35635824000112', 'Minha loja')").run();
    const ml: any = { source: 'marketplaces', platform: 'mercado', shop_name: 'alfa', shop_id: 1, intermed_cnpj: null, intermed_id: null };
    await completarIntermediador(db, fakeProv(), ml);
    assert.equal(ml.intermed_cnpj, '03007331000141');
    assert.equal(ml.intermed_id, 'ALFA COMERCIO');
    assert.deepEqual({ ...db.prepare('SELECT intermed_cnpj c, intermed_id i FROM shop_fiscal WHERE shop_id = 1').get() }, { c: '03007331000141', i: 'ALFA COMERCIO' });
    const sp: any = { source: 'marketplaces', platform: 'shopee', shop_name: 'alfa', shop_id: 2, intermed_cnpj: '35635824000112', intermed_id: 'Minha loja' };
    await completarIntermediador(db, fakeProv(), sp);
    assert.equal(sp.intermed_id, 'Minha loja'); // o que o usuário digitou prevalece
    assert.deepEqual(await sugestaoIntermediador(fakeProv(), 'shopee', 'alfa'), { cnpj: '35635824000112', id: 'Alfa', erro: null });
    const semRede = await sugestaoIntermediador(fakeProv(true), 'mercado', 'alfa');
    assert.equal(semRede.cnpj, '03007331000141'); assert.equal(semRede.id, null); assert.match(semRede.erro!, /sem rede/);
  } finally { db.close(); }
});
