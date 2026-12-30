// API aberta OFICIAL do UpSeller (openapi.upseller.com), também usada pelo escritório para consultar custo.
// Credencial fixa (client_id + api_token): não é renovada nem invalidada, então pode ser compartilhada sem conflito.
// Aqui só leitura: catálogo de SKUs do armazém.
import { existsSync, readFileSync } from 'node:fs';
import type { DB } from '../db.ts';
import { tx, now, audit } from '../db.ts';
import type { TokenBroker } from './broker.ts';
import { httpJson } from './http.ts';
import { simplifyName } from '../domain/short-name.ts';

const HOST = 'https://openapi.upseller.com';
export const ESCRITORIO_UPSELLER_CONFIG = 'C:\\Users\\USUARIO\\escritorio\\upseller-config.json';

export class UpSellerApi {
  broker: TokenBroker;
  constructor(broker: TokenBroker) { this.broker = broker; }

  /** Copia a credencial da API aberta do UpSeller (do computador do escritório) para o cofre local. */
  importCredentials(file = ESCRITORIO_UPSELLER_CONFIG) {
    if (!existsSync(file)) throw new Error('Credencial da API do UpSeller não encontrada no computador do escritório.');
    const c = JSON.parse(readFileSync(file, 'utf8'));
    if (!c.client_id || !c.api_token) throw new Error('Credencial da API do UpSeller incompleta.');
    this.broker.upsertApp('upseller' as any, { client_id: c.client_id, api_token: c.api_token });
  }
  configured() { return !!this.broker.app('upseller' as any); }

  async post(path: string, body: unknown) {
    const app = this.broker.app('upseller' as any);
    if (!app) throw new Error('API do UpSeller não configurada neste sistema.');
    const r = await httpJson(HOST + path, { method: 'POST', headers: { 'X-Upseller-Client-Id': app.client_id, 'X-Upseller-Api-Token': app.api_token, 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}), retries: 2 });
    if (r.code !== 0 && r.code !== '0' && r.code !== 200) throw new Error(`UpSeller ${path}: ${r.code} ${r.msg ?? ''}`.trim());
    return r.data;
  }

  async warehouses(): Promise<{ id: number; name: string }[]> {
    const d = await this.post('/erp/inventory/getWarehouseList/v1', { warehouseType: 'ALL' });
    return (d ?? []).map((w: any) => ({ id: w.warehouseId, name: w.warehouseName ?? w.name ?? String(w.warehouseId) }));
  }

  /** Todos os SKUs do armazém (um registro por SKU, juntando os armazéns). */
  async warehouseSkus(): Promise<{ sku: string; title: string; img: string | null; isGroup: boolean; available: number }[]> {
    const whs = (await this.warehouses()).map(w => w.id);
    const bySku = new Map<string, { sku: string; title: string; img: string | null; isGroup: boolean; available: number }>();
    let page = 1; let next: string | undefined;
    for (let guard = 0; guard < 400; guard++) {
      const d = await this.post('/erp/inventory/pageWarehouseSku/v1', { warehouseIdList: whs, pageSize: 100, pageNum: page, ...(next ? { pageNo: next, nextPageNo: next } : {}) });
      for (const x of d?.skuList ?? []) {
        if (!x.sku) continue;
        const cur = bySku.get(x.sku);
        const avail = Number(x.up_info?.available ?? 0);
        if (cur) cur.available += avail;
        else bySku.set(x.sku, { sku: String(x.sku), title: String(x.skuTitle ?? x.sku), img: x.imgUrl || null, isGroup: Number(x.isGroup) === 1, available: avail });
      }
      if (!d?.hasMore) break;
      if (d.nextPageNo && d.nextPageNo !== next) next = d.nextPageNo; else page++;
    }
    return [...bySku.values()];
  }
}

/**
 * Importa o catálogo do armazém do UpSeller para o sistema.
 * - SKU simples -> produto (nome completo + NOME SIMPLIFICADO, foto). Nome curto editado à mão não é sobrescrito.
 * - SKU de KIT (isGroup) -> kit sem composição: continua BLOQUEANDO a conferência até cadastrar os componentes.
 * Não cria códigos de barras (a API não informa EAN) nem marca vínculos como verificados.
 */
export async function importUpSellerCatalog(db: DB, api: UpSellerApi, userId?: number) {
  const skus = await api.warehouseSkus();
  let products = 0, kits = 0, updated = 0;
  tx(db, () => {
    const ts = now();
    for (const s of skus) {
      const sku = s.sku.trim().toUpperCase();
      const short = simplifyName(s.title);
      if (s.isGroup) {
        const k = db.prepare('SELECT id FROM kits WHERE sku = ?').get(sku) as any;
        if (k) { db.prepare('UPDATE kits SET name = ?, short_name = CASE WHEN short_name_manual = 1 THEN short_name ELSE ? END WHERE id = ?').run(s.title, short, k.id); updated++; }
        else { db.prepare("INSERT INTO kits(sku, name, short_name, source, created_at) VALUES (?,?,?, 'upseller', ?)").run(sku, s.title, short, ts); kits++; }
        continue;
      }
      const p = db.prepare('SELECT id FROM products WHERE sku = ?').get(sku) as any;
      if (p) { db.prepare('UPDATE products SET name = ?, image_url = COALESCE(image_url, ?), short_name = CASE WHEN short_name_manual = 1 THEN short_name ELSE ? END WHERE id = ?').run(s.title, s.img, short, p.id); updated++; }
      else { db.prepare("INSERT INTO products(sku, name, short_name, image_url, source, created_at) VALUES (?,?,?,?, 'upseller', ?)").run(sku, s.title, short, s.img, ts); products++; }
      // SKU também vale como código de barras (etiqueta de SKU do UpSeller)
      db.prepare("INSERT OR IGNORE INTO product_barcodes(code, product_id, kind, units) SELECT ?, id, 'SKU', 1 FROM products WHERE sku = ?").run(sku, sku);
    }
    audit(db, { userId, action: 'catalogo.upseller_importado', details: { total: skus.length, products, kits, updated } });
  });
  return { total: skus.length, products, kits, updated };
}
