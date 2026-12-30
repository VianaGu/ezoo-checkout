// Importa NF-e de venda emitida em outro sistema (UpSeller, Bling…) pelo XML autorizado, só para poder devolvê-la na aba Devoluções.
// A nota fica num registro próprio (orders.source = 'nfe_importada', sem volumes): não aparece em Pedidos, não entra na
// emissão automática e não vai ao marketplace. Nada é enviado à SEFAZ aqui.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DB } from '../db.ts';
import { tx, now, audit } from '../db.ts';
import { AppError, requireRole, type Actor } from '../domain/errors.ts';

export const FONTE_IMPORTADA = 'nfe_importada';
const NS = 'http://www.portalfiscal.inf.br/nfe';
const MAX_ARQUIVOS = 100;
const INTERMEDIADOR: Record<string, string> = { '03007331000141': 'Mercado Livre', '35635824000112': 'Shopee' };
const erro = (m: string): never => { throw new AppError('XML', m, 400); };

function filhos(el: any): any[] { return Array.from(el.childNodes as any[]).filter(n => n.nodeType === 1); }
/** Elemento → objeto, na ordem do XML; campo repetido vira lista. */
function objeto(el: any): any {
  const fs = filhos(el);
  if (!fs.length) return el.textContent ?? '';
  const out: any = {};
  for (const f of fs) { const k = f.localName; const v = objeto(f); out[k] = !(k in out) ? v : Array.isArray(out[k]) ? [...out[k], v] : [out[k], v]; }
  return out;
}

const req = createRequire(import.meta.url);
function raizDoXml(xml: string): any {
  const { DOMParser } = req('@xmldom/xmldom');
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) erro('Arquivo não aceito.');
  let raiz: any;
  try {
    const falha = (m: string) => { throw new Error(m); };
    raiz = new DOMParser({ errorHandler: { warning: () => {}, error: falha, fatalError: falha } }).parseFromString(xml.replace(/^\uFEFF/, '').trim(), 'text/xml').documentElement;
  } catch { /* cai no erro abaixo */ }
  if (!raiz) erro('Não é um arquivo XML válido.');
  return raiz;
}

/** Cancelamento homologado pela SEFAZ (procEventoNFe) → chave da nota cancelada; outro arquivo → null. */
export function lerCancelamento(xml: string): string | null {
  const raiz = raizDoXml(xml);
  if (raiz.localName !== 'procEventoNFe' || raiz.namespaceURI !== NS) return null;
  const { evento, retEvento } = objeto(raiz); const pedido = evento?.infEvento, resposta = retEvento?.infEvento;
  if (!['110111', '110112'].includes(pedido?.tpEvento)) return null;
  if (!['135', '136', '155'].includes(resposta?.cStat) || resposta.chNFe !== pedido.chNFe || !/^\d{44}$/.test(pedido.chNFe)) erro('Cancelamento não homologado pela SEFAZ.');
  return pedido.chNFe;
}

/** Lê e confere uma NF-e autorizada. Lança erro com o motivo quando o arquivo não serve para devolução. */
export function lerNotaAutorizada(xml: string) {
  const { C14nCanonicalization } = req('xml-crypto');
  const raiz = raizDoXml(xml);
  if (/evento/i.test(raiz.localName)) erro('É um evento da nota (ex.: carta de correção), não a nota.');
  if (raiz.localName === 'NFe') erro('XML sem o protocolo de autorização. Baixe o XML autorizado (procNFe).');
  const filho = (el: any, nome: string) => el && filhos(el).find(f => f.localName === nome);
  const nfe = filho(raiz, 'NFe'); const inf = filho(nfe, 'infNFe'); const prot = filho(filho(raiz, 'protNFe'), 'infProt');
  if (raiz.localName !== 'nfeProc' || raiz.namespaceURI !== NS || !inf) erro('Não é o XML de uma NF-e autorizada.');
  if (!prot) erro('XML sem o protocolo de autorização. Baixe o XML autorizado (procNFe).');
  const infNFe = objeto(inf); const infProt = objeto(prot);
  const { ide, emit, total } = infNFe;
  const chave = String(inf.getAttribute('Id') ?? '').replace(/^NFe/, '');
  if (!/^\d{44}$/.test(chave) || infProt.chNFe !== chave) erro('A chave da nota não confere com o protocolo.');
  if (!['100', '150'].includes(infProt.cStat)) erro(`A nota não está autorizada (${infProt.cStat}: ${String(infProt.xMotivo ?? '').slice(0, 100)}).`);
  // A soma de verificação do protocolo garante que itens e valores são os que a SEFAZ autorizou.
  const soma = createHash('sha1').update(String(new C14nCanonicalization().process(inf, {}))).digest('base64');
  if (soma !== infProt.digVal) erro('O conteúdo do XML não é o que a SEFAZ autorizou (arquivo alterado ou corrompido). Baixe de novo.');
  if (ide?.mod !== '55') erro('Só NF-e (modelo 55).');
  if (ide.tpAmb !== '1') erro('Nota de homologação (teste), sem valor fiscal.');
  if (ide.tpNF !== '1' || ide.finNFe !== '1') erro('Só nota de venda (saída normal) pode ser devolvida.');
  if (!infNFe.dest) erro('Nota sem destinatário.');
  return { chave, infNFe, protNFe: { infProt }, cnpj: String(emit?.CNPJ ?? ''), empresa: String(emit?.xNome ?? ''), serie: Number(ide.serie), numero: Number(ide.nNF),
    valor: Number(total?.ICMSTot?.vNF ?? 0), emitidaEm: new Date(ide.dhEmi).toISOString() };
}

const lista = (v: any) => Array.isArray(v) ? v : v ? [v] : [];

function importarUma(db: DB, dataDir: string, actor: Actor, xml: string) {
  const n = lerNotaAutorizada(xml);
  const base = { numero: n.numero, serie: n.serie, chave: n.chave, valor: n.valor, emitidaEm: n.emitidaEm };
  return tx(db, () => {
    const e = db.prepare('SELECT id, razao, serie, next_number_prod FROM nfe_emitters WHERE cnpj = ?').get(n.cnpj) as any;
    if (!e) erro(`${n.empresa || 'Empresa'} (CNPJ ${n.cnpj}) não está cadastrada no Checkout.`);
    if (db.prepare('SELECT 1 FROM nfe_documents WHERE chave = ?').get(n.chave)) return { ...base, jaExistia: true };
    if (db.prepare('SELECT 1 FROM nfe_documents WHERE emitter_id = ? AND ambiente = 1 AND serie = ? AND numero = ?').get(e.id, n.serie, n.numero)) {
      erro(`O Checkout já tem outra nota ${n.numero} série ${n.serie} desta empresa.`);
    }
    // Mesma série com número que o Checkout ainda vai usar: importar travaria a emissão quando chegasse nele.
    if (n.serie === e.serie && n.numero >= e.next_number_prod) {
      erro(`A série ${n.serie} é a que o Checkout usa e o número ${n.numero} ainda não foi usado por ele. Ajuste o próximo número em Notas fiscais → Empresas.`);
    }
    const inter = n.infNFe.infIntermed;
    const loja = [INTERMEDIADOR[inter?.CNPJ] ?? '', inter?.idCadIntTran ?? ''].filter(Boolean).join(' ').slice(0, 80) || 'Sem marketplace';
    const lojaRef = `${e.id}:${loja}`;
    db.prepare("INSERT OR IGNORE INTO shops(source, platform, external_id, name) VALUES (?, 'importada', ?, ?)").run(FONTE_IMPORTADA, lojaRef, loja);
    const shopId = (db.prepare('SELECT id FROM shops WHERE source = ? AND external_id = ?').get(FONTE_IMPORTADA, lojaRef) as any).id;
    const pedido = String(lista(n.infNFe.det).map(d => d.prod?.xPed).find(Boolean) ?? `NF-${n.numero}`).slice(0, 60);
    const orderId = Number(db.prepare(`INSERT INTO orders(source, shop_id, external_id, order_number, platform, status, source_status, content_hash, synced_at)
      VALUES (?, ?, ?, ?, 'importada', 'fora_escopo', 'nota importada', ?, ?)`).run(FONTE_IMPORTADA, shopId, n.chave, pedido, n.chave, now()).lastInsertRowid);
    const dir = join(dataDir, 'nfe', 'producao', 'importadas'); mkdirSync(dir, { recursive: true });
    const proc = join(dir, `${n.chave}-procNFe.xml`); const json = join(dir, `${n.chave}.json`);
    writeFileSync(proc, xml); writeFileSync(json, JSON.stringify({ NFe: { infNFe: n.infNFe }, protNFe: n.protNFe }));
    const id = Number(db.prepare(`INSERT INTO nfe_documents(order_id, emitter_id, ambiente, serie, numero, chave, c_nf, status, cstat, motivo, protocolo, valor_total, xml_file, proc_file, created_by, created_at, updated_at)
      VALUES (?, ?, 1, ?, ?, ?, ?, 'autorizada', ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(orderId, e.id, n.serie, n.numero, n.chave, String(n.infNFe.ide.cNF), n.protNFe.infProt.cStat,
      String(n.protNFe.infProt.xMotivo ?? '').slice(0, 500), n.protNFe.infProt.nProt ?? null, n.valor, json, proc, actor.userId, n.emitidaEm, now()).lastInsertRowid);
    audit(db, { userId: actor.userId, action: 'nfe.importada', entity: 'nfe', entityId: id, details: { chave: n.chave, emitterId: e.id } });
    return { ...base, jaExistia: false };
  });
}

/** Cancelamento de nota importada: ela sai de Para devolver. Nota emitida pelo próprio Checkout não muda por arquivo. */
function cancelarImportada(db: DB, actor: Actor, chave: string) {
  const d = db.prepare(`SELECT n.id, n.status, o.source FROM nfe_documents n JOIN orders o ON o.id = n.order_id WHERE n.chave = ? AND n.finalidade = 'venda'`).get(chave) as any;
  if (!d || d.source !== FONTE_IMPORTADA) erro('Cancelamento de uma nota que não foi importada.');
  if (d.status !== 'cancelada') tx(db, () => {
    db.prepare("UPDATE nfe_documents SET status = 'cancelada', updated_at = ? WHERE id = ?").run(now(), d.id);
    audit(db, { userId: actor.userId, action: 'nfe.cancelada', entity: 'nfe', entityId: d.id, details: { importada: true } });
  });
  return { chave, cancelada: true };
}

/** Importa vários XMLs; um arquivo ruim não impede os outros. */
export function importarNotas(db: DB, dataDir: string, actor: Actor, arquivos: { nome?: string; xml?: string }[]) {
  requireRole(actor, 'supervisor');
  if (!arquivos.length || arquivos.length > MAX_ARQUIVOS) throw new AppError('XML', `Envie de 1 a ${MAX_ARQUIVOS} arquivos por vez.`, 400);
  return arquivos.map(a => {
    const nome = String(a?.nome ?? '').slice(0, 200);
    try {
      const xml = String(a?.xml ?? ''); const cancelada = lerCancelamento(xml);
      return { nome, ok: true as const, ...(cancelada ? cancelarImportada(db, actor, cancelada) : importarUma(db, dataDir, actor, xml)) };
    }
    catch (err: any) {
      if (!(err instanceof AppError)) console.error('[importar xml]', err?.message);
      return { nome, ok: false as const, erro: err instanceof AppError ? err.message : 'Não foi possível ler este arquivo.' };
    }
  });
}
