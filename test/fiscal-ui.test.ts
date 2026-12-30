import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const fiscalScript = readFileSync(new URL('../public/fiscal.js', import.meta.url), 'utf8');

async function renderManual({ storesAvailable }: { storesAvailable: boolean }) {
  const panel = { innerHTML: '', querySelector: () => ({}), querySelectorAll: () => [] };
  const main = { innerHTML: '', querySelector: () => panel };
  const context = {
    main, URLSearchParams, location: { search: '?aba=manuais' },
    can: () => true,
    esc: (value: unknown) => String(value ?? ''),
    fmtDT: () => '01/12 09:20',
    brl: () => 'R$ 15,00',
    NFE_TAG: () => '<span>NF-e 1 (teste)</span>',
    api: async (path: string) => {
      if (path === '/api/fiscal') return { emitters: [{ id: 1, active: 1 }], shops: [], pendentes: [] };
      if (path === '/api/fiscal/classes') return [];
      if (path === '/api/fiscal/manuais') return [{
        id: 12, order_number: 'MAN-12', razao: 'Empresa teste', ambiente: 2, editavel: 1,
        items: 1, total: 15, notas: [{ id: 13, numero: 1, status: 'autorizada', ambiente: 2 }],
      }];
      assert.equal(path, '/api/fiscal/lojas-fisicas');
      if (!storesAvailable) throw Object.assign(new Error('Rota não encontrada.'), { status: 404, data: { error: 'ROTA' } });
      return [{ id: 1, active: 1 }];
    },
  };
  await runInNewContext(fiscalScript + '\npageFiscal(main);', context);
  return { page: main.innerHTML, orders: panel.innerHTML };
}

test('Pedidos manuais preserva a lista enquanto o servidor ainda não oferece lojas físicas', async () => {
  const { page, orders } = await renderManual({ storesAvailable: false });
  assert.match(page, /Notas fiscais/);
  assert.match(orders, /Reinicie o servidor para usar lojas físicas/);
  assert.match(orders, /MAN-12/);
  assert.match(orders, /data-manual-doc="12\|13"/);
  assert.match(orders, /data-new-physical-store disabled/);
  assert.match(orders, /data-new-order disabled/);
  assert.doesNotMatch(orders, /data-physical-percentage/);
  assert.doesNotMatch(orders, /data-manual-edit/);
});

test('Pedidos manuais permite criar loja e pedido com o servidor atualizado', async () => {
  const { orders } = await renderManual({ storesAvailable: true });
  assert.doesNotMatch(orders, /Reinicie o servidor para usar lojas físicas/);
  assert.match(orders, /data-new-physical-store\s*>/);
  assert.match(orders, /data-new-order\s*>/);
  assert.doesNotMatch(orders, /percentual/i);
});

async function enviarDevolucoes(total: number, responde: (n: number, body: any, parar: () => void) => any) {
  const lotes: number[] = []; const parar: any = {}; const el: any = { textContent: '' };
  const root = { querySelector: (s: string) => s === '[data-dev-parar]' ? parar : el };
  const context: any = {
    addEventListener() {}, removeEventListener() {}, esc: String,
    modal: (_: string, o: any) => new Promise(r => o.onOpen(root, r)),
    api: async (_: string, { body }: any) => { lotes.push(body.ids.length); assert.equal(body.quantidade, body.ids.length); assert.equal(body.producao, 'DEVOLVER'); return responde(lotes.length, body, () => parar.onclick({ target: {} })); },
    prontas: Array.from({ length: total }, (_, i) => ({ id: i + 1, numero: i + 1 })),
  };
  const r = await runInNewContext(fiscalScript + "\nfiscalDevolucaoEnviar(prontas, 'DEVOLVER');", context);
  return { lotes, res: r.res as any[], aviso: r.aviso as string };
}
const sai = (body: any, status = 'autorizada') => body.ids.map((id: number) => ({ id, ok: true, doc: { status } }));

test('devolução em massa: manda todos os lotes em sequência, sem repetir nota', async () => {
  const r = await enviarDevolucoes(105, (_, b) => sai(b));
  assert.deepEqual(r.lotes, [20, 20, 20, 20, 20, 5]); assert.equal(new Set(r.res.map(x => x.id)).size, 105); assert.equal(r.aviso, '');
});
test('devolução em massa: para a pedido, em lote todo recusado e sem resposta; lote mudado não para', async () => {
  let r = await enviarDevolucoes(100, (n, b, parar) => { if (n === 2) parar(); return sai(b); });
  assert.equal(r.lotes.length, 2); assert.match(r.aviso, /a seu pedido.*60 nota/);
  r = await enviarDevolucoes(100, (_, b) => sai(b, 'rejeitada'));
  assert.equal(r.lotes.length, 1); assert.match(r.aviso, /nenhuma nota.*80 nota/);
  r = await enviarDevolucoes(60, n => { if (n) throw Object.assign(new Error('x'), { status: 0 }); });
  assert.equal(r.lotes.length, 1); assert.match(r.res[0].erro, /pode ter saído/); assert.match(r.aviso, /40 nota/);
  r = await enviarDevolucoes(60, (n, b) => { if (n === 1) throw Object.assign(new Error('mudou'), { status: 409 }); return sai(b); });
  assert.equal(r.lotes.length, 3); assert.equal(r.res.filter(x => x.ok).length, 40); assert.equal(r.aviso, '');
});
