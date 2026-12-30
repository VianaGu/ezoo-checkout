// Contrato interno de integração de pedidos. Cada fonte (simulada, UpSeller, marketplaces diretos) implementa esta interface.

export type SourceOrderLine = {
  externalLineId: string;
  commercialSku: string;   // SKU do anúncio/variação no marketplace
  name: string;
  variant?: string | null;
  imageUrl?: string | null;
  qty: number;
};

export type SourcePackage = {
  volumeNo: number;
  trackingCode?: string | null;
  labelRef?: string | null;
  lines: { externalLineId: string; qty: number }[];
};

/** Situação normalizada. Mapeamento a partir dos estados da fonte deve ser VALIDADO antes de uso real. */
export type NormalizedStatus = 'pronto' | 'cancelado' | 'expedido' | 'fora_escopo';

export type SourceOrder = {
  externalId: string;
  orderNumber: string;
  shop: { externalId: string; name: string; platform: string };
  status: NormalizedStatus;
  sourceStatus?: string | null;
  fulfillExternal: boolean;   // fulfillment da plataforma (ex.: Full): fora da expedição local
  deadlineAt?: string | null;
  /** Data da compra (só a busca de Pedidos antigos preenche). */
  createdAt?: string | null;
  /** Situação como a loja escreve (só a busca de Pedidos antigos preenche). */
  statusText?: string | null;
  lines: SourceOrderLine[];
  packages: SourcePackage[];
};

export type ValidationResult =
  | { ok: true; order: SourceOrder }
  | { ok: false; reason: 'cancelado' | 'alterado' | 'nao_encontrado' | 'indisponivel' | 'fora_escopo'; message: string };

export interface OrderProvider {
  readonly name: string;
  /** true somente quando o contrato foi verificado e autorizado. */
  readonly readEnabled: boolean;
  listOrders(opts?: { updatedSince?: string; pageSize?: number; force?: boolean }): Promise<SourceOrder[]>;
  getOrder(externalId: string): Promise<SourceOrder | null>;
  getShippingLabel(externalId: string, volumeNo: number, opts?: { format?: 'pdf' | 'zpl'; labelRef?: string | null }): Promise<{ format: 'pdf' | 'zpl'; data: Buffer } | null>;
  /** Etiqueta oficial liberada para este pedido? (falso = etiqueta interna simulada) */
  labelsEnabled?(externalId: string): boolean;
  /** Erros parciais da última listagem (contas que falharam). */
  lastErrors?: string[];
  /** Escrita na fonte: desabilitada até validação de contrato e autorização explícita. */
  markCheckoutComplete?(externalId: string, volumeNo: number): Promise<void>;
}

export class ProviderUnavailableError extends Error {}
