// Etiquetas guardadas do UpSeller e modelo de etiqueta do TikTok.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, utimesSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import * as sl from '../src/domain/saved-labels.ts';
import { cleanupLabels } from '../src/domain/printing.ts';
import { setUserShops } from '../src/domain/shop-access.ts';
import { renderLabelDocument } from '../src/domain/label-template.ts';
import { saveStation, listStations } from '../src/domain/admin.ts';

const adm = { userId: 1, role: 'administrador' as const, stationId: null } as any, op = { userId: 90, role: 'operador' as const, stationId: null } as any;
function setup() {
  const db = openDb(':memory:'), dir = mkdtempSync(join(tmpdir(), 'etq-')); mkdirSync(join(dir, 'etiquetas'));
  const ts = new Date().toISOString();
  db.prepare("INSERT INTO users(id, username, name, role, pass_hash, created_at) VALUES (1,'a','A','administrador','x',?),(90,'op','Op','operador','x',?)").run(ts, ts);
  db.prepare("INSERT INTO shops(id, source, platform, external_id, name) VALUES (1,'t','shopee','a','omega pet'),(2,'t','mercado','b','beta')").run();
  const o = db.prepare("INSERT INTO orders(source, shop_id, external_id, order_number, platform, status, fulfill_external, deadline_at, content_hash, synced_at, first_seen_at) VALUES ('t',?,?,?,?,'pronto',0,?,'h',?,?)");
  o.run(1, 'sp:x:S1', 'S1', 'shopee', ts, ts, ts); o.run(1, 'sp:x:S2', 'S2', 'shopee', ts, ts, ts);
  o.run(2, 'ml:beta:551', '900', 'mercado', ts, ts, ts); o.run(2, 'ml:beta:552', '901', 'mercado', ts, ts, ts);
  const it = [['UP01', 'S1', 'shopee', 'LB Gestão - Shopee', 'BR1'], ['UP02', 'S2', 'shopee', 'LB Gestão - Shopee', 'BR2'], ['UP03', 'S3', 'shopee', 'LB Gestão - Shopee', 'BR3'],
    ['UP04', '111', 'mercado', 'Beta - ML', '551'], ['UP05', '112', 'mercado', 'Beta - ML', '552'], ['UP06', 'S9', 'shopee', 'Moreno - Shopee', 'BR9'], ['UP07', 'S8', 'shopee', 'Moreno - Shopee', 'BR8']]
    .map(([up, number, platform, shop, tracking]) => ({ up, number, platform, shop, tracking, at: '2026-12-01T10:00:00-03:00' }));
  for (const i of it.slice(0, 6)) writeFileSync(sl.savedLabelFile(dir, i.up), '%PDF-1.4 teste'); // UP07 sem arquivo
  writeFileSync(sl.manifestFile(dir), JSON.stringify([...it, { up: '../x', number: '1', platform: 'shopee', shop: 'z' }]));
  return { db, dir };
}

test('etiquetas guardadas: importa só as que têm PDF e acha a loja pelos pedidos em comum', () => {
  const { db, dir } = setup();
  const r = sl.importSavedLabels(db, dir)!;
  assert.equal(r.saved, 6); assert.equal(r.missing, 1);
  assert.equal(existsSync(sl.manifestFile(dir)), false); assert.equal(sl.importSavedLabels(db, dir), null, 'segunda vez não faz nada');
  const l = sl.listSavedLabels(db, adm, dir, {});
  assert.equal(l.total, 6);
  assert.equal(l.rows.find(x => x.up === 'UP03')!.shop, 'omega pet'); assert.equal(l.rows.find(x => x.up === 'UP05')!.shop, 'beta');
  assert.equal(l.rows.find(x => x.up === 'UP06')!.shop, 'Moreno - Shopee', 'loja fora do Checkout mantém o nome do UpSeller');
  assert.equal(sl.listSavedLabels(db, adm, dir, { q: 'br3' }).rows[0].orderNumber, 'S3');
  assert.deepEqual([sl.listSavedLabels(db, adm, dir, { limit: 0 }).total, sl.listSavedLabels(db, adm, dir, { limit: 0 }).rows.length], [6, 0]);
  rmSync(dir, { recursive: true });
});

test('etiquetas guardadas: loja do login, motivo, auditoria e limpeza de 90 dias', () => {
  const { db, dir } = setup(); sl.importSavedLabels(db, dir);
  setUserShops(db, 90, ['mercado:beta']);
  assert.equal(sl.listSavedLabels(db, op, dir, {}).total, 2);
  assert.throws(() => sl.getSavedLabel(db, op, dir, 'UP01'), /não liberada/);
  assert.throws(() => sl.openSavedLabel(db, op, dir, 'UP04', ''), /motivo/);
  assert.throws(() => sl.getSavedLabel(db, adm, dir, '../x'), /não encontrada/);
  assert.match(sl.openSavedLabel(db, op, dir, 'UP04', 'rasgou').documentUrl, /saved-labels\/UP04\/document/);
  assert.equal((db.prepare("SELECT COUNT(*) n FROM audit_events WHERE action = 'impressao.etiqueta_guardada'").get() as any).n, 1);
  const html = renderLabelDocument([sl.getSavedLabel(db, adm, dir, 'UP04').page], { layout: 'so_oficial' });
  assert.match(html, /data-pdf="\/api\/saved-labels\/UP04\/file"/); assert.doesNotMatch(html, /CONTEÚDO DO VOLUME|<table class="vitems"/);
  const velho = new Date(Date.now() - 91 * 86400_000);
  utimesSync(sl.savedLabelFile(dir, 'UP01'), velho, velho); db.prepare("UPDATE saved_labels SET saved_at = ? WHERE up_number = 'UP01'").run(velho.toISOString());
  assert.equal(cleanupLabels(db, dir), 1);
  assert.equal(existsSync(sl.savedLabelFile(dir, 'UP01')), false); assert.equal(sl.listSavedLabels(db, adm, dir, {}).total, 5);
  rmSync(dir, { recursive: true });
});

test('modelo do TikTok: sem escolha sai igual ao geral; escolhido vale só para o TikTok', () => {
  const p = (platform: string) => ({ jobId: 1, seq: 1, total: 1, batchCode: 'E', batchAt: new Date().toISOString(), source: 'oficial', hasFile: true, isReprint: false, orderNumber: 'A', platform, shop: 's', volumeNo: 1, volumeTotal: 1, tracking: 'T', checkStatus: 'pendente', checkedBy: null, responsible: null, items: [] }) as any;
  assert.match(renderLabelDocument([p('tiktok')], { layout: 'vertical', layoutTiktok: null }), /<div class="vsheet"/);
  assert.match(renderLabelDocument([p('tiktok')], { layout: 'vertical', layoutTiktok: 'combinada' }), /CONTEÚDO DO VOLUME/);
  for (const c of ['mercado', 'amazon', 'shein']) assert.match(renderLabelDocument([p(c)], { layout: 'vertical', layoutTiktok: 'combinada' }), /<div class="vsheet"/);
  const db = openDb(':memory:'); const ts = new Date().toISOString();
  db.prepare("INSERT INTO users(id, username, name, role, pass_hash, created_at) VALUES (1,'a','A','administrador','x',?)").run(ts);
  saveStation(db, adm, { name: 'B1' }); const st = () => (listStations(db) as any[]).find(x => x.name === 'B1');
  assert.equal(st().label_layout_tiktok, null);
  saveStation(db, adm, { id: st().id, name: 'B1', labelLayoutTiktok: 'so_oficial' }); assert.equal(st().label_layout_tiktok, 'so_oficial');
  saveStation(db, adm, { id: st().id, name: 'B1' }); assert.equal(st().label_layout_tiktok, 'so_oficial', 'tela antiga não apaga');
});
