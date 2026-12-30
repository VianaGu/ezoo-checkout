// Dados da nota buscados NA HORA DA EMISSÃO direto no marketplace (preço, frete, comprador).
// O comprador NÃO é gravado no banco do sistema: só vai para o XML da nota (guarda legal de 5 anos).
// Os valores originais vêm do pedido. Regras por loja são aplicadas após a consulta.
import type { MarketplacesProvider } from '../providers/marketplaces.ts';
import type { Account } from '../channels/broker.ts';
import { HttpError } from '../channels/http.ts';

export type FiscalItem = { commercialSku: string; name: string; qty: number; unitPrice: number; /** SKU do kit de onde o item saiu */ kit?: string };
export type Buyer = {
  docType: 'CPF' | 'CNPJ'; doc: string; name: string;
  street: string; number: string; complement?: string; district: string; city: string; uf: string; cep: string;
  ie?: string;
};
export type FiscalSource = {
  platform: string; orderRef: string; items: FiscalItem[];
  freight: number; discount: number; paidTotal: number;
  buyer: Buyer | null; problems: string[];
  /** Os itens de `problems` que são só falta de dados do comprador (o Bling pode resolver). */
  buyerProblems?: string[];
  /** Nota já existente no marketplace (emitida por outro sistema): bloqueia para não duplicar. */
  existingInvoice?: string | null;
  /** Situação do pedido lida agora na loja (só Shopee). */
  orderStatus?: string;
  directSale?: { presence: number; payment: string };
  /** Observações para a prévia que não bloqueiam a nota. */
  avisos?: string[];
};

const round2 = (n: number) => Math.round(n * 100) / 100;
const onlyDigits = (s: unknown) => String(s ?? '').replace(/\D/g, '');
const masked = (s: unknown) => !s || /\*{3,}/.test(String(s));

// ------------------------------------------------------------------ Mercado Livre
async function mlSource(prov: MarketplacesProvider, acc: Account, orderNumber: string, shipmentId?: string): Promise<FiscalSource> {
  const ml = prov.ml;
  let orderIds: string[] = [];
  try {
    const pack = await ml.get(acc, `/packs/${orderNumber}`);
    orderIds = (pack.orders ?? []).map((o: any) => String(o.id));
  } catch (err) { if (!(err instanceof HttpError && err.status === 404)) throw err; }
  if (!orderIds.length) orderIds = [orderNumber];

  const items: FiscalItem[] = []; let freight = 0; let paid = 0;
  const problems: string[] = [];
  let billingId: string | undefined;
  let existingInvoice: string | undefined;
  if (shipmentId && /^\d+$/.test(shipmentId)) {
    const shipment = await ml.fiscalShipment(acc, shipmentId);
    if (['cancelled', 'canceled'].includes(shipment.status)) problems.push('O envio foi cancelado no Mercado Livre.');
    if ((shipment.logistic_type ?? shipment.logistic?.type) === 'fulfillment') problems.push('O envio pertence ao Mercado Envios Full.');
    if (['drop_off', 'xd_drop_off', 'cross_docking', 'xd_same_day'].includes(shipment.logistic_type ?? shipment.logistic?.type) ||
        shipment.substatus === 'invoice_pending') {
      try {
        const invoice = await ml.get(acc, `/shipments/${shipmentId}/invoice_data`, { siteId: 'MLB' });
        if (invoice?.fiscal_key && invoice.status !== 'rejected') existingInvoice = String(invoice.fiscal_key);
      } catch (err) { if (!(err instanceof HttpError && err.status === 404)) throw err; }
    } else {
      const list = await ml.get(acc, `/packs/${encodeURIComponent(orderNumber)}/fiscal_documents`);
      if ((list?.fiscal_documents ?? list?.ids)?.length) existingInvoice = 'documento fiscal anexado ao pacote';
    }
  }
  for (const oid of orderIds) {
    const o = await ml.get(acc, `/orders/${oid}`);
    if (o.status === 'cancelled') problems.push('O pedido foi cancelado no Mercado Livre.');
    billingId ??= o.buyer?.billing_info?.id;
    for (const it of o.order_items ?? []) {
      const sku = String(it.item?.seller_sku || it.item?.seller_custom_field || it.item?.id);
      const variant = (it.item?.variation_attributes ?? []).map((a: any) => a.value_name).filter(Boolean).join(' ');
      items.push({ commercialSku: sku, name: `${it.item?.title ?? sku}${variant ? ' ' + variant : ''}`, qty: Number(it.quantity), unitPrice: Number(it.unit_price) });
    }
    for (const p of o.payments ?? []) if (p.status === 'approved') { freight += Number(p.shipping_cost ?? 0); paid += Number(p.total_paid_amount ?? p.transaction_amount ?? 0); }
  }

  let buyer: Buyer | null = null;
  const buyerProblems: string[] = [];
  try {
    const bi = billingId
      ? await ml.get(acc, `/orders/billing-info/MLB/${encodeURIComponent(billingId)}`)
      : await ml.get(acc, `/orders/${orderIds[0]}/billing_info`);
    const atual = bi?.buyer?.billing_info;
    if (atual) {
      const addr = atual.address ?? {};
      buyer = {
        docType: atual.identification?.type === 'CNPJ' ? 'CNPJ' : 'CPF',
        doc: onlyDigits(atual.identification?.number), name: [atual.name, atual.last_name].filter(Boolean).join(' '),
        street: addr.street_name ?? '', number: addr.street_number || 'S/N', complement: addr.comment?.slice(0, 60),
        district: addr.neighborhood ?? '', city: addr.city_name ?? '',
        uf: ufFromName(String(addr.state?.name ?? addr.state?.code ?? '').replace(/^BR-/, '')), cep: onlyDigits(addr.zip_code),
        ie: onlyDigits(atual.taxes?.inscriptions?.state_registration) || undefined,
      };
    } else {
      const info: Record<string, string> = {};
      for (const a of bi?.billing_info?.additional_info ?? []) info[a.type] = a.value;
      const docType = String(bi?.billing_info?.doc_type ?? info.DOC_TYPE ?? '').toUpperCase();
      const doc = onlyDigits(bi?.billing_info?.doc_number ?? info.DOC_NUMBER);
      const name = (info.BUSINESS_NAME || [info.FIRST_NAME, info.LAST_NAME].filter(Boolean).join(' ')).trim();
      buyer = {
        docType: docType === 'CNPJ' ? 'CNPJ' : 'CPF', doc, name,
        street: info.STREET_NAME ?? '', number: info.STREET_NUMBER || 'S/N', complement: info.COMMENT?.slice(0, 60),
        district: info.NEIGHBORHOOD ?? '', city: info.CITY_NAME ?? '', uf: String(info.STATE_CODE ?? '').replace(/^BR-/, ''),
        cep: onlyDigits(info.ZIP_CODE), ie: info.STATE_REGISTRATION ? onlyDigits(info.STATE_REGISTRATION) : undefined,
      };
    }
  } catch (err) {
    const http = err instanceof HttpError ? ` (HTTP ${err.status})` : '';
    buyerProblems.push(`Mercado Livre não entregou os dados de faturamento do comprador${http}.`);
    problems.push(...buyerProblems);
  }

  const itemsSum = round2(items.reduce((s, i) => s + i.qty * i.unitPrice, 0));
  return { platform: 'mercado', orderRef: orderNumber, items, freight: round2(freight), discount: 0, paidTotal: round2(paid || itemsSum + freight), buyer, problems, buyerProblems, existingInvoice };
}

// ------------------------------------------------------------------ Shopee
async function shopeeSource(prov: MarketplacesProvider, acc: Account, orderSn: string): Promise<FiscalSource> {
  const r = await prov.sp.call(acc, 'GET', 'order/get_order_detail', {
    order_sn_list: orderSn,
    response_optional_fields: 'buyer_cpf_id,recipient_address,item_list,total_amount,invoice_data,payment_method,fulfillment_flag',
  });
  const o = r.order_list?.[0];
  if (!o) throw new Error(`Pedido Shopee ${orderSn} não encontrado.`);
  const problems: string[] = [];
  if (['UNPAID', 'IN_CANCEL', 'CANCELLED', 'TO_RETURN'].includes(o.order_status)) problems.push('O pedido não está apto para faturamento na Shopee.');
  if (o.fulfillment_flag === 'fulfilled_by_shopee') problems.push('O pedido é processado pelo fulfillment da Shopee.');
  const items: FiscalItem[] = (o.item_list ?? []).map((i: any) => {
    const price = Number(i.model_discounted_price) > 0 ? Number(i.model_discounted_price) : Number(i.model_original_price);
    return { commercialSku: String(i.model_sku || i.item_sku || i.item_id), name: `${i.item_name}${i.model_name ? ' ' + i.model_name : ''}`, qty: Number(i.model_quantity_purchased), unitPrice: price };
  });
  const itemsSum = round2(items.reduce((s, i) => s + i.qty * i.unitPrice, 0));
  const total = round2(Number(o.total_amount ?? itemsSum));
  // O que o comprador pagou a mais que os itens = frete; a menos = desconto
  const diff = round2(total - itemsSum);
  let freight = diff > 0 ? diff : 0, discount = diff < 0 ? -diff : 0;
  const avisos: string[] = [];
  // Cupom e moedas pagos pela Shopee não são desconto da loja: a venda vale o preço cheio. Só o cupom do vendedor abate.
  if (discount && !problems.length) {
    try {
      const inc = (await prov.sp.call(acc, 'GET', 'payment/get_escrow_detail', { order_sn: orderSn }))?.order_income;
      const seller = inc?.voucher_from_seller == null ? NaN : Math.abs(Number(inc.voucher_from_seller));
      if (!Number.isFinite(seller)) throw new Error('sem voucher_from_seller');
      if (seller > itemsSum) throw new Error('cupom maior que os itens');
      const paidFreight = Number(inc.buyer_paid_shipping_fee ?? 0);
      discount = round2(seller); freight = Number.isFinite(paidFreight) && paidFreight > 0 ? round2(paidFreight) : 0;
      if (discount < round2(-diff)) avisos.push(`A Shopee pagou parte deste pedido (cupom ou moedas). Da nota sai só o cupom da loja: R$ ${discount.toFixed(2).replace('.', ',')} sobre o valor cheio.`);
    } catch { avisos.push('Não consegui consultar na Shopee quem pagou o cupom deste pedido: tudo o que o comprador não pagou entrou como desconto. Confira o valor da nota.'); }
  }
  const a = o.recipient_address ?? {};
  let buyer: Buyer | null = null;
  const cpf = onlyDigits(o.buyer_cpf_id);
  const buyerProblems: string[] = [];
  if (!cpf) buyerProblems.push('Shopee não informou o CPF/CNPJ do comprador.');
  if ([a.name, a.full_address, a.city, a.state, a.zipcode].some(masked)) {
    buyerProblems.push('Shopee está mostrando o endereço do comprador mascarado (****). Emita a nota antes do pedido ser processado/enviado.');
  } else if (cpf) {
    buyer = {
      docType: cpf.length === 14 ? 'CNPJ' : 'CPF', doc: cpf, name: String(a.name),
      street: String(a.full_address).split(',')[0]?.trim() ?? '', number: (String(a.full_address).match(/,\s*(\d+[A-Za-z]?)/)?.[1]) ?? 'S/N',
      district: String(a.district || a.town || ''), city: String(a.city), uf: ufFromName(String(a.state)), cep: onlyDigits(a.zipcode),
    };
  }
  problems.push(...buyerProblems);
  const inv = o.invoice_data;
  const existingInvoice = inv && inv.access_key && inv.status !== 'invalid' ? `NF ${inv.number} série ${inv.series_number} (chave ${inv.access_key})` : null;
  return { platform: 'shopee', orderStatus: o.order_status, orderRef: orderSn, items, freight, discount, paidTotal: total, buyer, problems, buyerProblems, existingInvoice, avisos };
}

const UF_NAMES: Record<string, string> = {
  acre: 'AC', alagoas: 'AL', amapa: 'AP', amazonas: 'AM', bahia: 'BA', ceara: 'CE', 'distrito federal': 'DF', 'espirito santo': 'ES', goias: 'GO',
  maranhao: 'MA', 'mato grosso': 'MT', 'mato grosso do sul': 'MS', 'minas gerais': 'MG', para: 'PA', paraiba: 'PB', parana: 'PR', pernambuco: 'PE',
  piaui: 'PI', 'rio de janeiro': 'RJ', 'rio grande do norte': 'RN', 'rio grande do sul': 'RS', rondonia: 'RO', roraima: 'RR', 'santa catarina': 'SC',
  'sao paulo': 'SP', sergipe: 'SE', tocantins: 'TO',
};
export function ufFromName(s: string): string {
  const t = s.trim(); if (/^[A-Za-z]{2}$/.test(t)) return t.toUpperCase();
  return UF_NAMES[t.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()] ?? t.toUpperCase();
}

// ------------------------------------------------------------------ TikTok Shop
/** Valores como na Shopee: item = preço original − desconto do vendedor; o resto (frete, cupom da plataforma) sai da diferença com o total pago. */
export function tiktokSourceFromOrder(o: any): FiscalSource {
  const problems: string[] = [];
  if (['UNPAID', 'ON_HOLD', 'CANCELLED'].includes(o.status)) problems.push('O pedido não está apto para faturamento na TikTok.');
  if (o.fulfillment_type === 'FULFILLMENT_BY_TIKTOK') problems.push('O pedido é processado pelo fulfillment da TikTok.');
  const bySku = new Map<string, FiscalItem>();
  for (const li of o.line_items ?? []) {
    if (li.display_status === 'CANCELLED') continue;
    const sku = String(li.seller_sku || li.sku_id || li.id);
    const unit = round2(Number(li.original_price ?? 0) - Number(li.seller_discount ?? 0)) || Number(li.sale_price ?? 0);
    const cur = bySku.get(sku);
    if (cur && cur.unitPrice === unit) cur.qty += 1;
    else if (cur) { cur.unitPrice = round2((cur.unitPrice * cur.qty + unit) / (cur.qty + 1)); cur.qty += 1; }
    else bySku.set(sku, { commercialSku: sku, name: `${li.product_name ?? sku}${li.sku_name && li.sku_name !== 'Padrão' ? ' ' + li.sku_name : ''}`, qty: 1, unitPrice: unit });
  }
  const items = [...bySku.values()];
  const itemsSum = round2(items.reduce((s, i) => s + i.qty * i.unitPrice, 0));
  const total = round2(Number(o.payment?.total_amount ?? itemsSum));
  const diff = round2(total - itemsSum);
  const a = o.recipient_address ?? {};
  const lvl = (l: string) => (a.district_info ?? []).find((d: any) => d.address_level === l);
  const doc = onlyDigits(o.cpf);
  const name = String(o.cpf_name || '').trim();
  const uf = String(lvl('L1')?.iso_code || lvl('L1')?.address_name || '').trim();
  const city = String(lvl('L2')?.address_name || '').trim();
  const cep = onlyDigits(a.postal_code);
  const street = String(a.address_line2 || '').trim();
  let buyer: Buyer | null = null;
  const buyerProblems: string[] = [];
  if (!doc) buyerProblems.push('A TikTok não informou o CPF/CNPJ do comprador.');
  if (!name) buyerProblems.push('A TikTok não informou o nome do titular do CPF/CNPJ.');
  if ([a.address_line1, a.address_line2, a.address_line3, a.postal_code].some(masked)) buyerProblems.push('A TikTok está mostrando o endereço do comprador mascarado (****). Emita a nota antes do pedido ser enviado.');
  else if (!street || !city || !uf || cep.length !== 8) buyerProblems.push('Endereço do comprador incompleto na TikTok (rua, cidade, UF ou CEP).');
  else if (doc && name) buyer = {
    docType: doc.length === 14 ? 'CNPJ' : 'CPF', doc, name,
    street, number: String(a.address_line3 || '').trim() || 'S/N', complement: String(a.address_line4 || '').trim().slice(0, 60) || undefined,
    district: String(a.address_line1 || '').trim(), city, uf: ufFromName(uf), cep,
  };
  problems.push(...buyerProblems);
  const inv = String(o.need_upload_invoice ?? '');
  const existingInvoice = inv === 'INVOICE_UPLOADED' ? 'NF-e já enviada à TikTok para este pedido' : inv === 'INVOICE_PROCESSING' ? 'NF-e em processamento na TikTok para este pedido' : null;
  return { platform: 'tiktok', orderRef: String(o.id), items, freight: diff > 0 ? diff : 0, discount: diff < 0 ? -diff : 0, paidTotal: total, buyer, problems, buyerProblems, existingInvoice };
}

/** Busca os dados fiscais do pedido no marketplace da loja. */
export async function fetchFiscalSource(prov: MarketplacesProvider, platform: string, shopName: string, orderNumber: string, shipmentId?: string, externalId?: string): Promise<FiscalSource> {
  if (platform === 'mercado') {
    const acc = prov.broker.account('mercadolivre', shopName); if (!acc) throw new Error(`Conta Mercado Livre '${shopName}' não encontrada.`);
    return mlSource(prov, acc, orderNumber, shipmentId);
  }
  if (platform === 'shopee') {
    const acc = prov.broker.account('shopee', shopName); if (!acc) throw new Error(`Loja Shopee '${shopName}' não encontrada.`);
    return shopeeSource(prov, acc, orderNumber);
  }
  if (platform === 'tiktok') {
    if (!externalId) throw new Error('Pedido TikTok sem identificação da conta.');
    return tiktokSourceFromOrder((await prov.tt.rawByExternalId(externalId)).order);
  }
  if (platform === 'shein') throw new Error('A emissão de NF-e da Shein ainda não é feita por este sistema.');
  throw new Error(`Emissão de NF-e para ${platform} ainda não disponível (a Amazon exige liberação especial para dados do comprador).`);
}
