import type { DB } from '../db.ts';
import { now, getSetting, setSetting } from '../db.ts';
import type { OrderProvider, SourceOrder } from './types.ts';
import { ProviderUnavailableError } from './types.ts';

/**
 * Fonte SIMULADA. Guarda pedidos fictícios na tabela mock_source_orders, como se fosse o marketplace.
 * Permite simular cancelamento, alteração e queda de conexão para testar os bloqueios.
 */
export class MockOrderProvider implements OrderProvider {
  readonly name = 'simulado';
  readonly readEnabled = true;
  private db: DB;
  constructor(db: DB) { this.db = db; }

  private assertOnline() {
    if (getSetting(this.db, 'mock_offline', '0') === '1') throw new ProviderUnavailableError('Fonte simulada fora do ar');
  }
  setOffline(off: boolean) { setSetting(this.db, 'mock_offline', off ? '1' : '0'); }
  isOffline() { return getSetting(this.db, 'mock_offline', '0') === '1'; }

  async listOrders(): Promise<SourceOrder[]> {
    this.assertOnline();
    return (this.db.prepare('SELECT payload FROM mock_source_orders ORDER BY external_id').all() as any[]).map(r => JSON.parse(r.payload));
  }
  async getOrder(externalId: string) {
    this.assertOnline();
    const r = this.db.prepare('SELECT payload FROM mock_source_orders WHERE external_id = ?').get(externalId) as any;
    return r ? (JSON.parse(r.payload) as SourceOrder) : null;
  }
  async getShippingLabel() { return null; } // sem etiqueta real no modo simulado

  // --- utilitários do simulador ---
  upsert(o: SourceOrder) {
    this.db.prepare('INSERT INTO mock_source_orders(external_id, payload, updated_at) VALUES (?,?,?) ON CONFLICT(external_id) DO UPDATE SET payload = excluded.payload, updated_at = excluded.updated_at')
      .run(o.externalId, JSON.stringify(o), now());
  }
  getSync(externalId: string): SourceOrder | null {
    const r = this.db.prepare('SELECT payload FROM mock_source_orders WHERE external_id = ?').get(externalId) as any;
    return r ? JSON.parse(r.payload) : null;
  }
  cancel(externalId: string) {
    const o = this.getSync(externalId); if (!o) return false;
    o.status = 'cancelado'; o.sourceStatus = 'CANCELLED'; this.upsert(o); return true;
  }
  changeQty(externalId: string, lineId: string, qty: number) {
    const o = this.getSync(externalId); if (!o) return false;
    const l = o.lines.find(x => x.externalLineId === lineId); if (!l) return false;
    l.qty = qty; for (const p of o.packages) for (const pl of p.lines) if (pl.externalLineId === lineId) pl.qty = qty;
    this.upsert(o); return true;
  }
}
