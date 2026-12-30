import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { organizarEnvios } from '../src/domain/organizar.ts';
import { listOrdersTab, orderCounts } from '../src/domain/orders-view.ts';
import { saveShopFiscal } from '../src/nfe/emissao.ts';
import { MarketplacesProvider } from '../src/providers/marketplaces.ts';
import { ShopeeChannel } from '../src/providers/shopee.ts';
import { TikTokChannel } from '../src/providers/tiktok.ts';

const adm = { userId: 1, role: 'administrador' as const, stationId: null } as any;
function setup() {
  const db = openDb(':memory:'); const ts = new Date().toISOString();
  db.prepare("INSERT INTO users(id,username,name,role,pass_hash,created_at) VALUES (1,'t','T','administrador','x','t')").run();
  db.exec("INSERT INTO shops(id,source,platform,external_id,name) VALUES (1,'t','shopee','a','liga'),(2,'t','shopee','b','desliga'),(3,'t','mercado','c','ml')");
  db.exec("INSERT INTO nfe_emitters(id,cnpj,razao,ie,crt,uf,cmun,xmun,lgr,nro,bairro,cep,created_at,updated_at) VALUES (50,'11222333000181','T','1',1,'SP','3550308','SP','R','1','B','01001000','t','t')");
  db.exec("INSERT INTO shop_fiscal(shop_id,emitter_id,emissao_ativa,organizar_automatico,organizar_automatico_desde) VALUES (1,50,1,1,'2026-06-01'),(2,50,1,0,NULL)");
  let n = 0;
  const mk = (num: string, o: { shop?: number; nota?: string | null; entrega?: string | null; status?: string; full?: number; print?: string; criada?: string; st?: string } = {}) => {
    const id = Number(db.prepare("INSERT INTO orders(source,shop_id,external_id,order_number,platform,status,fulfill_external,deadline_at,content_hash,synced_at,first_seen_at,source_status) VALUES ('t',?,?,?,'shopee',?,?,?,'h',?,?,?)")
      .run(o.shop ?? 1, 'sp:x:' + num, num, o.status ?? 'pronto', o.full ?? 0, ts, ts, ts, o.st ?? 'READY_TO_SHIP').lastInsertRowid);
    db.prepare('INSERT INTO packages(order_id,volume_no,volume_total,print_status) VALUES (?,1,1,?)').run(id, o.print ?? 'nenhum');
    if (o.nota !== null) {
      const d = Number(db.prepare("INSERT INTO nfe_documents(order_id,emitter_id,ambiente,serie,numero,chave,c_nf,status,created_at,updated_at) VALUES (?,50,1,1,?,?,'1',?,?,'t')").run(id, ++n, 'k' + n, o.nota ?? 'autorizada', o.criada ?? ts).lastInsertRowid);
      if (o.entrega !== null) db.prepare("INSERT INTO nfe_marketplace_delivery(document_id,status,attempts,updated_at) VALUES (?,?,1,'t')").run(d, o.entrega ?? 'enviado');
    }
    return id;
  };
  return { db, mk };
}
const falso = (o: any = {}) => { const chamadas: string[] = []; return { chamadas, labelsEnabled: () => o.etiqueta ?? true, envioOcupado: () => o.ocupado ?? false,
  arrangeShipment: async (id: string) => { chamadas.push(id.split(':')[2]); if (o.erro) throw new Error(o.erro); return { arranged: o.arranged ?? true }; } } as any; };

test('organizar envio: só pedido com nota aceita, da loja ligada, pronto, sem impressão e depois da ativação', async () => {
  const { db, mk } = setup();
  mk('OK'); mk('ESPERA_NOTA', { entrega: 'processando' }); mk('NOTA_RECUSADA', { entrega: 'erro' }); mk('SEM_ENTREGA', { entrega: null }); mk('SEM_NOTA', { nota: null }); mk('REJEITADA', { nota: 'rejeitada' });
  mk('LOJA_DESLIGADA', { shop: 2 }); mk('CANCELADO', { status: 'cancelado' }); mk('FULL', { full: 1 }); mk('IMPRIMINDO', { print: 'na_fila' }); mk('IMPRESSO', { print: 'enviado' }); mk('ANTIGA', { criada: '2026-01-01' }); mk('JA', { st: 'PROCESSED' });
  const p = falso(); await organizarEnvios(db, p); await organizarEnvios(db, p);
  assert.deepEqual(p.chamadas, ['OK'], 'uma vez só, e só o elegível');
  assert.equal((db.prepare("SELECT COUNT(*) n FROM audit_events WHERE action = 'marketplace.envio_organizado_coleta'").get() as any).n, 1);
});

test('organizar envio: falha tenta de novo com espera, linha presa volta, impressão em curso não é atropelada', async () => {
  const { db, mk } = setup(); mk('A');
  const ruim = falso({ erro: 'sem horário' }); const linha = () => db.prepare('SELECT * FROM envio_organizacao').get() as any;
  await organizarEnvios(db, falso({ ocupado: true })); assert.equal(linha(), undefined);
  await organizarEnvios(db, ruim); await organizarEnvios(db, ruim);
  assert.equal(ruim.chamadas.length, 1, 'espera antes de repetir'); assert.equal(linha().status, 'erro'); assert.equal(linha().last_error, 'sem horário');
  db.exec("UPDATE envio_organizacao SET status = 'organizando', updated_at = '2026-01-01T00:00:00Z'");
  await organizarEnvios(db, falso({ arranged: false })); assert.equal(linha().status, 'organizado');
  assert.equal((db.prepare("SELECT COUNT(*) n FROM audit_events WHERE action = 'marketplace.envio_organizado_coleta'").get() as any).n, 0, 'já estava organizado: não registra');
  db.exec('DELETE FROM envio_organizacao'); const semEtiqueta = falso({ etiqueta: false }); await organizarEnvios(db, semEtiqueta);
  assert.equal(semEtiqueta.chamadas.length, 0); assert.match(linha().last_error, /desligada em Conexões/);
});

test('aba Organizando envios: nota pronta sai de Envios de hoje até a coleta ser marcada; loja desligada não muda', async () => {
  const { db, mk } = setup(); mk('A'); mk('NOTA_INDO', { entrega: 'pendente' }); mk('DESLIGADA', { shop: 2 }); mk('SEM_NOTA', { nota: null });
  const nums = (etapa: string) => (listOrdersTab(db, { actor: adm, tab: 'enviar_hoje', etapa }) as any[]).map(r => r.order_number).sort();
  assert.deepEqual(nums('organizando'), ['A', 'NOTA_INDO']); assert.deepEqual(nums('hoje'), ['DESLIGADA']); assert.deepEqual(nums('emitindo'), ['SEM_NOTA']);
  await organizarEnvios(db, falso());
  assert.deepEqual(nums('organizando'), ['NOTA_INDO']); assert.deepEqual(nums('hoje'), ['A', 'DESLIGADA']);
  assert.equal(orderCounts(db, { actor: adm }).hoje.organizando, 1);
});

test('loja: ligar organizar exige confirmação e emissão; salvar sem o campo não muda; desligar a emissão desliga', () => {
  const { db } = setup(); const l = (id: number) => db.prepare('SELECT organizar_automatico AS o, organizar_automatico_desde AS d FROM shop_fiscal WHERE shop_id = ?').get(id) as any;
  const b = { emitter_id: 50, emissao_ativa: true };
  assert.throws(() => saveShopFiscal(db, adm, 2, { ...b, organizar_automatico: true }), (e: any) => e.code === 'CONFIRMACAO');
  assert.throws(() => saveShopFiscal(db, adm, 3, { ...b, organizar_automatico: true, confirmOrganizar: true }), (e: any) => e.code === 'ORGANIZAR');
  saveShopFiscal(db, adm, 2, { ...b, organizar_automatico: true, confirmOrganizar: true }); assert.equal(l(2).o, 1); assert.ok(l(2).d > '2026-06');
  saveShopFiscal(db, adm, 1, b); assert.equal(l(1).o, 1); assert.equal(l(1).d, '2026-06-01');
  saveShopFiscal(db, adm, 1, { ...b, emissao_ativa: false }); assert.equal(l(1).o, 0);
  saveShopFiscal(db, adm, 1, { ...b, organizar_automatico: true, confirmOrganizar: true, organizarPendentes: true }); assert.equal(l(1).d, '2000-01-01');
});

test('Shopee: organizar relê a situação; já organizado não chama ship_order; impressão junto marca a coleta uma vez só', async () => {
  const sp = new ShopeeChannel({} as any); sp.sleep = async () => {}; let st = 'READY_TO_SHIP'; let ship = 0;
  (sp as any).details = async () => [{ order_status: st }];
  (sp as any).arrangePickup = async () => { ship++; await new Promise(r => setTimeout(r, 20)); st = 'PROCESSED'; return 'ok'; };
  (sp as any).readyLabel = async () => ({ ref: {}, type: 'x', packageNumber: null }); (sp as any).trackingNumber = async () => 'BR1'; (sp as any).downloadLabel = async () => Buffer.from('%PDF');
  const prov = new MarketplacesProvider({ account: () => ({ name: 'l', labels_enabled: 1 }) } as any); (prov as any).sp = sp;
  const [a, b] = await Promise.all([prov.arrangeShipment('sp:l:SN', null), prov.getShippingLabel('sp:l:SN', 1)]);
  assert.equal(ship, 1); assert.equal(a.arranged, true); assert.equal((b as any).arranged, false); assert.equal(prov.envioOcupado('sp:l:SN'), false);
  assert.equal((await prov.arrangeShipment('sp:l:SN', null)).arranged, false); assert.equal(ship, 1);
  st = 'CANCELLED'; await assert.rejects(prov.arrangeShipment('sp:l:SN', null), /não deixa organizar/); assert.equal(ship, 1);
});

test('TikTok: organizar marca a coleta uma vez; pacote já em andamento não chama ship', async () => {
  const tt = new TikTokChannel({} as any); let pacote = 'TO_FULFILL'; let ship = 0;
  (tt as any).shops = async () => [{ id: '749' }];
  (tt as any).call = async (_a: any, m: string, path: string) => path === '/order/202309/orders' ? { orders: [{ status: 'AWAITING_SHIPMENT', packages: [{ id: 'P' }] }] }
    : path.endsWith('/handover_time_slots') ? { can_drop_off: true } : path.endsWith('/ship') ? (ship++, pacote = 'PROCESSING', {}) : { shipping_type: 'TIKTOK', package_status: pacote };
  assert.equal((await tt.arrangeShipment({ name: 'x' } as any, '749:5', null)).arranged, true);
  assert.equal((await tt.arrangeShipment({ name: 'x' } as any, '749:5', null)).arranged, false); assert.equal(ship, 1);
});
