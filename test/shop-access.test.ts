import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { setUserShops } from '../src/domain/shop-access.ts';
import { listOrdersTab, orderCounts } from '../src/domain/orders-view.ts';
import { startCheckout } from '../src/domain/checkout.ts';

test('lojas por login: operador só vê e confere pedidos das lojas liberadas', async () => {
  const db = openDb(':memory:');
  const ts = new Date().toISOString();
  db.prepare("INSERT INTO users(id, username, name, role, pass_hash, created_at) VALUES (90,'op','Op','operador','x',?),(91,'adm','Adm','administrador','x',?)").run(ts, ts);
  db.prepare("INSERT INTO shops(id, source, platform, external_id, name) VALUES (90,'t','mercado','a','beta'),(91,'t','shopee','b','beta'),(92,'t','mercado','c','delta')").run();
  let n = 0;
  for (const [shop, plat] of [[90, 'mercado'], [91, 'shopee'], [92, 'mercado']] as const) {
    n++;
    const o = db.prepare("INSERT INTO orders(source, shop_id, external_id, order_number, platform, status, fulfill_external, deadline_at, content_hash, synced_at, first_seen_at) VALUES ('t',?,?,?,?,'pronto',0,?,'h',?,?)")
      .run(shop, 'E' + n, 'PED' + n, plat, ts, ts, ts);
    db.prepare('INSERT INTO packages(order_id, volume_no, volume_total) VALUES (?,1,1)').run(Number(o.lastInsertRowid));
  }
  const op = { userId: 90, role: 'operador' as const, stationId: null };
  const adm = { userId: 91, role: 'administrador' as const, stationId: null };
  const nums = (a: any) => listOrdersTab(db, { actor: a, tab: 'enviar_hoje' }).map((r: any) => r.order_number).sort();
  assert.deepEqual(nums(op), ['PED1', 'PED2', 'PED3'], 'sem lojas marcadas vê todas');
  setUserShops(db, 90, ['mercado:beta']);
  assert.deepEqual(nums(op), ['PED1'], 'só beta do Mercado Livre, não a beta da Shopee');
  assert.deepEqual(nums(adm), ['PED1', 'PED2', 'PED3'], 'administrador vê todas');
  assert.deepEqual(orderCounts(db, { actor: op }).shops.map((x: any) => x.platform + ':' + x.name), ['mercado:beta']);
  const opts = { idleMinutes: 30 } as any;
  assert.throws(() => startCheckout(db, op, { code: 'PED3' }, opts), (e: any) => e.code === 'LOJA_NAO_LIBERADA');
  const ad = await import('../src/domain/admin.ts');
  assert.deepEqual(ad.dashboard(db, 1, op).pending.map((x: any) => x.n), [1], 'dashboard só conta a loja liberada');
  assert.equal(ad.dashboard(db, 1, adm).pending.reduce((t: number, x: any) => t + x.n, 0), 3);
  ad.supervision(db, op); ad.history(db, { actor: op });
  // pedido liberado passa da checagem de loja (o volume de teste não tem itens, então para depois)
  assert.throws(() => startCheckout(db, op, { code: 'PED1' }, opts), (e: any) => e.code === 'VOLUME_VAZIO');
});

test('usuários: trocar senha e excluir login', async () => {
  const { setUserPassword, deleteUser, listUsers, saveUser, supervision, dashboard } = await import('../src/domain/admin.ts');
  const { login } = await import('../src/domain/auth.ts');
  const db = openDb(':memory:');
  const adm = { userId: 0, role: 'administrador' as const, stationId: null };
  saveUser(db, adm, { username: 'chefe', role: 'administrador', password: 'senha123' });
  saveUser(db, adm, { username: 'maria', role: 'operador', password: 'senha123' });
  const chefe = (listUsers(db, adm) as any[]).find(u => u.username === 'chefe');
  const maria = (listUsers(db, adm) as any[]).find(u => u.username === 'maria');
  const a = { userId: chefe.id, role: 'administrador' as const, stationId: null };
  assert.throws(() => setUserPassword(db, a, maria.id, '123'), (e: any) => e.code === 'DADOS');
  login(db, 'maria', 'senha123', null, 1);
  setUserPassword(db, a, maria.id, 'novaSenha9');
  assert.equal((db.prepare('SELECT COUNT(*) n FROM auth_sessions WHERE user_id = ?').get(maria.id) as any).n, 0, 'sessões antigas derrubadas');
  assert.throws(() => login(db, 'maria', 'senha123', null, 1));
  assert.ok(login(db, 'maria', 'novaSenha9', null, 1).token);
  assert.throws(() => deleteUser(db, a, chefe.id), /próprio/);
  deleteUser(db, a, maria.id);
  assert.ok(!(listUsers(db, adm) as any[]).some(u => u.id === maria.id), 'some da lista');
  assert.throws(() => login(db, 'maria', 'novaSenha9', null, 1));
  saveUser(db, adm, { username: 'maria', role: 'operador', password: 'outra123' }); // nome liberado
  assert.ok(login(db, 'maria', 'outra123', null, 1).token);
  // painéis aceitam o login (sem lojas marcadas = tudo)
  assert.ok(supervision(db, a).exceptions); assert.ok(dashboard(db, 1, a).totals);
});

test('responsável pelo pedido: escolhido na tela e impresso no topo da etiqueta', async () => {
  const { setResponsible, listOrdersTab: lt, responsibleNames } = await import('../src/domain/orders-view.ts');
  const { loadPages, renderLabelDocument } = await import('../src/domain/label-template.ts');
  const db = openDb(':memory:');
  const ts = new Date().toISOString();
  db.prepare("INSERT INTO users(id, username, name, role, pass_hash, created_at) VALUES (90,'op','Op','operador','x',?)").run(ts);
  db.prepare("INSERT INTO shops(id, source, platform, external_id, name) VALUES (90,'t','shopee','a','delta'),(91,'t','mercado','b','beta')").run();
  const mk = (shop: number, plat: string, n: string) => { const o = db.prepare("INSERT INTO orders(source, shop_id, external_id, order_number, platform, status, fulfill_external, deadline_at, content_hash, synced_at, first_seen_at) VALUES ('t',?,?,?,?,'pronto',0,?,'h',?,?)").run(shop, n, n, plat, ts, ts, ts); const oid = Number(o.lastInsertRowid); const p = db.prepare('INSERT INTO packages(order_id, volume_no, volume_total) VALUES (?,1,1)').run(oid); return { oid, pid: Number(p.lastInsertRowid) }; };
  const a = mk(90, 'shopee', 'P1'), b = mk(91, 'mercado', 'P2');
  const op = { userId: 90, role: 'operador' as const, stationId: null };
  setUserShops(db, 90, ['shopee:delta']);
  const r = setResponsible(db, op, [a.oid, b.oid], '  Fulano   Teste ');
  assert.equal(r.updated, 1, 'pedido de loja não liberada é ignorado'); assert.equal(r.name, 'Fulano Teste');
  assert.equal(lt(db, { actor: op }).find((x: any) => x.order_id === a.oid).responsible, 'Fulano Teste');
  assert.ok(responsibleNames(db).includes('Fulano Teste'));
  const job = db.prepare("INSERT INTO print_jobs(package_id, format, status, is_reprint, created_at, updated_at) VALUES (?, 'pdf', 'na_fila', 0, ?, ?)").run(a.pid, ts, ts);
  const html = renderLabelDocument(loadPages(db, [Number(job.lastInsertRowid)]), { layoutShopee: 'combinada' });
  assert.match(html, /Fulano Teste/);
  setResponsible(db, op, [a.oid], '');
  assert.equal(lt(db, { actor: op }).find((x: any) => x.order_id === a.oid).responsible, null, 'nome vazio remove');
});

test('pedidos: filtro por tipo (item único qtd = 1 / qtd > 1 / múltiplos) e impressos no final', () => {
  const db = openDb(':memory:');
  const ts = new Date().toISOString();
  db.prepare("INSERT INTO shops(id, source, platform, external_id, name) VALUES (95,'t','mercado','x','beta')").run();
  const mk = (num: string, linhas: number[], print = 'nenhum') => {
    const o = Number(db.prepare("INSERT INTO orders(source, shop_id, external_id, order_number, platform, status, fulfill_external, deadline_at, content_hash, synced_at, first_seen_at) VALUES ('t',95,?,?,'mercado','pronto',0,?,'h',?,?)").run('E' + num, num, ts, ts, ts).lastInsertRowid);
    const p = Number(db.prepare('INSERT INTO packages(order_id, volume_no, volume_total, print_status) VALUES (?,1,1,?)').run(o, print).lastInsertRowid);
    linhas.forEach((q, i) => { const l = Number(db.prepare("INSERT INTO order_lines(order_id, external_line_id, commercial_sku, name, qty) VALUES (?,?,?,?,?)").run(o, 'L' + i, 'SKU' + i, 'Prod', q).lastInsertRowid); db.prepare('INSERT INTO package_lines(package_id, order_line_id, qty) VALUES (?,?,?)').run(p, l, q); });
  };
  mk('A1', [1], 'enviado'); mk('B2', [3]); mk('C3', [1, 2]);
  const adm = { userId: null, role: 'administrador' as const, stationId: null } as any;
  const nums = (q: any) => listOrdersTab(db, { actor: adm, tab: 'todos', ...q }).map((r: any) => r.order_number);
  assert.deepEqual(nums({ tipo: 'unico1' }), ['A1']);
  assert.deepEqual(nums({ tipo: 'unicoN' }), ['B2']);
  assert.deepEqual(nums({ tipo: 'multi' }), ['C3']);
  assert.deepEqual(nums({ tipo: 'unico1,multi' }).sort(), ['A1', 'C3']);
  assert.equal(nums({ tipo: 'unico1,unicoN,multi' }).length, 3, 'todos marcados = sem filtro');
  assert.equal(orderCounts(db, { actor: adm, tipo: 'multi' }).counts.todos, 1);
  assert.equal(nums({ impressosNoFim: true }).at(-1), 'A1', 'impresso vai para o fim');
});

test('kit explodido: filtro de tipo conta os itens físicos e a etiqueta lista os componentes', async () => {
  const db = openDb(':memory:');
  const ts = new Date().toISOString();
  db.prepare("INSERT INTO shops(id, source, platform, external_id, name) VALUES (96,'t','mercado','y','beta')").run();
  db.prepare("INSERT INTO products(id, sku, name, created_at) VALUES (1,'RACAO-A','Ração A',?),(2,'RACAO-B','Ração B',?)").run(ts, ts);
  db.prepare("INSERT INTO kits(id, sku, name, created_at) VALUES (1,'KIT-AB','Kit A+B',?),(2,'KIT-3A','Kit 3 A',?),(3,'KIT-SEM','Kit sem composição',?)").run(ts, ts, ts);
  db.prepare("INSERT INTO kit_versions(id, kit_id, version, active, created_at) VALUES (1,1,1,1,?),(2,2,1,1,?)").run(ts, ts);
  db.prepare("INSERT INTO kit_components(kit_version_id, product_id, qty) VALUES (1,1,1),(1,2,1),(2,1,3)").run();
  db.prepare("INSERT INTO sku_mappings(platform, commercial_sku, product_id, kit_id, verified, suggested, created_at) VALUES ('mercado','AN-AB',NULL,1,1,0,?),('mercado','AN-3A',NULL,2,1,0,?),('mercado','AN-A',1,NULL,1,0,?),('mercado','AN-SEM',NULL,3,1,0,?)").run(ts, ts, ts, ts);
  const pk: Record<string, number> = {};
  const mk = (num: string, sku: string, q: number) => {
    const o = Number(db.prepare("INSERT INTO orders(source, shop_id, external_id, order_number, platform, status, fulfill_external, deadline_at, content_hash, synced_at, first_seen_at) VALUES ('t',96,?,?,'mercado','pronto',0,?,'h',?,?)").run('E' + num, num, ts, ts, ts).lastInsertRowid);
    const p = pk[num] = Number(db.prepare('INSERT INTO packages(order_id, volume_no, volume_total) VALUES (?,1,1)').run(o).lastInsertRowid);
    const l = Number(db.prepare("INSERT INTO order_lines(order_id, external_line_id, commercial_sku, name, qty) VALUES (?,'L',?,'Anúncio',?)").run(o, sku, q).lastInsertRowid);
    db.prepare('INSERT INTO package_lines(package_id, order_line_id, qty) VALUES (?,?,?)').run(p, l, q);
  };
  mk('KAB', 'AN-AB', 1); mk('K3A', 'AN-3A', 1); mk('UM', 'AN-A', 1); mk('DOIS', 'AN-A', 2); mk('KSEM', 'AN-SEM', 1);
  const adm = { userId: null, role: 'administrador' as const, stationId: null } as any;
  const nums = (tipo: string) => listOrdersTab(db, { actor: adm, tab: 'todos', tipo }).map((r: any) => r.order_number).sort();
  assert.deepEqual(nums('unico1'), ['UM']);
  assert.deepEqual(nums('unicoN'), ['DOIS', 'K3A'], '2× do mesmo e kit 3× do mesmo = item único qtd > 1');
  assert.deepEqual(nums('multi'), ['KAB', 'KSEM'], 'kit de 2 produtos diferentes = múltiplos itens; kit sem composição nunca é item único');
  const { loadPages } = await import('../src/domain/label-template.ts');
  const job = (p: number) => Number(db.prepare("INSERT INTO print_jobs(package_id, format, status, created_at, updated_at) VALUES (?,'pdf','na_fila',?,?)").run(p, ts, ts).lastInsertRowid);
  const it = (num: string) => loadPages(db, [job(pk[num])])[0].items.map(i => `${i.qty}x${i.sku}`);
  assert.deepEqual(it('KAB'), ['1xRACAO-A', '1xRACAO-B']);
  assert.deepEqual(it('K3A'), ['3xRACAO-A']);
  assert.deepEqual(it('DOIS'), ['2xRACAO-A']);
});

test('ML ready_to_ship/printed (impressa no UpSeller) conta como etiqueta impressa', () => {
  const db = openDb(':memory:');
  const ts = new Date().toISOString();
  db.prepare("INSERT INTO shops(id, source, platform, external_id, name) VALUES (97,'t','mercado','z','alfa')").run();
  const mk = (num: string, st: string) => {
    const o = Number(db.prepare("INSERT INTO orders(source, shop_id, external_id, order_number, platform, status, fulfill_external, deadline_at, content_hash, synced_at, first_seen_at, source_status) VALUES ('t',97,?,?,'mercado','pronto',0,?,'h',?,?,?)").run('E' + num, num, ts, ts, ts, st).lastInsertRowid);
    db.prepare('INSERT INTO packages(order_id, volume_no, volume_total) VALUES (?,1,1)').run(o);
  };
  mk('IMP', 'ready_to_ship/printed/xd_drop_off'); mk('NOVO', 'ready_to_ship/in_packing_list');
  const adm = { userId: null, role: 'administrador' as const, stationId: null } as any;
  const nums = (q: any) => listOrdersTab(db, { actor: adm, tab: 'enviar_hoje', ...q }).map((r: any) => r.order_number);
  assert.deepEqual(nums({ etapa: 'impressos' }), ['IMP']);
  assert.deepEqual(nums({ etapa: 'a_conferir' }), ['NOVO']);
  assert.equal(nums({ impressosNoFim: true }).at(-1), 'IMP');
  const h = orderCounts(db, { actor: adm }).hoje;
  assert.equal(h.impressos, 1); assert.equal(h.a_conferir, 1);
});

test('Shopee impressa no UpSeller: importação marca Impressa fora, vai pro fim e pode ser desfeita', async () => {
  const { markPrintedOutside, undoPrintedOutside } = await import('../src/domain/orders-view.ts');
  const db = openDb(':memory:');
  const ts = new Date().toISOString();
  db.prepare("INSERT INTO shops(id, source, platform, external_id, name) VALUES (96,'t','shopee','z','lb')").run();
  const mk = (num: string) => {
    const o = Number(db.prepare("INSERT INTO orders(source, shop_id, external_id, order_number, platform, status, fulfill_external, deadline_at, content_hash, synced_at, first_seen_at, source_status) VALUES ('t',96,?,?,'shopee','pronto',0,?,'h',?,?,'PROCESSED')").run('E' + num, num, ts, ts, ts).lastInsertRowid);
    db.prepare('INSERT INTO packages(order_id, volume_no, volume_total) VALUES (?,1,1)').run(o);
  };
  mk('261215AAAA0001'); mk('261215BBBB0002');
  const adm = { userId: null, role: 'administrador' as const, stationId: null } as any;
  const op = { userId: null, role: 'operador' as const, stationId: null } as any;
  assert.throws(() => markPrintedOutside(db, op, ['261215AAAA0001']));
  const prev = markPrintedOutside(db, adm, ['261215AAAA0001', 'Pedido', 'XYZ999999999'], true);
  assert.equal(prev.novos, 1); assert.equal(prev.porCanal.shopee, 1);
  assert.deepEqual(listOrdersTab(db, { actor: adm, tab: 'enviar_hoje', etapa: 'impressos' }), []); // dryRun não grava
  const r = markPrintedOutside(db, adm, ['261215AAAA0001']);
  assert.equal(r.novos, 1);
  const nums = (q: any) => listOrdersTab(db, { actor: adm, tab: 'enviar_hoje', ...q }).map((x: any) => x.order_number);
  assert.deepEqual(nums({ etapa: 'impressos' }), ['261215AAAA0001']);
  assert.deepEqual(nums({ etapa: 'a_conferir' }), ['261215BBBB0002']);
  assert.equal(nums({ impressosNoFim: true }).at(-1), '261215AAAA0001');
  assert.equal(markPrintedOutside(db, adm, ['261215AAAA0001']).jaMarcados, 1);
  assert.equal(undoPrintedOutside(db, adm, r.at).desfeitos, 1);
  assert.deepEqual(nums({ etapa: 'impressos' }), []);
});

test('etiqueta impressa sai de Envios de hoje (Atrasados continua mostrando)', () => {
  const db = openDb(':memory:');
  const ts = new Date().toISOString(); const ontem = new Date(Date.now() - 86400000 * 2).toISOString();
  db.prepare("INSERT INTO shops(id, source, platform, external_id, name) VALUES (95,'t','shopee','z','lb')").run();
  const mk = (num: string, dl: string, fora: string | null, print = 'nenhum', check = 'pendente') => {
    const o = Number(db.prepare("INSERT INTO orders(source, shop_id, external_id, order_number, platform, status, fulfill_external, deadline_at, content_hash, synced_at, first_seen_at, source_status, printed_outside_at) VALUES ('t',95,?,?,'shopee','pronto',0,?,'h',?,?,'PROCESSED',?)").run('E' + num, num, dl, ts, ts, fora).lastInsertRowid);
    db.prepare('INSERT INTO packages(order_id, volume_no, volume_total, print_status, check_status) VALUES (?,1,1,?,?)').run(o, print, check);
  };
  mk('HOJE_IMP', ts, ts); mk('HOJE', ts, null); mk('ATR_IMP', ontem, ts); mk('ATR', ontem, null); mk('HOJE_CK', ts, null, 'enviado', 'conferido');
  const adm = { userId: null, role: 'administrador' as const, stationId: null } as any;
  const nums = (etapa: string) => listOrdersTab(db, { actor: adm, tab: 'enviar_hoje', etapa }).map((r: any) => r.order_number).sort();
  assert.deepEqual(nums('hoje'), ['HOJE']);
  assert.deepEqual(nums('atrasados'), ['ATR', 'ATR_IMP']);
  assert.deepEqual(nums('impressos'), ['ATR_IMP', 'HOJE_CK', 'HOJE_IMP']);
  const h = orderCounts(db, { actor: adm }).hoje;
  assert.equal(h.todos, 5); assert.equal(h.hoje, 1); assert.equal(h.atrasados, 2); assert.equal(h.impressos, 3);
});

test('Emitindo: pedido sem nota sai de Envios de hoje e volta quando a nota é autorizada; loja que emite por fora não prende', () => {
  const db = openDb(':memory:'); const ts = new Date().toISOString(); const ontem = new Date(Date.now() - 86400000 * 2).toISOString();
  db.exec("INSERT INTO shops(id,source,platform,external_id,name) VALUES (1,'t','shopee','a','emite'),(2,'t','shopee','b','fora'),(3,'t','mercado','c','ml')");
  db.exec("INSERT INTO nfe_emitters(id,cnpj,razao,ie,crt,uf,cmun,xmun,lgr,nro,bairro,cep,created_at,updated_at) VALUES (50,'11222333000181','T','1',1,'SP','3550308','SP','R','1','B','01001000','t','t')");
  db.exec('INSERT INTO shop_fiscal(shop_id,emitter_id,emissao_ativa) VALUES (1,50,1),(2,50,0)');
  const mk = (num: string, shop: number, st: string, dl = ts, print = 'nenhum') => {
    const o = Number(db.prepare("INSERT INTO orders(source,shop_id,external_id,order_number,platform,status,fulfill_external,deadline_at,content_hash,synced_at,first_seen_at,source_status) VALUES ('t',?,?,?,?,'pronto',0,?,'h',?,?,?)").run(shop, 'E' + num, num, shop === 3 ? 'mercado' : 'shopee', dl, ts, ts, st).lastInsertRowid);
    db.prepare('INSERT INTO packages(order_id,volume_no,volume_total,print_status) VALUES (?,1,1,?)').run(o, print); return o;
  };
  const novo = mk('NOVO', 1, 'READY_TO_SHIP'); mk('ATRASADO', 1, 'READY_TO_SHIP', ontem); mk('ORGANIZADO', 1, 'PROCESSED'); mk('IMPRESSO', 1, 'READY_TO_SHIP', ts, 'enviado');
  mk('FORA', 2, 'READY_TO_SHIP'); mk('FORA_PEDE', 2, 'INVOICE_PENDING'); mk('ML_PEDE', 3, 'ready_to_ship/invoice_pending/xd_drop_off'); mk('ML_OK', 3, 'ready_to_ship/ready_to_print/xd_drop_off');
  const adm = { userId: null, role: 'administrador' as const, stationId: null } as any;
  const lista = (etapa: string) => listOrdersTab(db, { actor: adm, tab: 'enviar_hoje', etapa }) as any[]; const nums = (e: string) => lista(e).map(r => r.order_number).sort();
  assert.deepEqual(nums('emitindo'), ['ATRASADO', 'FORA_PEDE', 'ML_PEDE', 'NOVO']);
  assert.deepEqual(nums('hoje'), ['FORA', 'ML_OK', 'ORGANIZADO']); assert.deepEqual(nums('atrasados'), ['ATRASADO']);
  db.prepare("INSERT INTO nfe_auto_queue(order_id,status,last_error,updated_at) VALUES (?,'bloqueada','sem NCM','t')").run(novo);
  assert.equal(lista('emitindo').find(r => r.order_number === 'NOVO').nota_parada, 'sem NCM');
  const nota = (st: string, amb: number, n: number) => db.prepare("INSERT INTO nfe_documents(order_id,emitter_id,ambiente,serie,numero,chave,c_nf,status,created_at,updated_at) VALUES (?,50,?,1,?,?,'1',?,'t','t')").run(novo, amb, n, 'k' + n, st);
  nota('autorizada', 2, 1); nota('rejeitada', 1, 2); assert.ok(nums('emitindo').includes('NOVO'), 'nota de teste ou rejeitada não vale');
  nota('autorizada', 1, 3); assert.ok(!nums('emitindo').includes('NOVO')); assert.ok(nums('hoje').includes('NOVO'));
  assert.equal(orderCounts(db, { actor: adm }).hoje.emitindo, 3);
});

test('usuários: administrador troca o perfil, sem tirar o próprio nem o último administrador', async () => {
  const { saveUser } = await import('../src/domain/admin.ts');
  const db = openDb(':memory:');
  const ts = new Date().toISOString();
  db.prepare("DELETE FROM users").run();
  db.prepare("INSERT INTO users(id, username, name, role, pass_hash, created_at) VALUES (80,'chefe','Chefe','administrador','x',?),(81,'bia','Bia','operador','x',?)").run(ts, ts);
  const adm = { userId: 80, role: 'administrador' as const, stationId: null };
  const role = (id: number) => (db.prepare('SELECT role FROM users WHERE id = ?').get(id) as any).role;
  assert.throws(() => saveUser(db, { userId: 81, role: 'supervisor', stationId: null } as any, { username: 'bia', role: 'supervisor' }), 'só administrador troca perfil');
  saveUser(db, adm, { username: 'bia', name: 'Bia', role: 'supervisor', active: true });
  assert.equal(role(81), 'supervisor');
  assert.throws(() => saveUser(db, adm, { username: 'chefe', name: 'Chefe', role: 'operador', active: true }), (e: any) => e.code === 'PERFIL', 'não tira o próprio');
  saveUser(db, adm, { username: 'bia', name: 'Bia', role: 'administrador', active: true });
  const bia = { userId: 81, role: 'administrador' as const, stationId: null };
  saveUser(db, bia, { username: 'chefe', name: 'Chefe', role: 'supervisor', active: true });
  assert.equal(role(80), 'supervisor');
  db.prepare("INSERT INTO users(id, username, name, role, pass_hash, created_at, active) VALUES (82,'velho','Velho','administrador','x',?,0)").run(ts);
  assert.throws(() => saveUser(db, adm, { username: 'bia', name: 'Bia', role: 'operador', active: true }), (e: any) => e.code === 'PERFIL', 'único administrador ativo');
  assert.equal(role(81), 'administrador');
});
