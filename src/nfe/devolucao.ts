// NF-e de devolução (entrada própria, finNFe 4) montada a partir da NF-e de venda AUTORIZADA.
// Copia emitente, destinatário, itens, quantidades e valores exatamente como foram faturados e referencia a chave da venda.
// A regra fiscal da devolução (natureza, CFOP, CSOSN, CST de PIS/COFINS) vem do contador: sem ela, nada é montado.
import { UF_CODE } from './montar.ts';

export type RegraDevolucao = {
  dev_nat_op?: string | null; dev_cfop_dentro?: number | null; dev_cfop_fora?: number | null;
  dev_csosn?: number | null; dev_cst_pis?: string | null; dev_cst_cofins?: string | null;
};

const PIS_NT = ['04', '05', '06', '07', '08', '09'];
const CSOSN_DEV = [102, 103, 300, 400, 900];
const clean = (s: unknown, max = 2000) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[<>&"']/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

/** O que falta na regra fiscal da devolução (lista vazia = pode montar). */
export function problemasRegraDevolucao(e: RegraDevolucao & { crt?: number }) {
  const p: string[] = [];
  if (e.crt != null && e.crt !== 1 && e.crt !== 4) p.push('Devolução só está disponível para empresas do Simples Nacional (CRT 1) ou MEI.');
  if (!e.dev_nat_op) p.push('Natureza da operação da devolução não configurada.');
  if (!e.dev_cfop_dentro || !e.dev_cfop_fora) p.push('CFOP da devolução (dentro e fora do estado) não configurado.');
  if (e.dev_csosn == null || !CSOSN_DEV.includes(Number(e.dev_csosn))) p.push('CSOSN da devolução não configurado (aceitos: 102, 103, 300, 400, 900).');
  if (!e.dev_cst_pis || !e.dev_cst_cofins) p.push('CST de PIS/COFINS da devolução não configurado.');
  return p;
}

type Entrada = { numero: number; cNF: string; dhEmi: string; serie: number; ambiente: number; idLote: number; refChave: string; refNumero: number; refSerie: number };

/** Deixa a cópia no formato que a biblioteca espera e sem o que não vale para a devolução.
 *  O XML autorizado traz CNPJ/CPF; a biblioteca só aceita o campo CNPJCPF (sem isso toda devolução parava em "Documento do emitente ausente"). */
function normalizar(copia: any): string[] {
  const doc = (p: any) => { if (!p || p.CNPJCPF) return p; const { CNPJ, CPF, ...resto } = p; return { CNPJCPF: CNPJ ?? CPF, ...resto }; };
  copia.emit = doc(copia.emit);
  if (copia.dest) copia.dest = doc(copia.dest);
  const problems: string[] = [];
  if (!copia.emit?.CNPJCPF || !copia.dest?.CNPJCPF) problems.push('A nota de venda não tem o CPF/CNPJ do comprador ou da empresa.');
  if (copia.transp?.transporta) {
    copia.transp.transporta = doc(copia.transp.transporta);
    if (!copia.transp.transporta.CNPJCPF) delete copia.transp.transporta;
  }
  // Dados do sistema que emitiu a venda e blocos que a devolução não repete
  delete copia.autXML; delete copia.infRespTec; delete copia.ide.cMunFGIBS;
  const t = copia.total?.ICMSTot;
  if (t) {
    if (['vBC', 'vICMS', 'vICMSUFDest', 'vST', 'vFCPST', 'vIPI', 'vII'].some(k => Number(t[k] ?? 0) > 0)) {
      problems.push('A nota de venda tem imposto destacado (ICMS, ST, IPI ou importação); a devolução pelo Checkout só cobre venda sem imposto destacado.');
    }
    // Os itens saem com PIS/COFINS zerado e sem o valor aproximado de tributos: o total acompanha
    if ('vPIS' in t) t.vPIS = '0.00';
    if ('vCOFINS' in t) t.vCOFINS = '0.00';
    delete t.vTotTrib;
    copia.total = { ICMSTot: t };
  }
  return problems;
}

/** orig = objeto NFe da nota de venda como foi enviado/autorizado ({ infNFe: {...} }). */
export function montarDevolucao(orig: any, e: RegraDevolucao & { crt?: number; uf: string }, inp: Entrada) {
  const problems = problemasRegraDevolucao(e);
  const inf = orig?.infNFe;
  if (!inf?.ide || !inf?.det) problems.push('XML da nota de venda ilegível: não foi possível copiar os itens.');
  if (!/^\d{44}$/.test(inp.refChave)) problems.push('Chave da nota de venda inválida.');
  if (Number(inf?.ide?.finNFe ?? 1) !== 1 || Number(inf?.ide?.tpNF ?? 1) !== 1) problems.push('Só é possível devolver uma nota de venda (saída normal).');
  if (problems.length) return { ok: false as const, problems };

  const copia = JSON.parse(JSON.stringify(inf));
  delete copia.Id; delete copia.versao;
  const impede = normalizar(copia);
  if (impede.length) return { ok: false as const, problems: impede };
  const ide = copia.ide;
  const dentro = Number(ide.idDest) === 1;
  Object.assign(ide, {
    cUF: UF_CODE[e.uf], cNF: inp.cNF, natOp: clean(e.dev_nat_op, 60), serie: String(inp.serie), nNF: inp.numero, dhEmi: inp.dhEmi,
    tpNF: 0, tpEmis: 1, tpAmb: inp.ambiente, cDV: 0, finNFe: 4, verProc: 'Checkout',
  });
  delete ide.dhSaiEnt; delete ide.dhCont; delete ide.xJust; delete ide.NFref;
  ide.NFref = [{ refNFe: inp.refChave }];

  const cfop = dentro ? e.dev_cfop_dentro! : e.dev_cfop_fora!;
  const csosn = Number(e.dev_csosn);
  const pis = (cst: string, kind: 'PIS' | 'COFINS') => PIS_NT.includes(cst)
    ? { [`${kind}NT`]: { CST: cst } }
    : { [`${kind}Outr`]: { CST: cst, vBC: '0.00', [kind === 'PIS' ? 'pPIS' : 'pCOFINS']: '0.0000', [kind === 'PIS' ? 'vPIS' : 'vCOFINS']: '0.00' } };
  const dets = Array.isArray(copia.det) ? copia.det : [copia.det];
  for (const d of dets) {
    d.prod.CFOP = cfop;
    const icmsAntigo: any = Object.values(d.imposto?.ICMS ?? {})[0] ?? {};
    const orig = icmsAntigo.orig ?? 0;
    d.imposto = {
      ICMS: csosn === 900 ? { ICMSSN900: { orig, CSOSN: 900 } } : { ICMSSN102: { orig, CSOSN: csosn } },
      PIS: pis(e.dev_cst_pis!, 'PIS'), COFINS: pis(e.dev_cst_cofins!, 'COFINS'),
    };
  }
  copia.det = dets.map((d: any) => ({ prod: d.prod, imposto: d.imposto, ...(d.infAdProd ? { infAdProd: d.infAdProd } : {}) }));
  // Devolução não tem pagamento (tPag 90 = sem pagamento, exigido para finNFe 4).
  copia.pag = { detPag: { tPag: '90', vPag: '0.00' } };
  delete copia.cobr;
  const ref = `Devolucao da NF-e ${inp.refNumero} serie ${inp.refSerie}, chave ${inp.refChave}`;
  copia.infAdic = { infCpl: clean([ref, copia.infAdic?.infCpl].filter(Boolean).join(' | '), 2000) };
  const vNF = Number(copia.total?.ICMSTot?.vNF ?? 0);
  return { ok: true as const, problems: [] as string[], vNF, nfe: { idLote: inp.idLote, indSinc: 1, NFe: { infNFe: copia } } };
}
