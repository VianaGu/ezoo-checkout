import type { FiscalSource } from './fonte.ts';

const cents = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

// Aplica as regras configuradas para a loja sem alterar o valor pago na origem,
// para que a prévia também sinalize a diferença entre a nota e o pagamento.
export function aplicarValorDaLoja(source: FiscalSource, incluiFrete: boolean, percentualBps: number | null = null) {
  if (source.directSale) return source;
  const percentual = percentualBps == null ? 100 : percentualBps / 100;
  if (!Number.isFinite(percentual) || percentual < 0.01 || percentual > 100) throw new RangeError('Percentual fiscal deve estar entre 0,01% e 100%.');
  const fator = percentual / 100;
  return {
    ...source,
    items: source.items.map(item => ({ ...item, unitPrice: cents(item.unitPrice * fator) })),
    freight: incluiFrete ? cents(source.freight * fator) : 0,
    discount: cents(source.discount * fator),
  };
}
