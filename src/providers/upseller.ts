import type { OrderProvider, SourceOrder } from './types.ts';
import { ProviderUnavailableError } from './types.ts';

/**
 * UpSeller — NÃO IMPLEMENTADO de propósito.
 *
 * O HAR analisado (docs/HAR-relatorio.md) mostra endpoints internos da aplicação web (ex.: POST /api/order/index)
 * autenticados por sessão de navegador. Isso NÃO é uma API pública/autorizada. Este provedor só será
 * implementado quando houver:
 *   1) contrato oficial/autorizado (documentação, credencial de integração, limites de chamadas);
 *   2) mapeamento validado de estados (orderState/orderStatePlatform/labelStatus) com amostras sanitizadas;
 *   3) vínculo SKU de anúncio -> SKU físico (no HAR, warehouseSku veio vazio em 100% dos itens).
 * Não reutilizar cookies de sessão. Não reproduzir requisições de escrita.
 */
export class UpSellerProvider implements OrderProvider {
  readonly name = 'upseller';
  readonly readEnabled = false;
  private fail(): never { throw new ProviderUnavailableError('Integração UpSeller ainda não autorizada/verificada (contrato pendente).'); }
  async listOrders(): Promise<SourceOrder[]> { this.fail(); }
  async getOrder(): Promise<SourceOrder | null> { this.fail(); }
  async getShippingLabel(): Promise<null> { this.fail(); }
}
