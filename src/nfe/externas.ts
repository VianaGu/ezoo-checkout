// Planilha de notas do UpSeller (28/12/2026): índice das notas emitidas fora do Checkout, em nfe_externas.
// Diz o pedido da loja e se a venda já foi devolvida/cancelada lá. NÃO substitui o XML: a planilha não tem produtos nem impostos.
import type { DB } from '../db.ts';
import { audit, now, tx } from '../db.ts';
import { AppError, requireRole } from '../domain/errors.ts';
import type { Actor } from '../domain/errors.ts';

export const MAX_LINHAS = 3000; // por chamada; a tela manda em partes
type Linha = { chave?: string; cnpj?: string; serie?: unknown; numero?: unknown; tipo?: string; estado?: string; pedido?: string; pedidoUp?: string; loja?: string; valor?: unknown; data?: string };

/** Grava as linhas (repetir a planilha só atualiza). Linha ruim é contada por motivo e não impede as outras. */
export function importarPlanilha(db: DB, actor: Actor, linhas: Linha[]) {
  requireRole(actor, 'supervisor');
  if (!linhas.length || linhas.length > MAX_LINHAS) throw new AppError('PLANILHA', `Envie de 1 a ${MAX_LINHAS} linhas por vez.`, 400);
  const empresas = new Set((db.prepare('SELECT cnpj FROM nfe_emitters').all() as any[]).map(e => e.cnpj));
  const recusadas: Record<string, number> = {}; let gravadas = 0;
  const grava = db.prepare(`INSERT INTO nfe_externas(chave, cnpj, serie, numero, tipo, cancelada, pedido, pedido_up, loja, valor_cent, emitida_em, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(chave) DO UPDATE SET tipo = excluded.tipo, cancelada = excluded.cancelada, pedido = excluded.pedido, pedido_up = excluded.pedido_up,
      loja = excluded.loja, valor_cent = excluded.valor_cent, emitida_em = excluded.emitida_em, updated_at = excluded.updated_at`);
  tx(db, () => {
    for (const l of linhas) {
      const txt = (v: unknown, n = 60) => String(v ?? '').trim().slice(0, n);
      const chave = txt(l.chave); const cnpj = txt(l.cnpj).replace(/\D/g, ''); const estado = txt(l.estado).toLowerCase();
      const tipo = ({ normal: 'venda', return: 'devolucao' } as Record<string, string>)[txt(l.tipo).toLowerCase()];
      const valor = Math.round(Math.abs(Number(l.valor)) * 100); const pedido = txt(l.pedido);
      const motivo = !/^\d{44}$/.test(chave) || chave.slice(6, 20) !== cnpj || Number(chave.slice(22, 25)) !== Number(l.serie) || Number(chave.slice(25, 34)) !== Number(l.numero) ? 'Chave não confere com CNPJ, série e número'
        : !empresas.has(cnpj) ? `Empresa de CNPJ ${cnpj} não está cadastrada no Checkout`
        : !tipo ? 'Tipo de nota desconhecido'
        : !/^(emitid|cancelad)[oa]$/.test(estado) ? `Estado "${estado.slice(0, 30)}" não é de nota autorizada`
        : !pedido || !Number.isFinite(valor) ? 'Sem número de pedido ou valor' : null;
      if (motivo) { recusadas[motivo] = (recusadas[motivo] ?? 0) + 1; continue; }
      grava.run(chave, cnpj, Number(l.serie), Number(l.numero), tipo, estado.startsWith('cancel') ? 1 : 0, pedido, txt(l.pedidoUp) || null, txt(l.loja) || null, valor, txt(l.data, 19) || null, now());
      gravadas++;
    }
    audit(db, { userId: actor.userId, action: 'nfe.planilha_externa', details: { gravadas, recusadas } });
  });
  return { gravadas, recusadas };
}

export type Externa = { pedido: string; pedidoUp: string | null; loja: string | null; situacao: 'livre' | 'devolvida' | 'cancelada' | 'conferir'; devolucaoNumero: number | null };

/** Situação de uma venda segundo a planilha; null = a nota não está nela. Calculada na hora: a devolução pode ter vindo em outra planilha. */
export function situacaoExterna(db: DB, chave: string): Externa | null {
  const v = db.prepare("SELECT * FROM nfe_externas WHERE chave = ? AND tipo = 'venda'").get(chave) as any;
  if (!v) return null;
  const base = { pedido: v.pedido, pedidoUp: v.pedido_up, loja: v.loja, devolucaoNumero: null };
  if (v.cancelada) return { ...base, situacao: 'cancelada' };
  const irmas = db.prepare('SELECT tipo, numero, valor_cent FROM nfe_externas WHERE cnpj = ? AND pedido = ? AND cancelada = 0').all(v.cnpj, v.pedido) as any[];
  const vendas = irmas.filter(n => n.tipo === 'venda'), devs = irmas.filter(n => n.tipo === 'devolucao');
  const minhas = devs.filter(d => d.valor_cent === v.valor_cent); const iguais = vendas.filter(x => x.valor_cent === v.valor_cent).length;
  if (minhas.length >= iguais) return { ...base, situacao: 'devolvida', devolucaoNumero: iguais === 1 ? minhas[0].numero : null };
  // Duas vendas de mesmo valor no pedido e só uma devolvida, ou devolução de valor diferente (parcial): não dá para saber qual.
  if (minhas.length || devs.some(d => !vendas.some(x => x.valor_cent === d.valor_cent))) return { ...base, situacao: 'conferir' };
  return { ...base, situacao: 'livre' };
}

export const bloqueioExterna = (x: Externa | null) => x?.situacao === 'devolvida' ? `Já devolvida em outro sistema${x.devolucaoNumero ? ` pela NF-e ${x.devolucaoNumero}` : ''} (planilha importada).`
  : x?.situacao === 'cancelada' ? 'Venda cancelada em outro sistema (planilha importada).'
  : x?.situacao === 'conferir' ? 'O pedido tem outra nota já devolvida em outro sistema e a planilha não diz qual. Confira lá antes.' : null;

/** Totais das chaves enviadas (depois de gravar a planilha inteira). */
export function resumoExternas(db: DB, chaves: string[]) {
  const r = { vendas: 0, devolvidas: 0, canceladas: 0, conferir: 0, livres: 0, semXml: 0 };
  const tem = db.prepare("SELECT 1 FROM nfe_documents WHERE chave = ? AND finalidade = 'venda'");
  for (const c of chaves.slice(0, MAX_LINHAS)) {
    const x = situacaoExterna(db, String(c)); if (!x) continue;
    r.vendas++;
    if (x.situacao === 'devolvida') r.devolvidas++; else if (x.situacao === 'cancelada') r.canceladas++; else if (x.situacao === 'conferir') r.conferir++;
    else { r.livres++; if (!tem.get(String(c))) r.semXml++; }
  }
  return r;
}
