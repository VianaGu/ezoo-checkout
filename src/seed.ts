// Dados 100% FICTÍCIOS para testes e demonstração. Nenhum dado real de pedido/cliente.
import type { DB } from './db.ts';
import { now, tx } from './db.ts';
import { hashPassword } from './domain/auth.ts';
import { MockOrderProvider } from './providers/mock.ts';
import type { SourceOrder } from './providers/types.ts';

export const SEED_USERS = [
  { username: 'operador', name: 'Operador Teste', role: 'operador', password: 'demo-operador-1' },
  { username: 'operador2', name: 'Operador Dois', role: 'operador', password: 'demo-operador-1' },
  { username: 'supervisor', name: 'Supervisor Teste', role: 'supervisor', password: 'demo-supervisor-1' },
  { username: 'admin', name: 'Administrador', role: 'administrador', password: 'demo-admin-1' },
];

const img = (emoji: string, bg: string) =>
  'data:image/svg+xml;utf8,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="14" fill="${bg}"/><text x="50" y="66" font-size="52" text-anchor="middle">${emoji}</text></svg>`);

// Catálogo físico: sku, nome, variante, códigos [código, unidades]
const PRODUCTS: [string, string, string | null, string, [string, number][]][] = [
  ['AREIA-FARDO-4KG', 'Areia Sanitária Fardo', '4 kg', img('🪣', '#e8dcc0'), [['7890000000011', 1]]],
  ['CAOLOCAO-PCT7', 'Petisco Cãolocão Pacote', '7 unidades', img('🦴', '#f3d9c4'), [['7890000000028', 1], ['17890000000025', 8]]], // caixa com 8 pacotes
  ['RACAO-GATO-1KG-SALMAO', 'Ração Gato Adulto', 'Salmão 1 kg', img('🐟', '#d4e6f1'), [['7890000000035', 1]]],
  ['RACAO-GATO-1KG-FRANGO', 'Ração Gato Adulto', 'Frango 1 kg', img('🍗', '#f9e3b4'), [['7890000000042', 1]]],
  ['COLEIRA-P-AZUL', 'Coleira Nylon', 'P — Azul', img('🔵', '#d6e4ff'), [['7890000000059', 1]]],
  ['COLEIRA-P-ROSA', 'Coleira Nylon', 'P — Rosa', img('🩷', '#ffd6e8'), [['7890000000066', 1]]],
  ['BOLINHA-CORDA', 'Brinquedo Bolinha com Corda', null, img('🎾', '#e2f5d0'), [['7890000000073', 1]]],
  ['TAPETE-HIG-30', 'Tapete Higiênico', '30 unidades', img('🧻', '#eeeeee'), [['7890000000080', 1]]],
  // Código compartilhado entre duas variantes (exemplo de AMBIGUIDADE que deve ser bloqueada)
  ['SHAMPOO-NEUTRO-500', 'Shampoo Pet', 'Neutro 500 ml', img('🧴', '#e0f7fa'), [['7890000000097', 1], ['7890000000990', 1]]],
  ['SHAMPOO-CAMOMILA-500', 'Shampoo Pet', 'Camomila 500 ml', img('🌼', '#fff8d6'), [['7890000000103', 1], ['7890000000990', 1]]],
];

export function seed(db: DB, opts: { orders?: boolean; demo?: boolean } = {}) {
  const ts = now();
  tx(db, () => {
    const wh = db.prepare("INSERT INTO warehouses(name, external_id) VALUES ('Galpão Principal (fictício)', 'WH-DEMO')").run();
    const whId = Number(wh.lastInsertRowid);
    db.prepare("INSERT INTO stations(name, warehouse_id, printer_driver, label_format) VALUES ('Bancada 01', ?, ?, 'pdf')").run(whId, opts.demo === false ? 'navegador' : 'simulado');
    db.prepare("INSERT INTO stations(name, warehouse_id, printer_driver, label_format) VALUES ('Bancada 02', ?, ?, 'pdf')").run(whId, opts.demo === false ? 'navegador' : 'simulado');
    db.prepare("INSERT INTO stations(name, warehouse_id, printer_driver, label_format) VALUES ('Bancada Teste Falha', ?, 'simulado_falha', 'pdf')").run(whId);
    for (const u of SEED_USERS)
      db.prepare('INSERT INTO users(username, name, role, pass_hash, created_at) VALUES (?,?,?,?,?)').run(u.username, u.name, u.role, hashPassword(u.password), ts);

    if (opts.demo === false) return; // modo marketplaces: sem catálogo/pedidos fictícios
    const pid = new Map<string, number>();
    for (const [sku, name, variant, image, codes] of PRODUCTS) {
      const r = db.prepare('INSERT INTO products(sku, name, variant, image_url, created_at) VALUES (?,?,?,?,?)').run(sku, name, variant, image, ts);
      pid.set(sku, Number(r.lastInsertRowid));
      for (const [code, units] of codes)
        db.prepare('INSERT INTO product_barcodes(code, product_id, kind, units) VALUES (?,?,?,?)').run(code, Number(r.lastInsertRowid), code.length === 14 ? 'DUN14' : 'EAN13', units);
    }
    // Kit: 8 pacotes de Cãolocão (cada pacote com 7 unidades) => confere 8 PACOTES, não 56 unidades.
    const kit = db.prepare("INSERT INTO kits(sku, name, created_at) VALUES ('KIT-CAOLOCAO-8PCT', 'Kit 8 pacotes Cãolocão 7un', ?)").run(ts);
    const kv = db.prepare('INSERT INTO kit_versions(kit_id, version, active, created_at, note) VALUES (?, 1, 1, ?, ?)').run(Number(kit.lastInsertRowid), ts, 'Composição inicial (fictícia)');
    db.prepare('INSERT INTO kit_components(kit_version_id, product_id, qty) VALUES (?,?,8)').run(Number(kv.lastInsertRowid), pid.get('CAOLOCAO-PCT7'));
    const kit2 = db.prepare("INSERT INTO kits(sku, name, created_at) VALUES ('KIT-GATO-SORTIDO', 'Kit Ração Gato Salmão + Frango', ?)").run(ts);
    const kv2 = db.prepare('INSERT INTO kit_versions(kit_id, version, active, created_at) VALUES (?, 1, 1, ?)').run(Number(kit2.lastInsertRowid), ts);
    db.prepare('INSERT INTO kit_components(kit_version_id, product_id, qty) VALUES (?,?,1)').run(Number(kv2.lastInsertRowid), pid.get('RACAO-GATO-1KG-SALMAO'));
    db.prepare('INSERT INTO kit_components(kit_version_id, product_id, qty) VALUES (?,?,1)').run(Number(kv2.lastInsertRowid), pid.get('RACAO-GATO-1KG-FRANGO'));

    // Vínculos SKU de anúncio -> físico (fictícios). Um vínculo NÃO verificado para testar bloqueio.
    const map = (platform: string, sku: string, target: string, isKit = false, verified = 1) => {
      const k = isKit ? (db.prepare('SELECT id FROM kits WHERE sku = ?').get(target) as any).id : null;
      db.prepare('INSERT INTO sku_mappings(platform, commercial_sku, product_id, kit_id, verified, created_at) VALUES (?,?,?,?,?,?)')
        .run(platform, sku, isKit ? null : pid.get(target), k, verified, ts);
    };
    for (const pf of ['mercado', 'shopee', 'tiktok']) {
      map(pf, 'ML-AREIA-4KG', 'AREIA-FARDO-4KG');
      map(pf, 'AN-CAOLOCAO-UN', 'CAOLOCAO-PCT7');
      map(pf, 'AN-KIT8-CAOLOCAO', 'KIT-CAOLOCAO-8PCT', true);
      map(pf, 'AN-RACAO-SALMAO', 'RACAO-GATO-1KG-SALMAO');
      map(pf, 'AN-RACAO-FRANGO', 'RACAO-GATO-1KG-FRANGO');
      map(pf, 'AN-KIT-GATO', 'KIT-GATO-SORTIDO', true);
      map(pf, 'AN-COLEIRA-P-AZUL', 'COLEIRA-P-AZUL');
      map(pf, 'AN-COLEIRA-P-ROSA', 'COLEIRA-P-ROSA');
      map(pf, 'AN-BOLINHA', 'BOLINHA-CORDA');
      map(pf, 'AN-TAPETE-30', 'TAPETE-HIG-30', false, 0); // não verificado
      map(pf, 'AN-SHAMPOO-NEUTRO', 'SHAMPOO-NEUTRO-500');
    }
  });
  if (opts.orders !== false && opts.demo !== false) seedOrders(db);
}

const D = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();
const line = (id: string, sku: string, name: string, variant: string | null, qty: number) => ({ externalLineId: id, commercialSku: sku, name, variant, qty });
const shops = {
  ml: { externalId: 'SHOP-ML-1', name: 'Loja Demo ML', platform: 'mercado' },
  sp: { externalId: 'SHOP-SP-1', name: 'Loja Demo Shopee', platform: 'shopee' },
  tk: { externalId: 'SHOP-TK-1', name: 'Loja Demo TikTok', platform: 'tiktok' },
};

export const DEMO_ORDERS: SourceOrder[] = [
  { externalId: 'EXT-1001', orderNumber: 'PED-1001', shop: shops.ml, status: 'pronto', fulfillExternal: false, deadlineAt: D(6),
    lines: [line('L1', 'AN-RACAO-SALMAO', 'Ração Gato Salmão 1kg', 'Salmão', 1)], packages: [{ volumeNo: 1, trackingCode: 'TRK1001', lines: [{ externalLineId: 'L1', qty: 1 }] }] },
  { externalId: 'EXT-1002', orderNumber: 'PED-1002', shop: shops.sp, status: 'pronto', fulfillExternal: false, deadlineAt: D(4),
    lines: [line('L1', 'ML-AREIA-4KG', 'Areia Sanitária 4kg', null, 2)], packages: [{ volumeNo: 1, trackingCode: 'TRK1002', lines: [{ externalLineId: 'L1', qty: 2 }] }] },
  { externalId: 'EXT-1003', orderNumber: 'PED-1003', shop: shops.ml, status: 'pronto', fulfillExternal: false, deadlineAt: D(3),
    lines: [line('L1', 'AN-KIT8-CAOLOCAO', 'Kit 8 Cãolocão 7un', null, 1)], packages: [{ volumeNo: 1, trackingCode: 'TRK1003', lines: [{ externalLineId: 'L1', qty: 1 }] }] },
  { externalId: 'EXT-1004', orderNumber: 'PED-1004', shop: shops.tk, status: 'pronto', fulfillExternal: false, deadlineAt: D(8),
    lines: [line('L1', 'AN-KIT8-CAOLOCAO', 'Kit 8 Cãolocão 7un', null, 2)], packages: [{ volumeNo: 1, trackingCode: 'TRK1004', lines: [{ externalLineId: 'L1', qty: 2 }] }] },
  { externalId: 'EXT-1005', orderNumber: 'PED-1005', shop: shops.sp, status: 'pronto', fulfillExternal: false, deadlineAt: D(5),
    lines: [line('L1', 'AN-COLEIRA-P-AZUL', 'Coleira P Azul', 'Azul', 1), line('L2', 'AN-BOLINHA', 'Bolinha com corda', null, 3)],
    packages: [{ volumeNo: 1, trackingCode: 'TRK1005', lines: [{ externalLineId: 'L1', qty: 1 }, { externalLineId: 'L2', qty: 3 }] }] },
  // Dois volumes, cada um com etiqueta própria
  { externalId: 'EXT-1006', orderNumber: 'PED-1006', shop: shops.ml, status: 'pronto', fulfillExternal: false, deadlineAt: D(2),
    lines: [line('L1', 'ML-AREIA-4KG', 'Areia Sanitária 4kg', null, 1), line('L2', 'AN-KIT-GATO', 'Kit Ração Gato', null, 1)],
    packages: [{ volumeNo: 1, trackingCode: 'TRK1006A', lines: [{ externalLineId: 'L1', qty: 1 }] }, { volumeNo: 2, trackingCode: 'TRK1006B', lines: [{ externalLineId: 'L2', qty: 1 }] }] },
  // Mesmo número de pedido em outra loja (não pode confundir)
  { externalId: 'EXT-SP-1006', orderNumber: 'PED-1006', shop: shops.sp, status: 'pronto', fulfillExternal: false, deadlineAt: D(9),
    lines: [line('L1', 'AN-BOLINHA', 'Bolinha com corda', null, 1)], packages: [{ volumeNo: 1, trackingCode: 'TRK-SP-1006', lines: [{ externalLineId: 'L1', qty: 1 }] }] },
  { externalId: 'EXT-1007', orderNumber: 'PED-1007', shop: shops.tk, status: 'pronto', fulfillExternal: false, deadlineAt: D(7),
    lines: [line('L1', 'AN-TAPETE-30', 'Tapete Higiênico 30un', null, 1)], packages: [{ volumeNo: 1, trackingCode: 'TRK1007', lines: [{ externalLineId: 'L1', qty: 1 }] }] },
  { externalId: 'EXT-1008', orderNumber: 'PED-1008', shop: shops.ml, status: 'cancelado', sourceStatus: 'CANCELLED', fulfillExternal: false, deadlineAt: D(1),
    lines: [line('L1', 'AN-BOLINHA', 'Bolinha com corda', null, 1)], packages: [{ volumeNo: 1, trackingCode: 'TRK1008', lines: [{ externalLineId: 'L1', qty: 1 }] }] },
  { externalId: 'EXT-1009', orderNumber: 'PED-1009', shop: shops.ml, status: 'pronto', fulfillExternal: true, deadlineAt: D(1),
    lines: [line('L1', 'AN-BOLINHA', 'Bolinha com corda', null, 1)], packages: [{ volumeNo: 1, trackingCode: 'TRK1009', lines: [{ externalLineId: 'L1', qty: 1 }] }] },
  { externalId: 'EXT-1010', orderNumber: 'PED-1010', shop: shops.sp, status: 'pronto', fulfillExternal: false, deadlineAt: D(10),
    lines: [line('L1', 'AN-SHAMPOO-NEUTRO', 'Shampoo Neutro 500ml', 'Neutro', 1), line('L2', 'AN-CAOLOCAO-UN', 'Cãolocão pacote 7un', null, 2)],
    packages: [{ volumeNo: 1, trackingCode: 'TRK1010', lines: [{ externalLineId: 'L1', qty: 1 }, { externalLineId: 'L2', qty: 2 }] }] },
];

export function seedOrders(db: DB, extra = 0) {
  const p = new MockOrderProvider(db);
  for (const o of DEMO_ORDERS) p.upsert(o);
  // Pedidos adicionais para teste de volume
  for (let i = 0; i < extra; i++) {
    const n = 5000 + i;
    p.upsert({ externalId: `EXT-${n}`, orderNumber: `PED-${n}`, shop: i % 2 ? shops.ml : shops.sp, status: 'pronto', fulfillExternal: false, deadlineAt: D(24),
      lines: [line('L1', 'AN-RACAO-FRANGO', 'Ração Gato Frango 1kg', 'Frango', 1 + (i % 3))],
      packages: [{ volumeNo: 1, trackingCode: `TRK${n}`, lines: [{ externalLineId: 'L1', qty: 1 + (i % 3) }] }] });
  }
}
