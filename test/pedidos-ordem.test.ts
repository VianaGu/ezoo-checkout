// Menu "Ordem" da tela Pedidos.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { listOrdersTab, ORDENS } from '../src/domain/orders-view.ts';

test('Pedidos: menu Ordem ordena por prazo, itens, SKU e nº, nos dois sentidos', () => {
  const db = openDb(':memory:');
  const ts = new Date().toISOString();
  db.prepare("INSERT INTO shops(id, source, platform, external_id, name) VALUES (1,'t','mercado','a','beta')").run();
  const mk = (num: string, deadlineH: number, sku: string, qty: number) => {
    const dl = new Date(Date.now() + deadlineH * 3600_000).toISOString();
    const o = Number(db.prepare("INSERT INTO orders(source, shop_id, external_id, order_number, platform, status, fulfill_external, deadline_at, content_hash, synced_at, first_seen_at) VALUES ('t',1,?,?,'mercado','pronto',0,?,'h',?,?)").run('E' + num, num, dl, ts, ts).lastInsertRowid);
    const l = Number(db.prepare('INSERT INTO order_lines(order_id, external_line_id, commercial_sku, name, qty) VALUES (?,?,?,?,?)').run(o, 'L' + num, sku, 'x', qty).lastInsertRowid);
    const p = Number(db.prepare('INSERT INTO packages(order_id, volume_no, volume_total) VALUES (?,1,1)').run(o).lastInsertRowid);
    db.prepare('INSERT INTO package_lines(package_id, order_line_id, qty) VALUES (?,?,?)').run(p, l, qty);
  };
  mk('P1', 5, 'BBB', 3); mk('P2', 1, 'CCC', 1); mk('P3', 9, 'AAA', 7);
  const adm = { userId: 1, role: 'administrador' as const, stationId: null };
  const nums = (ordem?: string) => listOrdersTab(db, { actor: adm, tab: 'todos', ordem } as any).map((r: any) => r.order_number);
  assert.deepEqual(nums(), ['P2', 'P1', 'P3'], 'padrão: prazo mais urgente primeiro');
  assert.deepEqual(nums('prazo:desc'), ['P3', 'P1', 'P2']);
  assert.deepEqual(nums('itens:desc'), ['P3', 'P1', 'P2']);
  assert.deepEqual(nums('sku_anuncio:asc'), ['P3', 'P1', 'P2']);
  assert.deepEqual(nums('sku_armazem:asc'), ['P3', 'P1', 'P2']);
  assert.deepEqual(nums('pedido:desc'), ['P3', 'P2', 'P1']);
  assert.deepEqual(nums('inexistente:asc'), ['P2', 'P1', 'P3'], 'campo desconhecido = prazo');
  for (const k of Object.keys(ORDENS)) nums(k + ':asc');
});
