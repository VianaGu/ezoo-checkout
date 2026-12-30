import { randomUUID } from 'node:crypto';
import type { DB } from '../db.ts';
import { audit, now, tx } from '../db.ts';
import { AppError, requireRole, type Actor } from '../domain/errors.ts';
import type { Buyer, FiscalItem, FiscalSource } from './fonte.ts';
import { clean, validaCNPJ, validaCPF, UF_CODE, type ItemFiscal } from './montar.ts';

type ManualItem = FiscalItem & { kind: 'produto' | 'kit'; catalogId: number };
type ManualPayload = { buyer: Buyer; items: ManualItem[]; freight: number; discount: number; total: number; presence: number; payment: string };
type ManualRow = { order_id: number; emitter_id: number; revision: number; payload: string };
type StoredManualOrder = ManualRow & { data: ManualPayload };
const digits = (v: unknown) => String(v ?? '').replace(/\D/g, '');
const invalid = (message: string) => { throw new AppError('PEDIDO_MANUAL', message, 400); };

export function manualOrder(db: DB, id: number): StoredManualOrder | undefined {
  const row = db.prepare('SELECT * FROM nfe_manual_orders WHERE order_id = ?').get(id) as ManualRow | undefined;
  return row && { ...row, data: JSON.parse(row.payload) as ManualPayload };
}

export function listManualStores(db: DB) {
  return db.prepare(`SELECT s.id, s.name, e.razao, e.active
    FROM shops s JOIN shop_fiscal f ON f.shop_id = s.id JOIN nfe_emitters e ON e.id = f.emitter_id
    WHERE s.source = 'loja_fisica' ORDER BY s.name COLLATE NOCASE, e.razao, s.id`).all();
}

export function createManualStore(db: DB, actor: Actor, b: { name?: string; emitterId?: number | string }) {
  requireRole(actor, 'administrador');
  const name = clean(b.name, 101);
  if (!name || name.length > 100) throw new AppError('LOJA_FISICA', 'Informe um nome de até 100 caracteres para a loja.', 400);
  const emitterId = Number(b.emitterId);
  return tx(db, () => {
    if (!Number.isSafeInteger(emitterId) || !db.prepare('SELECT 1 FROM nfe_emitters WHERE id = ? AND active = 1').get(emitterId)) {
      throw new AppError('LOJA_FISICA', 'Selecione uma empresa emitente ativa.', 400);
    }
    const names = db.prepare(`SELECT s.name FROM shops s JOIN shop_fiscal f ON f.shop_id = s.id
      WHERE s.source = 'loja_fisica' AND f.emitter_id = ?`).all(emitterId);
    const key = name.normalize('NFC').toLocaleLowerCase('pt-BR');
    if (names.some(s => String(s.name).normalize('NFC').toLocaleLowerCase('pt-BR') === key)) {
      throw new AppError('LOJA_FISICA', 'Já existe uma loja com esse nome para esta empresa.', 409);
    }
    const id = Number(db.prepare("INSERT INTO shops(source, platform, external_id, name) VALUES ('loja_fisica', 'physical', ?, ?)").run(randomUUID(), name).lastInsertRowid);
    db.prepare('INSERT INTO shop_fiscal(shop_id, emitter_id) VALUES (?, ?)').run(id, emitterId);
    audit(db, { userId: actor.userId, action: 'nfe.loja_fisica_criada', entity: 'shop', entityId: id, details: { emitterId } });
    return { id, name };
  });
}

export function manualOrderForEdit(db: DB, id: number) {
  const order = manualOrder(db, id);
  if (!order) throw new AppError('PEDIDO_MANUAL', 'Pedido manual não encontrado.', 404);
  const shop = db.prepare('SELECT s.id, s.source FROM orders o JOIN shops s ON s.id = o.shop_id WHERE o.id = ?').get(id);
  return { shopId: shop?.source === 'loja_fisica' ? Number(shop.id) : null, revision: order.revision, ...order.data };
}

export function listManualOrders(db: DB) {
  return db.prepare(`SELECT o.id, o.order_number, o.synced_at, e.razao, e.ambiente,
    CASE WHEN s.source = 'loja_fisica' THEN s.name END AS loja,
    json_extract(m.payload, '$.total') AS total, json_array_length(m.payload, '$.items') AS items,
    NOT EXISTS (SELECT 1 FROM nfe_documents d WHERE d.order_id = o.id AND d.finalidade = 'venda'
      AND d.status IN ('processando','autorizada','cancelada','denegada')) AS editavel
    FROM nfe_manual_orders m JOIN orders o ON o.id = m.order_id JOIN shops s ON s.id = o.shop_id
    JOIN nfe_emitters e ON e.id = m.emitter_id
    ORDER BY o.id DESC`).all();
}

export function manualCatalog(db: DB, query: string) {
  const q = query.trim().slice(0, 100);
  if (!q) return [];
  return db.prepare(`SELECT * FROM (
    SELECT 'produto' AS kind, id, sku, name, ncm, cest, origem FROM products WHERE active = 1
    UNION ALL SELECT 'kit', id, sku, name, ncm, cest, origem FROM kits
  ) WHERE instr(upper(sku), upper(?)) OR instr(upper(name), upper(?))
    ORDER BY (upper(sku) = upper(?)) DESC, sku LIMIT 30`).all(q, q, q);
}

function catalogItem(db: DB, kind: string, sku: string) {
  if (kind === 'produto') return db.prepare('SELECT id, sku, name FROM products WHERE sku = ? COLLATE NOCASE AND active = 1').get(sku);
  if (kind === 'kit') return db.prepare('SELECT id, sku, name FROM kits WHERE sku = ? COLLATE NOCASE').get(sku);
}

function cents(input: unknown, label: string) {
  const s = String(input ?? '').trim().replace(',', '.');
  if (!/^\d{1,9}(?:\.\d{1,2})?$/.test(s)) invalid(`${label}: informe um valor com até duas casas decimais.`);
  return Math.round(Number(s) * 100);
}

function validateOrder(db: DB, b: any): ManualPayload {
  const a = b.buyer ?? {};
  const doc = digits(a.doc);
  const docType = doc.length === 14 ? 'CNPJ' : 'CPF';
  if (docType === 'CNPJ' ? !validaCNPJ(doc) : !validaCPF(doc)) invalid('Informe um CPF ou CNPJ válido para o comprador.');
  const buyer: Buyer = {
    docType, doc, name: clean(a.name), street: clean(a.street), number: clean(a.number),
    complement: clean(a.complement), district: clean(a.district), city: clean(a.city),
    uf: String(a.uf ?? '').trim().toUpperCase(), cep: digits(a.cep), ie: digits(a.ie) || undefined,
  };
  if (!buyer.name || !buyer.street || !buyer.number || !buyer.district || !buyer.city || !Object.hasOwn(UF_CODE, buyer.uf) || buyer.cep.length !== 8) {
    invalid('Preencha nome, rua, número, bairro, município, UF e CEP do comprador.');
  }
  if (!Array.isArray(b.items) || !b.items.length || b.items.length > 100) invalid('Informe de 1 a 100 itens.');
  const items: ManualItem[] = b.items.map((item: any) => {
    const sku = String(item?.sku ?? '').trim();
    const found = catalogItem(db, item?.kind, sku);
    if (!found) throw new AppError('SKU', `SKU ${sku || 'vazio'} não encontrado no catálogo nesse tipo de item.`, 400);
    const qty = Number(item.qty);
    const price = cents(item.unitPrice, `Preço de ${sku}`);
    if (!Number.isInteger(qty) || qty < 1 || qty > 99999 || price < 1) invalid(`Informe quantidade inteira e preço positivo para ${sku}.`);
    return { kind: item.kind, catalogId: Number(found.id), commercialSku: String(found.sku), name: String(found.name), qty, unitPrice: price / 100 };
  });
  const subtotal = items.reduce((sum, i) => sum + Math.round(i.unitPrice * 100) * i.qty, 0);
  const freight = cents(b.freight ?? 0, 'Frete');
  const discount = cents(b.discount ?? 0, 'Desconto');
  const total = subtotal + freight - discount;
  if (subtotal + freight > 99_999_999_999_999) invalid('O valor total dos itens e do frete excede o limite da NF-e.');
  if (discount > subtotal || total <= 0 || !Number.isSafeInteger(total) || total > 99_999_999_999_999) invalid('Confira o total e o desconto do pedido.');
  const presence = Number(b.presence ?? 1);
  const payment = String(b.payment ?? '');
  if (![1, 2, 3].includes(presence) || !['01', '03', '04', '15', '17'].includes(payment)) invalid('Informe o canal de venda direta e a forma de pagamento.');
  return { buyer, items, freight: freight / 100, discount: discount / 100, total: total / 100, presence, payment };
}

export function saveManualOrder(db: DB, actor: Actor, b: any, id?: number) {
  requireRole(actor, 'supervisor');
  return tx(db, () => {
    const requestId = String(b.requestId ?? '');
    if (!id) {
      if (!/^[\w-]{10,80}$/.test(requestId)) invalid('Identificação do cadastro inválida.');
      const existing = db.prepare('SELECT order_id FROM nfe_manual_orders WHERE request_id = ? AND created_by = ?').get(requestId, actor.userId);
      if (existing) return { id: Number(existing.order_id) };
    }
    const existing = id ? manualOrder(db, id) : undefined;
    if (id && !existing) throw new AppError('PEDIDO_MANUAL', 'Pedido manual não encontrado.', 404);
    if (existing && existing.revision !== Number(b.revision)) throw new AppError('PEDIDO_MANUAL', 'O pedido foi atualizado. Abra novamente para editar.', 409);
    const shop = b.shopId === 'anterior' && existing
      ? db.prepare(`SELECT s.id, m.emitter_id
          FROM nfe_manual_orders m JOIN orders o ON o.id = m.order_id JOIN shops s ON s.id = o.shop_id
          WHERE m.order_id = ? AND s.source = 'manual_fiscal'`).get(existing.order_id)
      : db.prepare(`SELECT s.id, f.emitter_id FROM shops s JOIN shop_fiscal f ON f.shop_id = s.id
          WHERE s.id = ? AND s.source = 'loja_fisica'`).get(Number(b.shopId) || 0);
    if (!shop) throw new AppError('LOJA_FISICA', 'Selecione uma loja física para o pedido.', 400);
    const shopId = Number(shop.id);
    const emitterId = Number(shop.emitter_id);
    if (!db.prepare('SELECT 1 FROM nfe_emitters WHERE id = ? AND active = 1').get(emitterId)) invalid('A empresa emitente desta loja está inativa.');
    const data = JSON.stringify(validateOrder(db, b));
    if (existing) {
      const docs = db.prepare('SELECT status FROM nfe_documents WHERE order_id = ?').all(existing.order_id);
      if (docs.some(d => ['processando', 'autorizada', 'cancelada', 'denegada'].includes(String(d.status)))) invalid('Este pedido já tem uma NF-e registrada e não pode ser editado.');
      if (docs.length && emitterId !== existing.emitter_id) invalid('Selecione uma loja da empresa usada na tentativa de emissão anterior.');
      db.prepare('UPDATE orders SET shop_id = ? WHERE id = ?').run(shopId, existing.order_id);
      db.prepare('UPDATE nfe_manual_orders SET emitter_id = ?, payload = ?, revision = revision + 1 WHERE order_id = ?').run(emitterId, data, existing.order_id);
    } else {
      id = Number(db.prepare(`INSERT INTO orders(source, shop_id, external_id, order_number, platform, status, content_hash, synced_at)
        VALUES ('manual_fiscal', ?, ?, ?, 'physical', 'rascunho_fiscal', ?, ?)`).run(shopId, requestId, requestId, requestId, now()).lastInsertRowid);
      db.prepare('UPDATE orders SET order_number = ? WHERE id = ?').run(`MAN-${id}`, id);
      db.prepare('INSERT INTO nfe_manual_orders(order_id, emitter_id, request_id, payload, created_by) VALUES (?,?,?,?,?)').run(id, emitterId, requestId, data, actor.userId);
    }
    audit(db, { userId: actor.userId, action: 'nfe.pedido_manual_salvo', entity: 'order', entityId: id, details: { emitterId, shopId } });
    return { id };
  });
}

export function manualFiscalSource(db: DB, order: StoredManualOrder, orderNumber: string) {
  const { data } = order;
  const source: FiscalSource = {
    platform: 'physical', orderRef: orderNumber, buyer: data.buyer, items: data.items,
    freight: data.freight, discount: data.discount, paidTotal: data.total, problems: [],
    directSale: { presence: data.presence, payment: data.payment },
  };
  const fiscal: ItemFiscal[] = data.items.map(i => {
    const table = i.kind === 'kit' ? 'kits' : 'products';
    const gtin = i.kind === 'kit' ? 'NULL AS gtin' : 'gtin';
    const row = db.prepare(`SELECT ncm, cest, origem, ${gtin} FROM ${table} WHERE id = ?`).get(i.catalogId) as Omit<ItemFiscal, 'kind' | 'sku'> | undefined;
    return { kind: row ? i.kind : null, sku: i.commercialSku, ncm: row?.ncm ?? null, cest: row?.cest ?? null, origem: row?.origem ?? null, gtin: row?.gtin ?? null, ...(row && i.kind === 'kit' ? { kitId: i.catalogId } : {}) };
  });
  return { source, fiscal };
}
