// Monta a NF-e (layout 4.00 da biblioteca @treeunfe/nfe) a partir do pedido registrado.
// Função pura: não acessa rede nem banco. Tudo que falta vira "problema" e a nota NÃO é enviada.
// O total é calculado a partir dos itens, frete e desconto preparados para a nota.
import type { FiscalSource, Buyer } from './fonte.ts';

export type Emitter = {
  id: number; cnpj: string; razao: string; fantasia: string | null; ie: string; crt: number;
  uf: string; cmun: number; xmun: string; lgr: string; nro: string; cpl: string | null; bairro: string; cep: string; fone: string | null;
  serie: number; ambiente: number;
  nat_op: string | null; cfop_dentro: number | null; cfop_fora: number | null; csosn: number | null; cst_icms: string | null;
  cst_pis: string | null; cst_cofins: string | null; mod_frete: number | null; t_pag: string | null; inf_cpl: string | null;
};
export type ItemFiscal = { ncm: string | null; cest: string | null; origem: number | null; gtin: string | null; sku: string | null; kind: 'produto' | 'kit' | null; kitId?: number };
export type Intermed = { cnpj: string | null; id: string | null };

export const UF_CODE: Record<string, number> = {
  RO: 11, AC: 12, AM: 13, RR: 14, PA: 15, AP: 16, TO: 17, MA: 21, PI: 22, CE: 23, RN: 24, PB: 25, PE: 26, AL: 27, SE: 28, BA: 29,
  MG: 31, ES: 32, RJ: 33, SP: 35, PR: 41, SC: 42, RS: 43, MS: 50, MT: 51, GO: 52, DF: 53,
};
const CSOSN_SIMPLES = [102, 103, 300, 400];
const PIS_NT = ['04', '05', '06', '07', '08', '09'];

const money = (n: number) => (Math.round(n * 100) / 100).toFixed(2);
const digits = (s: unknown) => String(s ?? '').replace(/\D/g, '');
/** Texto aceito pela SEFAZ: sem quebras, sem espaços duplos, sem caracteres de controle. */
export const clean = (s: unknown, max = 60) => String(s ?? '').replace(/[\u0000-\u001f<>|]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim();

/** dhEmi no fuso de São Paulo (-03:00). */
export function dhEmiSP(d = new Date()) {
  const t = new Date(d.getTime() - 3 * 3600_000);
  return t.toISOString().slice(0, 19) + '-03:00';
}

/** Rateia um valor entre os itens proporcional ao valor de cada um; o último fica com o arredondamento. */
export function ratear(total: number, bases: number[]): number[] {
  const cents = Math.round(total * 100); const sum = bases.reduce((s, b) => s + b, 0);
  if (!cents || !sum) return bases.map(() => 0);
  const out = bases.map(b => Math.floor(cents * b / sum));
  out[out.length - 1] += cents - out.reduce((s, v) => s + v, 0);
  return out.map(c => c / 100);
}

export function validaCPF(cpf: string) {
  const c = digits(cpf); if (c.length !== 11 || /^(\d)\1+$/.test(c)) return false;
  for (const t of [9, 10]) { let s = 0; for (let i = 0; i < t; i++) s += Number(c[i]) * (t + 1 - i); if (((s * 10) % 11) % 10 !== Number(c[t])) return false; }
  return true;
}
export function validaCNPJ(cnpj: string) {
  const c = digits(cnpj); if (c.length !== 14 || /^(\d)\1+$/.test(c)) return false;
  const calc = (n: number) => { const w = n === 12 ? [5,4,3,2,9,8,7,6,5,4,3,2] : [6,5,4,3,2,9,8,7,6,5,4,3,2]; const s = w.reduce((a, x, i) => a + x * Number(c[i]), 0); const r = s % 11; return r < 2 ? 0 : 11 - r; };
  return calc(12) === Number(c[12]) && calc(13) === Number(c[13]);
}

export type BuildInput = {
  emitter: Emitter; source: FiscalSource; buyerCMun: number | null;
  fiscal: ItemFiscal[]; intermed: Intermed;
  numero: number; cNF: string; dhEmi: string; idLote: number;
};

export function buildNFe(inp: BuildInput) {
  const { emitter: e, source: s, fiscal, intermed } = inp;
  const problems: string[] = [...s.problems];
  const warnings: string[] = [...(s.avisos ?? [])];

  // ---------- emitente e regra fiscal
  if (s.existingInvoice) problems.push(`Este pedido já tem nota no marketplace: ${s.existingInvoice}. Desligue o outro emissor desta loja antes de usar o Checkout.`);
  if (e.crt !== 1 && e.crt !== 4) problems.push('Regime normal (CRT 2/3) ainda não suportado: exige ICMS com alíquota e o grupo IBS/CBS. Configure com o contador antes.');
  if (!e.nat_op) problems.push('Natureza da operação não configurada no emitente.');
  if (!e.cfop_dentro || !e.cfop_fora) problems.push('CFOP (dentro e fora do estado) não configurado no emitente.');
  if (e.csosn == null || !CSOSN_SIMPLES.includes(e.csosn)) problems.push('CSOSN não configurado ou não suportado (aceitos: 102, 103, 300, 400).');
  if (!e.cst_pis || !e.cst_cofins) problems.push('CST de PIS/COFINS não configurado no emitente.');
  if (e.mod_frete == null) problems.push('Modalidade do frete não configurada no emitente.');
  const payment = s.directSale?.payment ?? e.t_pag;
  if (!payment) problems.push('Forma de pagamento (tPag) não configurada no emitente.');
  if (!validaCNPJ(e.cnpj)) problems.push('CNPJ do emitente inválido.');
  if (!UF_CODE[e.uf]) problems.push('UF do emitente inválida.');
  if (!e.ie || !e.lgr || !e.bairro || String(e.cep).replace(/\D/g, '').length !== 8 || String(e.cmun).length !== 7) problems.push('Cadastro do emitente incompleto (IE, endereço, CEP ou código IBGE da cidade). Complete em Notas fiscais.');
  if (!s.directSale && (!intermed.cnpj || !validaCNPJ(intermed.cnpj) || !intermed.id)) problems.push('Intermediador (CNPJ do marketplace e identificação da loja) não configurado para esta loja, e a API não devolveu a identificação. Preencha em Notas fiscais → Lojas associadas.');

  // ---------- destinatário
  const b: Buyer | null = s.buyer;
  if (!b) problems.push('Dados do comprador indisponíveis.');
  else {
    if (b.docType === 'CPF' ? !validaCPF(b.doc) : !validaCNPJ(b.doc)) problems.push(`${b.docType} do comprador inválido.`);
    if (!clean(b.name)) problems.push('Nome do comprador vazio.');
    if (!clean(b.street) || !clean(b.district) || !clean(b.city)) problems.push('Endereço do comprador incompleto (rua, bairro ou cidade).');
    if (!UF_CODE[b.uf]) problems.push(`UF do comprador inválida (${b.uf || 'vazia'}).`);
    if (digits(b.cep).length !== 8) problems.push('CEP do comprador inválido.');
    if (!inp.buyerCMun) problems.push(`Cidade do comprador não encontrada na lista do IBGE (${b.city}/${b.uf}).`);
  }

  // ---------- itens
  if (!s.items.length) problems.push('Pedido sem itens.');
  s.items.forEach((it, i) => {
    const f = fiscal[i];
    if (!f?.kind) problems.push(`Item ${it.commercialSku}: sem vínculo verificado com produto/kit do armazém.`);
    else if (f.kitId) problems.push(`Kit ${f.sku}: sem itens cadastrados. A nota sai pelos itens do kit: cadastre a composição em Kits.`);
    else if (!f.ncm || !/^\d{8}$/.test(f.ncm)) problems.push(`Item ${it.commercialSku} (${f.sku}): NCM não cadastrado.`);
    else if (f.origem == null) problems.push(`Item ${it.commercialSku} (${f.sku}): origem da mercadoria não cadastrada.`);
    if (!(it.qty > 0) || !(it.unitPrice > 0)) problems.push(`Item ${it.commercialSku}: quantidade ou preço inválido no pedido.`);
  });

  const vProds = s.items.map(it => Math.round(it.qty * it.unitPrice * 100) / 100);
  const vProd = vProds.reduce((a, v) => a + v, 0);
  const fretes = ratear(s.freight, vProds);
  const descs = ratear(s.discount, vProds);
  const vNF = Math.round((vProd + s.freight - s.discount) * 100) / 100;
  // cupom ou moedas podem cobrir o pedido inteiro: o comprador paga zero, mas a venda tem valor
  if (s.items.length && !(vNF >= 0.01)) problems.push(`A nota sairia com R$ ${money(vNF)}: o marketplace informa que o comprador pagou R$ ${money(s.paidTotal)} (cupom ou moedas cobriram o pedido). Nota sem valor não é emitida; confira o valor da venda.`);
  if (Math.abs(vNF - s.paidTotal) > 0.05) warnings.push(`Valor da nota (R$ ${money(vNF)}) difere do total pago no marketplace (R$ ${money(s.paidTotal)}). Confira o percentual configurado e a regra fiscal aplicável.`);

  if (problems.length) return { ok: false as const, problems, warnings, vNF };

  const dentro = b!.uf === e.uf;
  const cfop = dentro ? e.cfop_dentro! : e.cfop_fora!;
  const pis = (cst: string, kind: 'PIS' | 'COFINS') => PIS_NT.includes(cst)
    ? { [`${kind}NT`]: { CST: cst } }
    : { [`${kind}Outr`]: { CST: cst, vBC: '0.00', [kind === 'PIS' ? 'pPIS' : 'pCOFINS']: '0.0000', [kind === 'PIS' ? 'vPIS' : 'vCOFINS']: '0.00' } };

  // 2 casas; quando o valor do kit não divide exato entre as unidades, até 10 (limite da NF-e), para quantidade × unitário fechar com o total
  const unitario = (n: number) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-6 ? n.toFixed(2) : n.toFixed(10);
  const det = s.items.map((it, i) => {
    const f = fiscal[i];
    const gtin = f.gtin && /^\d{8}$|^\d{12,14}$/.test(f.gtin) ? f.gtin : 'SEM GTIN';
    const prod: Record<string, unknown> = {
      cProd: clean(f.sku || it.commercialSku, 60), cEAN: gtin, xProd: clean(it.name, 120), NCM: f.ncm!,
      ...(f.cest ? { CEST: digits(f.cest) } : {}),
      CFOP: cfop, uCom: 'UN', qCom: it.qty, vUnCom: unitario(it.unitPrice), vProd: money(vProds[i]),
      cEANTrib: gtin, uTrib: 'UN', qTrib: it.qty, vUnTrib: unitario(it.unitPrice),
      ...(fretes[i] ? { vFrete: money(fretes[i]) } : {}),
      ...(descs[i] ? { vDesc: money(descs[i]) } : {}),
      indTot: 1,
    };
    return {
      prod,
      imposto: { ICMS: { ICMSSN102: { orig: f.origem!, CSOSN: e.csosn! } }, PIS: pis(e.cst_pis!, 'PIS'), COFINS: pis(e.cst_cofins!, 'COFINS') },
    };
  });

  const channel = s.directSale ? 'venda direta' : s.platform === 'mercado' ? 'Mercado Livre' : 'Shopee';
  const infCpl = clean([e.inf_cpl, `Pedido ${channel} ${s.orderRef}`].filter(Boolean).join(' | '), 2000);
  const nfe = {
    idLote: inp.idLote, indSinc: 1,
    NFe: {
      infNFe: {
        ide: {
          cUF: UF_CODE[e.uf], cNF: inp.cNF, natOp: clean(e.nat_op, 60), mod: 55, serie: String(e.serie), nNF: inp.numero,
          dhEmi: inp.dhEmi, tpNF: 1, idDest: dentro ? 1 : 2, cMunFG: e.cmun, tpImp: 1, tpEmis: 1, cDV: 0 /* a biblioteca grava o dígito da chave aqui */, tpAmb: e.ambiente,
          finNFe: 1, indFinal: 1, indPres: s.directSale?.presence ?? 2, indIntermed: s.directSale ? 0 : 1, procEmi: 0, verProc: 'Checkout',
        },
        emit: {
          CNPJCPF: digits(e.cnpj), xNome: clean(e.razao), ...(e.fantasia ? { xFant: clean(e.fantasia) } : {}),
          enderEmit: { xLgr: clean(e.lgr), nro: clean(e.nro, 60), ...(e.cpl ? { xCpl: clean(e.cpl) } : {}), xBairro: clean(e.bairro), cMun: e.cmun, xMun: clean(e.xmun), UF: e.uf, CEP: digits(e.cep), cPais: 1058, xPais: 'Brasil', ...(e.fone ? { fone: digits(e.fone) } : {}) },
          IE: digits(e.ie), CRT: e.crt,
        },
        dest: {
          CNPJCPF: digits(b!.doc), xNome: clean(b!.name),
          enderDest: { xLgr: clean(b!.street), nro: clean(b!.number, 60) || 'S/N', ...(b!.complement ? { xCpl: clean(b!.complement) } : {}), xBairro: clean(b!.district), cMun: inp.buyerCMun!, xMun: clean(b!.city), UF: b!.uf, CEP: digits(b!.cep), cPais: 1058, xPais: 'Brasil' },
          indIEDest: b!.ie ? 1 : 9, ...(b!.ie ? { IE: b!.ie } : {}),
        },
        det,
        total: { ICMSTot: {
          vBC: '0.00', vICMS: '0.00', vICMSDeson: '0.00', vFCP: '0.00', vBCST: '0.00', vST: '0.00', vFCPST: '0.00', vFCPSTRet: '0.00',
          vProd: money(vProd), vFrete: money(s.freight), vSeg: '0.00', vDesc: money(s.discount), vII: '0.00', vIPI: '0.00', vIPIDevol: '0.00',
          vPIS: '0.00', vCOFINS: '0.00', vOutro: '0.00', vNF: money(vNF),
        } },
        transp: { modFrete: e.mod_frete! },
        pag: { detPag: { indPag: 0, tPag: payment!, ...(payment === '99' ? { xPag: 'Pagamento via intermediador' } : {}), vPag: money(vNF) } },
        ...(!s.directSale ? { infIntermed: { CNPJ: digits(intermed.cnpj), idCadIntTran: clean(intermed.id, 60) } } : {}),
        infAdic: { infCpl },
      },
    },
  };
  return { ok: true as const, nfe, problems, warnings, vNF };
}
