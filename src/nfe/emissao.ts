// Emissão de NF-e pela SEFAZ via @treeunfe/nfe (assinatura com certificado A1).
// Regras de segurança:
// - Ambiente padrão = 2 (homologação). Produção só com liberação explícita de um admin, por emitente.
// - Número da nota reservado em transação (BEGIN IMMEDIATE) e nunca reaproveitado para outro pedido.
// - Timeout/erro de rede: a nota fica "processando" e é CONSULTADA pela chave antes de qualquer reenvio.
// - Senha do certificado fica no cofre (credenciais.db), o .pfx na pasta de dados — nada no OneDrive.
// - Valor da nota vem dos itens, frete e desconto do pedido.
import { randomInt } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../config.ts';
import { createSecureContext } from 'node:tls';
import { createRequire } from 'node:module';
import type { DB } from '../db.ts';
import { tx, now, audit } from '../db.ts';
import { AppError, requireRole } from '../domain/errors.ts';
import type { TokenBroker } from '../channels/broker.ts';
import type { MarketplacesProvider } from '../providers/marketplaces.ts';
import { fetchFiscalSource, type FiscalSource } from './fonte.ts';
import { aplicarValorDaLoja } from './valor-loja.ts';
import { completarComprador, ligacaoDaLoja } from './bling.ts';
import { completarIntermediador } from './intermediador.ts';
import { manualOrder, manualFiscalSource } from './manual.ts';
import { cityCode } from './ibge.ts';
import { consultaCadastro, CAD_URLS } from './cadastro.ts';
import { buildNFe, ratear, dhEmiSP, validaCNPJ, UF_CODE, type Emitter, type ItemFiscal } from './montar.ts';
import { FONTE_IMPORTADA } from './importar.ts';
import { bloqueioExterna, situacaoExterna } from './externas.ts';
import { montarDevolucao, problemasRegraDevolucao } from './devolucao.ts';

type Actor = { userId: number; role: string };
const digits = (s: unknown) => String(s ?? '').replace(/\D/g, '');

// ------------------------------------------------------------------ chave de acesso
export function chaveAcesso(p: { uf: string; dhEmi: string; cnpj: string; serie: number; numero: number; cNF: string; tpEmis?: number }) {
  const aamm = p.dhEmi.slice(2, 4) + p.dhEmi.slice(5, 7);
  const base = `${UF_CODE[p.uf]}${aamm}${digits(p.cnpj).padStart(14, '0')}55${String(p.serie).padStart(3, '0')}${String(p.numero).padStart(9, '0')}${p.tpEmis ?? 1}${p.cNF}`;
  if (base.length !== 43) throw new Error('Chave de acesso com tamanho inválido.');
  let soma = 0, peso = 2;
  for (let i = base.length - 1; i >= 0; i--) { soma += (base.charCodeAt(i) - 48) * peso; peso = peso === 9 ? 2 : peso + 1; }
  const resto = soma % 11;
  return base + (resto < 2 ? 0 : 11 - resto);
}
/** cNF: 8 dígitos aleatórios, diferente do número da nota. */
export function novoCNF(numero: number) {
  for (;;) { const c = String(randomInt(0, 100_000_000)).padStart(8, '0'); if (c !== String(numero).padStart(8, '0')) return c; }
}

// ------------------------------------------------------------------ configuração (emitentes, lojas, produtos)
const nfeDir = (dataDir: string, ...p: string[]) => { const d = join(dataDir, 'nfe', ...p); mkdirSync(d, { recursive: true }); return d; };

export function setEmitterActive(db: DB, actor: Actor, emitterId: number, active: boolean) {
  requireRole(actor as any, 'administrador');
  const result = db.prepare('UPDATE nfe_emitters SET active = ?, updated_at = ? WHERE id = ?').run(active ? 1 : 0, now(), emitterId);
  if (!result.changes) throw new AppError('EMITENTE', 'Emitente não encontrado.', 404);
  audit(db, { userId: actor.userId, action: 'nfe.conta_status', details: { emitterId, active } });
  return { ok: true };
}

export function listEmitters(db: DB) {
  return db.prepare(`SELECT e.*, t.name AS classe, (SELECT count(*) FROM shop_fiscal f JOIN shops s ON s.id = f.shop_id WHERE f.emitter_id = e.id AND s.source <> 'loja_fisica') AS lojas,
      (SELECT count(*) FROM shop_fiscal f WHERE f.emitter_id = e.id AND f.emissao_ativa = 1) AS lojas_ativas
    FROM nfe_emitters e LEFT JOIN tax_classes t ON t.id = e.tax_class_id ORDER BY e.razao`).all();
}

// ------------------------------------------------------------------ classes de impostos
export const DEV_KEYS = ['dev_nat_op', 'dev_cfop_dentro', 'dev_cfop_fora', 'dev_csosn', 'dev_cst_pis', 'dev_cst_cofins'] as const;
export const RULE_KEYS = ['nat_op', 'cfop_dentro', 'cfop_fora', 'csosn', 'cst_icms', 'cst_pis', 'cst_cofins', 'mod_frete', 't_pag', 'inf_cpl', ...DEV_KEYS] as const;
export const CSOSN_DEVOLUCAO = [102, 103, 300, 400, 900];
/** Regra fiscal da devolução: valores do contador; validados como os da venda. */
function devRules(b: any) {
  const n = (v: unknown) => (v === '' || v == null ? null : Number(v));
  const s = (v: unknown) => (v === '' || v == null ? null : String(v).trim());
  const out = { dev_nat_op: s(b.dev_nat_op), dev_cfop_dentro: n(b.dev_cfop_dentro), dev_cfop_fora: n(b.dev_cfop_fora), dev_csosn: n(b.dev_csosn), dev_cst_pis: s(b.dev_cst_pis), dev_cst_cofins: s(b.dev_cst_cofins) };
  if (out.dev_csosn != null && !CSOSN_DEVOLUCAO.includes(out.dev_csosn)) throw new AppError('CSOSN', 'CSOSN da devolução aceito: 102, 103, 300, 400 ou 900.', 400);
  for (const k of ['dev_cfop_dentro', 'dev_cfop_fora'] as const) { const v = out[k]; if (v != null && !/^[1-7]\d{3}$/.test(String(v))) throw new AppError('CFOP', 'CFOP da devolução deve ter 4 dígitos.', 400); }
  for (const k of ['dev_cst_pis', 'dev_cst_cofins'] as const) { const v = out[k]; if (v != null && !/^\d{2}$/.test(v)) throw new AppError('CST', 'CST de PIS/COFINS da devolução deve ter 2 dígitos.', 400); }
  return out;
}
/** Regra fiscal efetiva: a classe de impostos da conta tem prioridade; campo vazio na classe usa o da conta. */
export function effectiveEmitter(db: DB, e: any) {
  if (!e?.tax_class_id) return e;
  const t = db.prepare('SELECT * FROM tax_classes WHERE id = ?').get(e.tax_class_id) as any;
  if (!t) return e;
  const out = { ...e };
  for (const k of RULE_KEYS) if (t[k] != null && t[k] !== '') out[k] = t[k];
  return out;
}
export function listTaxClasses(db: DB) {
  return db.prepare(`SELECT t.*, (SELECT count(*) FROM nfe_emitters e WHERE e.tax_class_id = t.id) AS contas FROM tax_classes t ORDER BY t.name`).all();
}
export function saveTaxClass(db: DB, actor: Actor, b: any) {
  requireRole(actor as any, 'administrador');
  const name = String(b.name ?? '').trim(); if (!name) throw new AppError('NOME', 'Dê um nome para a classe de impostos.', 400);
  const n = (v: unknown) => (v === '' || v == null ? null : Number(v));
  const s = (v: unknown) => (v === '' || v == null ? null : String(v).trim());
  const csosn = n(b.csosn); if (csosn != null && ![102, 103, 300, 400].includes(csosn)) throw new AppError('CSOSN', 'CSOSN aceito: 102, 103, 300 ou 400.', 400);
  for (const k of ['cfop_dentro', 'cfop_fora']) { const v = n(b[k]); if (v != null && !/^[1-7]\d{3}$/.test(String(v))) throw new AppError('CFOP', 'CFOP deve ter 4 dígitos.', 400); }
  for (const k of ['cst_pis', 'cst_cofins']) { const v = s(b[k]); if (v != null && !/^\d{2}$/.test(v)) throw new AppError('CST', 'CST de PIS/COFINS deve ter 2 dígitos.', 400); }
  const row = { name, crt_alvo: n(b.crt_alvo), nat_op: s(b.nat_op), cfop_dentro: n(b.cfop_dentro), cfop_fora: n(b.cfop_fora), csosn, cst_icms: s(b.cst_icms),
    cst_pis: s(b.cst_pis), cst_cofins: s(b.cst_cofins), mod_frete: n(b.mod_frete), t_pag: s(b.t_pag), inf_cpl: s(b.inf_cpl), ...devRules(b), ts: now() };
  if (b.id) db.prepare(`UPDATE tax_classes SET name=:name, crt_alvo=:crt_alvo, nat_op=:nat_op, cfop_dentro=:cfop_dentro, cfop_fora=:cfop_fora, csosn=:csosn, cst_icms=:cst_icms,
      cst_pis=:cst_pis, cst_cofins=:cst_cofins, mod_frete=:mod_frete, t_pag=:t_pag, inf_cpl=:inf_cpl, dev_nat_op=:dev_nat_op, dev_cfop_dentro=:dev_cfop_dentro,
      dev_cfop_fora=:dev_cfop_fora, dev_csosn=:dev_csosn, dev_cst_pis=:dev_cst_pis, dev_cst_cofins=:dev_cst_cofins, updated_at=:ts WHERE id=:id`).run({ ...row, id: Number(b.id) } as any);
  else db.prepare(`INSERT INTO tax_classes(name, crt_alvo, nat_op, cfop_dentro, cfop_fora, csosn, cst_icms, cst_pis, cst_cofins, mod_frete, t_pag, inf_cpl,
      dev_nat_op, dev_cfop_dentro, dev_cfop_fora, dev_csosn, dev_cst_pis, dev_cst_cofins, created_at, updated_at)
      VALUES (:name,:crt_alvo,:nat_op,:cfop_dentro,:cfop_fora,:csosn,:cst_icms,:cst_pis,:cst_cofins,:mod_frete,:t_pag,:inf_cpl,
      :dev_nat_op,:dev_cfop_dentro,:dev_cfop_fora,:dev_csosn,:dev_cst_pis,:dev_cst_cofins,:ts,:ts)`).run(row as any);
  audit(db, { userId: actor.userId, action: 'nfe.classe_impostos', details: { name } });
  return { ok: true };
}
export function deleteTaxClass(db: DB, actor: Actor, id: number) {
  requireRole(actor as any, 'administrador');
  const used = (db.prepare('SELECT count(*) AS n FROM nfe_emitters WHERE tax_class_id = ?').get(id) as any).n;
  if (used) throw new AppError('EM_USO', `Classe em uso por ${used} conta(s). Troque a classe delas antes.`, 400);
  db.prepare('DELETE FROM tax_classes WHERE id = ?').run(id);
  return { ok: true };
}
export function setEmitterClass(db: DB, actor: Actor, emitterId: number, classId: number | null) {
  requireRole(actor as any, 'administrador');
  if (classId && !db.prepare('SELECT 1 FROM tax_classes WHERE id = ?').get(classId)) throw new AppError('CLASSE', 'Classe de impostos não encontrada.', 404);
  db.prepare('UPDATE nfe_emitters SET tax_class_id = ?, updated_at = ? WHERE id = ?').run(classId || null, now(), emitterId);
  audit(db, { userId: actor.userId, action: 'nfe.conta_classe', details: { emitterId, classId } });
  return { ok: true };
}
export function emitterDetail(db: DB, emitterId: number) {
  const e = (listEmitters(db) as any[]).find(x => x.id === emitterId);
  if (!e) throw new AppError('EMITENTE', 'Conta NF-e não encontrada.', 404);
    const lojas = db.prepare(`SELECT s.id AS shop_id, s.platform, s.name, f.intermed_cnpj, f.intermed_id, f.emissao_ativa, f.inclui_frete, f.valor_percentual_bps,
      coalesce(f.emissao_automatica, 0) AS emissao_automatica, f.emissao_automatica_desde,
      coalesce(f.organizar_automatico, 0) AS organizar_automatico,
      (SELECT count(*) FROM nfe_auto_queue q JOIN orders o ON o.id=q.order_id WHERE o.shop_id=s.id AND q.status='processando') AS auto_processando,
      (SELECT count(*) FROM nfe_auto_queue q JOIN orders o ON o.id=q.order_id WHERE o.shop_id=s.id AND q.status='bloqueada') AS auto_bloqueadas
    FROM shop_fiscal f JOIN shops s ON s.id = f.shop_id WHERE f.emitter_id = ? AND s.source <> 'loja_fisica' ORDER BY s.platform, s.name`).all(emitterId);
  const livres = db.prepare(`SELECT s.id AS shop_id, s.platform, s.name, e.razao AS outra_conta FROM shops s LEFT JOIN shop_fiscal f ON f.shop_id = s.id
    LEFT JOIN nfe_emitters e ON e.id = f.emitter_id WHERE s.source NOT IN ('manual_fiscal', 'loja_fisica') AND (f.emitter_id IS NULL OR f.emitter_id <> ?) ORDER BY s.platform, s.name`).all(emitterId);
  const { cert_file, ...safe } = e;
  return { conta: { ...safe, tem_certificado: !!cert_file }, efetiva: effectiveEmitter(db, safe), lojas, livres, classes: listTaxClasses(db) };
}

export function saveEmitter(db: DB, actor: Actor, b: any) {
  requireRole(actor as any, 'administrador');
  const cnpj = digits(b.cnpj);
  if (!validaCNPJ(cnpj)) throw new AppError('CNPJ', 'CNPJ inválido.', 400);
  const uf = String(b.uf ?? '').toUpperCase();
  if (!UF_CODE[uf]) throw new AppError('UF', 'UF inválida.', 400);
  for (const k of ['razao', 'ie', 'lgr', 'nro', 'bairro', 'xmun', 'cep']) if (!String(b[k] ?? '').trim()) throw new AppError('CAMPO', `Campo obrigatório: ${k}.`, 400);
  const crt = Number(b.crt); if (![1, 2, 3, 4].includes(crt)) throw new AppError('CRT', 'Regime (CRT) inválido.', 400);
  const n = (v: unknown) => (v === '' || v == null ? null : Number(v));
  const s = (v: unknown) => (v === '' || v == null ? null : String(v).trim());
  const ts = now();
  const row = {
    cnpj, razao: String(b.razao).trim(), fantasia: s(b.fantasia), ie: digits(b.ie) || String(b.ie).trim().toUpperCase(), crt, uf,
    cmun: Number(b.cmun), xmun: String(b.xmun).trim(), lgr: String(b.lgr).trim(), nro: String(b.nro).trim(), cpl: s(b.cpl), bairro: String(b.bairro).trim(),
    cep: digits(b.cep), fone: s(b.fone), serie: Number(b.serie || 1),
    nat_op: s(b.nat_op), cfop_dentro: n(b.cfop_dentro), cfop_fora: n(b.cfop_fora), csosn: n(b.csosn), cst_icms: s(b.cst_icms),
    cst_pis: s(b.cst_pis), cst_cofins: s(b.cst_cofins), mod_frete: n(b.mod_frete), t_pag: s(b.t_pag), inf_cpl: s(b.inf_cpl),
    ...devRules(b),
  };
  if (!row.cmun || String(row.cmun).length !== 7) throw new AppError('CMUN', 'Código IBGE do município do emitente inválido (7 dígitos).', 400);
  const ex = db.prepare('SELECT * FROM nfe_emitters WHERE cnpj = ?').get(cnpj) as any;
  if (ex) for (const k of RULE_KEYS) if (!(k in b)) (row as any)[k] = ex[k];
  if (ex && !('serie' in b)) row.serie = ex.serie;
  if (ex) {
    const { cnpj: _cnpj, ...dados } = row; // o SQLite recusa parâmetro que não está no comando
    db.prepare(`UPDATE nfe_emitters SET razao=:razao, fantasia=:fantasia, ie=:ie, crt=:crt, uf=:uf, cmun=:cmun, xmun=:xmun, lgr=:lgr, nro=:nro, cpl=:cpl, bairro=:bairro,
      cep=:cep, fone=:fone, serie=:serie, nat_op=:nat_op, cfop_dentro=:cfop_dentro, cfop_fora=:cfop_fora, csosn=:csosn, cst_icms=:cst_icms, cst_pis=:cst_pis,
      cst_cofins=:cst_cofins, mod_frete=:mod_frete, t_pag=:t_pag, inf_cpl=:inf_cpl, dev_nat_op=:dev_nat_op, dev_cfop_dentro=:dev_cfop_dentro, dev_cfop_fora=:dev_cfop_fora,
      dev_csosn=:dev_csosn, dev_cst_pis=:dev_cst_pis, dev_cst_cofins=:dev_cst_cofins, updated_at=:ts WHERE id=:id`).run({ ...dados, ts, id: ex.id } as any);
  } else {
    db.prepare(`INSERT INTO nfe_emitters(cnpj, razao, fantasia, ie, crt, uf, cmun, xmun, lgr, nro, cpl, bairro, cep, fone, serie, nat_op, cfop_dentro, cfop_fora, csosn,
      cst_icms, cst_pis, cst_cofins, mod_frete, t_pag, inf_cpl, dev_nat_op, dev_cfop_dentro, dev_cfop_fora, dev_csosn, dev_cst_pis, dev_cst_cofins, created_at, updated_at) VALUES (:cnpj,:razao,:fantasia,:ie,:crt,:uf,:cmun,:xmun,:lgr,:nro,:cpl,:bairro,:cep,:fone,:serie,
      :nat_op,:cfop_dentro,:cfop_fora,:csosn,:cst_icms,:cst_pis,:cst_cofins,:mod_frete,:t_pag,:inf_cpl,:dev_nat_op,:dev_cfop_dentro,:dev_cfop_fora,:dev_csosn,:dev_cst_pis,:dev_cst_cofins,:ts,:ts)`).run({ ...row, ts } as any);
  }
  audit(db, { userId: actor.userId, action: 'nfe.emitente_salvo', details: { cnpj } });
  return db.prepare('SELECT * FROM nfe_emitters WHERE cnpj = ?').get(cnpj);
}

export function setSeries(db: DB, actor: Actor, emitterId: number, serie: number) {
  requireRole(actor as any, 'administrador');
  if (!Number.isInteger(serie) || serie < 1 || serie > 889) throw new AppError('SERIE', 'Informe uma série de 1 a 889.', 400);
  const r = db.prepare('UPDATE nfe_emitters SET serie = ?, updated_at = ? WHERE id = ?').run(serie, now(), emitterId);
  if (!r.changes) throw new AppError('EMITENTE', 'Emitente não encontrado.', 404);
  audit(db, { userId: actor.userId, action: 'nfe.serie', details: { emitterId, serie } });
  return { ok: true };
}

/** Ajusta o próximo número (ex.: continuar a numeração do sistema anterior). Só para cima, nunca para trás. */
export function setNextNumber(db: DB, actor: Actor, emitterId: number, ambiente: number, next: number) {
  requireRole(actor as any, 'administrador');
  if (![1, 2].includes(ambiente) || !Number.isInteger(next) || next < 1 || next > 999_999_999) throw new AppError('NUMERO', 'Informe um ambiente válido e um número de 1 a 999999999.', 400);
  const col = ambiente === 1 ? 'next_number_prod' : 'next_number_homolog';
  const e = db.prepare(`SELECT ${col} AS cur FROM nfe_emitters WHERE id = ?`).get(emitterId) as any;
  if (!e) throw new AppError('EMITENTE', 'Emitente não encontrado.', 404);
  const used = (db.prepare(`SELECT max(n.numero) AS m FROM nfe_documents n JOIN orders o ON o.id = n.order_id JOIN nfe_emitters e ON e.id = n.emitter_id
    WHERE n.emitter_id = ? AND n.ambiente = ? AND (o.source <> ? OR n.finalidade = 'devolucao' OR n.serie = e.serie)`).get(emitterId, ambiente, FONTE_IMPORTADA) as any).m ?? 0;
  if (!(next > used)) throw new AppError('NUMERO', `O próximo número precisa ser maior que o último já usado no sistema (${used}).`, 400);
  db.prepare(`UPDATE nfe_emitters SET ${col} = ?, updated_at = ? WHERE id = ?`).run(next, now(), emitterId);
  audit(db, { userId: actor.userId, action: 'nfe.numeracao_ajustada', details: { emitterId, ambiente, de: e.cur, para: next } });
  return { ok: true };
}

/** Liga a produção para um emitente. Exige admin e confirmação digitada (CNPJ). */
export function setAmbiente(db: DB, actor: Actor, emitterId: number, ambiente: number, confirmCnpj?: string) {
  requireRole(actor as any, 'administrador');
  const e = db.prepare('SELECT * FROM nfe_emitters WHERE id = ?').get(emitterId) as any;
  if (!e) throw new AppError('EMITENTE', 'Emitente não encontrado.', 404);
  if (ambiente === 1) {
    if (digits(confirmCnpj) !== e.cnpj) throw new AppError('CONFIRMA', 'Para ligar a PRODUÇÃO digite o CNPJ do emitente.', 400);
    const ok = (db.prepare("SELECT count(*) AS n FROM nfe_documents WHERE emitter_id = ? AND ambiente = 2 AND (status = 'autorizada' OR (status = 'cancelada' AND protocolo IS NOT NULL))").get(emitterId) as any).n; // nota de teste cancelada DEPOIS de autorizada também prova que a emissão funciona
    if (!ok) throw new AppError('HOMOLOG', `Autorize pelo menos uma nota em homologação de ${e.razao} antes de ligar a produção (pode ser uma nota de teste cancelada depois).`, 400);
    db.prepare('UPDATE nfe_emitters SET ambiente = 1, producao_liberada_por = ?, producao_liberada_em = ?, updated_at = ? WHERE id = ?').run(actor.userId, now(), now(), emitterId);
  } else db.prepare('UPDATE nfe_emitters SET ambiente = 2, updated_at = ? WHERE id = ?').run(now(), emitterId);
  audit(db, { userId: actor.userId, action: 'nfe.ambiente', details: { emitterId, ambiente } });
  return { ok: true };
}

export function listShopFiscal(db: DB) {
  return db.prepare(`SELECT s.id AS shop_id, s.platform, s.name, f.emitter_id, f.intermed_cnpj, f.intermed_id, coalesce(f.emissao_ativa, 0) AS emissao_ativa,
      coalesce(f.inclui_frete, 1) AS inclui_frete, f.valor_percentual_bps, coalesce(f.emissao_automatica, 0) AS emissao_automatica,
      f.emissao_automatica_desde,
      coalesce(f.organizar_automatico, 0) AS organizar_automatico,
      (SELECT count(*) FROM nfe_auto_queue q JOIN orders o ON o.id=q.order_id WHERE o.shop_id=s.id AND q.status='processando') AS auto_processando,
      (SELECT count(*) FROM nfe_auto_queue q JOIN orders o ON o.id=q.order_id WHERE o.shop_id=s.id AND q.status='bloqueada') AS auto_bloqueadas
    FROM shops s LEFT JOIN shop_fiscal f ON f.shop_id = s.id WHERE s.source NOT IN ('manual_fiscal', 'loja_fisica', 'nfe_importada') ORDER BY s.platform, s.name`).all();
}
export function saveShopFiscal(db: DB, actor: Actor, shopId: number, b: any) {
  requireRole(actor as any, 'administrador');
  const shop = db.prepare("SELECT s.platform, f.emitter_id, f.valor_percentual_bps, coalesce(f.emissao_automatica, 0) AS emissao_automatica, f.emissao_automatica_desde, coalesce(f.organizar_automatico, 0) AS organizar_automatico, f.organizar_automatico_desde FROM shops s LEFT JOIN shop_fiscal f ON f.shop_id = s.id WHERE s.id = ? AND s.source NOT IN ('manual_fiscal', 'loja_fisica')").get(shopId) as any;
  if (!shop) throw new AppError('LOJA', 'Loja não encontrada.', 404);
  if ('emitter_anterior' in b && (Number(b.emitter_anterior) || null) !== shop.emitter_id) {
    throw new AppError('LOJA', 'Outra configuração já alterou esta associação. Atualize a tela e tente novamente.', 409);
  }
  const ic = digits(b.intermed_cnpj);
  if (ic && !validaCNPJ(ic)) throw new AppError('CNPJ', 'CNPJ do intermediador inválido.', 400);
  const percentualBps = b.valor_percentual_bps == null || b.valor_percentual_bps === ''
    ? null : Number(b.valor_percentual_bps);
  if (percentualBps != null && (!Number.isInteger(percentualBps) || percentualBps < 1 || percentualBps > 10000 || !['mercado', 'shopee', 'tiktok'].includes(String(shop.platform)))) {
    throw new AppError('PERCENTUAL', 'Informe um percentual entre 0,01% e 100% para uma loja do Mercado Livre, Shopee ou TikTok.', 400);
  }
  const automatic = b.emissao_automatica === true || b.emissao_automatica === 1 || b.emissao_automatica === 'on';
  if (automatic && !shop.emissao_automatica && b.confirmAuto !== 'ATIVAR EMISSÃO AUTOMÁTICA') {
    throw new AppError('CONFIRMACAO', 'Para ativar, confirme que o Checkout poderá transmitir notas reais automaticamente à SEFAZ.', 400);
  }
  if (automatic) {
    if (!b.emissao_ativa || !b.emitter_id) throw new AppError('AUTO_NFE', 'Associe um emitente e ligue a emissão pelo Checkout antes de ativar a automação.', 400);
    if (!['mercado', 'shopee', 'tiktok'].includes(String(shop.platform))) throw new AppError('AUTO_NFE', 'A emissão automática está disponível para Mercado Livre, Shopee e TikTok.', 400);
    const emitter = db.prepare('SELECT active, ambiente FROM nfe_emitters WHERE id = ?').get(Number(b.emitter_id)) as any;
    if (!emitter?.active || emitter.ambiente !== 1) throw new AppError('AUTO_NFE', 'A automação exige um emitente ativo configurado em produção.', 400);
  }
  // Organizar o envio sozinho: só com a emissão ligada (sem a nota aceita não há o que organizar). Campo ausente = fica como está.
  const pedeOrganizar = 'organizar_automatico' in b ? b.organizar_automatico === true || b.organizar_automatico === 1 : !!shop.organizar_automatico;
  const organizar = pedeOrganizar && !!b.emissao_ativa && !!b.emitter_id;
  if (organizar && !['shopee', 'tiktok'].includes(String(shop.platform))) throw new AppError('ORGANIZAR', 'Organizar o envio só existe na Shopee e no TikTok.', 400);
  if (organizar && !shop.organizar_automatico && b.confirmOrganizar !== true) throw new AppError('CONFIRMACAO', 'Confirme que o Checkout poderá marcar a coleta sozinho nesta loja.', 400);
  const organizarDesde = !organizar ? null : shop.organizar_automatico ? shop.organizar_automatico_desde : b.organizarPendentes === true ? '2000-01-01' : now();
  const enabledAt = automatic ? (shop.emissao_automatica ? shop.emissao_automatica_desde : now()) : null;
  db.prepare(`INSERT INTO shop_fiscal(shop_id, emitter_id, intermed_cnpj, intermed_id, emissao_ativa, inclui_frete, valor_percentual_bps, emissao_automatica, emissao_automatica_desde) VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(shop_id) DO UPDATE SET emitter_id=excluded.emitter_id, intermed_cnpj=excluded.intermed_cnpj, intermed_id=excluded.intermed_id,
      emissao_ativa=excluded.emissao_ativa, inclui_frete=excluded.inclui_frete, valor_percentual_bps=excluded.valor_percentual_bps,
      emissao_automatica=excluded.emissao_automatica, emissao_automatica_desde=excluded.emissao_automatica_desde`)
    .run(shopId, b.emitter_id ? Number(b.emitter_id) : null, ic || null, String(b.intermed_id ?? '').trim() || null, b.emissao_ativa && b.emitter_id ? 1 : 0, b.inclui_frete === false || b.inclui_frete === 0 ? 0 : 1, percentualBps, automatic ? 1 : 0, enabledAt);
  db.prepare('UPDATE shop_fiscal SET organizar_automatico = ?, organizar_automatico_desde = ? WHERE shop_id = ?').run(organizar ? 1 : 0, organizarDesde, shopId);
  audit(db, { userId: actor.userId, action: 'nfe.loja_fiscal', details: { shopId, emitter: b.emitter_id, ativa: !!b.emissao_ativa, automatica: automatic, percentualBps, organizar, organizarDesde } });
  return { ok: true };
}

export function saveProductFiscal(db: DB, actor: Actor, kind: 'produto' | 'kit', id: number, b: any) {
  requireRole(actor as any, 'supervisor');
  const ncm = digits(b.ncm); if (ncm && ncm.length !== 8) throw new AppError('NCM', 'NCM deve ter 8 dígitos.', 400);
  const cest = digits(b.cest); if (cest && cest.length !== 7) throw new AppError('CEST', 'CEST deve ter 7 dígitos.', 400);
  const origem = b.origem === '' || b.origem == null ? null : Number(b.origem);
  if (origem != null && !(origem >= 0 && origem <= 8)) throw new AppError('ORIGEM', 'Origem deve ser de 0 a 8.', 400);
  const t = kind === 'kit' ? 'kits' : 'products';
  if (kind === 'kit') db.prepare(`UPDATE kits SET ncm = ?, cest = ?, origem = ? WHERE id = ?`).run(ncm || null, cest || null, origem, id);
  else if ('gtin' in b) db.prepare('UPDATE products SET ncm = ?, cest = ?, origem = ?, gtin = ? WHERE id = ?').run(ncm || null, cest || null, origem, digits(b.gtin) || null, id);
  else db.prepare('UPDATE products SET ncm = ?, cest = ?, origem = ? WHERE id = ?').run(ncm || null, cest || null, origem, id);
  audit(db, { userId: actor.userId, action: 'nfe.fiscal_produto', details: { t, id, ncm } });
  return { ok: true };
}

// ------------------------------------------------------------------ certificado A1
export function saveCertificate(db: DB, broker: TokenBroker, dataDir: string, actor: Actor, emitterId: number, pfxBase64: string, senha: string) {
  requireRole(actor as any, 'administrador');
  const e = db.prepare('SELECT * FROM nfe_emitters WHERE id = ?').get(emitterId) as any;
  if (!e) throw new AppError('EMITENTE', 'Emitente não encontrado.', 404);
  const pfx = Buffer.from(String(pfxBase64 ?? ''), 'base64');
  if (pfx.length < 500) throw new AppError('PFX', 'Arquivo de certificado inválido.', 400);
  try { createSecureContext({ pfx, passphrase: senha }); }
  catch { throw new AppError('SENHA', 'Senha do certificado incorreta ou arquivo .pfx inválido.', 400); }
  const info = certInfo(pfx, senha);
  if (info.cnpj && info.cnpj.slice(0, 8) !== e.cnpj.slice(0, 8)) throw new AppError('CNPJ_CERT', `Este certificado é do CNPJ ${info.cnpj}, não do emitente ${e.cnpj}.`, 400);
  const file = join(nfeDir(dataDir, 'certs'), `${e.cnpj}.pfx`);
  writeFileSync(file, pfx);
  broker.upsertApp(`nfe:${e.cnpj}` as any, { senha });
  db.prepare('UPDATE nfe_emitters SET cert_file = ?, cert_validade = ?, updated_at = ? WHERE id = ?').run(file, info.validade, now(), emitterId);
  audit(db, { userId: actor.userId, action: 'nfe.certificado', details: { cnpj: e.cnpj, validade: info.validade } });
  return { ok: true, validade: info.validade, titular: info.titular };
}

function certInfo(pfx: Buffer, senha: string): { validade: string | null; cnpj: string | null; titular: string | null } {
  try {
    // node-forge vem com a biblioteca de NF-e; só para ler validade/titular do certificado
    const forge = createRequire(import.meta.url)('node-forge');
    const p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(pfx.toString('binary')), senha);
    const bags = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag] ?? [];
    const cert = bags.map((b: any) => b.cert).find((c: any) => c && !c.extensions?.find((x: any) => x.name === 'basicConstraints' && x.cA)) ?? bags[0]?.cert;
    const cn = String(cert?.subject?.getField('CN')?.value ?? '');
    return { validade: cert ? cert.validity.notAfter.toISOString() : null, cnpj: cn.match(/(\d{14})/)?.[1] ?? null, titular: cn || null };
  } catch { return { validade: null, cnpj: null, titular: null }; }
}

/**
 * Cadastro automático: o certificado A1 traz CNPJ e razão social; o resto (IE, endereço, município, regime)
 * vem da Consulta Cadastro da própria SEFAZ, feita com o mesmo certificado. A regra fiscal (CFOP, CSOSN,
 * PIS/COFINS, pagamento) NÃO é preenchida: fica para o contador.
 */
export async function emitterFromCertificate(db: DB, broker: TokenBroker, dataDir: string, actor: Actor, pfxBase64: string, senha: string, uf: string) {
  requireRole(actor as any, 'administrador');
  uf = String(uf ?? '').toUpperCase();
  if (!UF_CODE[uf]) throw new AppError('UF', 'Escolha a UF da empresa.', 400);
  const pfx = Buffer.from(String(pfxBase64 ?? ''), 'base64');
  if (pfx.length < 500) throw new AppError('PFX', 'Arquivo de certificado inválido.', 400);
  try { createSecureContext({ pfx, passphrase: senha }); }
  catch { throw new AppError('SENHA', 'Senha do certificado incorreta ou arquivo .pfx inválido.', 400); }
  const info = certInfo(pfx, senha);
  if (!info.cnpj || !validaCNPJ(info.cnpj)) throw new AppError('CNPJ_CERT', 'Não encontrei um CNPJ neste certificado. Use o e-CNPJ A1 da empresa.', 400);
  if (info.validade && Date.parse(info.validade) < Date.now()) throw new AppError('VENCIDO', `Certificado vencido em ${info.validade.slice(0, 10)}.`, 400);

  // Consulta Cadastro na SEFAZ (só leitura)
  let cad: any = null; let consulta = 'ok';
  if (CAD_URLS[uf]) {
    // SP (e outros com endereço próprio): consulta direta no webservice oficial, com o mesmo certificado
    try {
      const r = await consultaCadastro(uf, info.cnpj, pfx, senha);
      if (r.cadastro) {
        const k = r.cadastro;
        if (!k.cmun && k.xmun) { try { k.cmun = (await cityCode(dataDir, uf, k.xmun))?.code ?? null; } catch { /* manual */ } }
        cad = { IE: k.ie, xNome: k.razao, xFant: k.fantasia, xRegApur: k.regime, cSit: k.situacao,
          ender: { xLgr: k.lgr, nro: k.nro, xCpl: k.cpl, xBairro: k.bairro, cMun: k.cmun, xMun: k.xmun, CEP: k.cep } };
      } else consulta = `SEFAZ-${uf} não retornou o cadastro: ${r.cStat ?? ''} ${r.xMotivo ?? ''}`.trim();
    } catch (err: any) { consulta = `Consulta Cadastro na SEFAZ-${uf} falhou: ${String(err?.message ?? err).slice(0, 160)}`; }
  } else try {
    const NFe = await lib();
    const base = nfeDir(dataDir, 'homologacao', info.cnpj);
    const c = new NFe({ ambiente: 1, versaoDF: '4.00', UF: uf, certificadoPfx: pfx, senhaCertificado: senha, useForSchemaValidation: 'validateSchemaJsBased',
      connection: { timeout: 30_000 }, log: { exibirLogNoConsole: false, armazenarLogs: true, pathLogs: join(base, 'logs') } });
    const r = await c.ConsultaCadastro({ UF: uf, CNPJ: info.cnpj });
    const find = (o: any): any => { if (!o || typeof o !== 'object') return null; if (o.infCad) return Array.isArray(o.infCad) ? (o.infCad.find((x: any) => String(x.cSit) === '1') ?? o.infCad[0]) : o.infCad; for (const v of Object.values(o)) { const f = find(v); if (f) return f; } return null; };
    cad = find(r);
    if (!cad) consulta = `SEFAZ-${uf} não retornou o cadastro (${String(JSON.stringify(r).match(/"xMotivo":"([^"]+)/)?.[1] ?? 'sem resposta')}).`;
  } catch (err: any) { consulta = `Consulta Cadastro indisponível na SEFAZ-${uf}: ${String(err?.message ?? err).slice(0, 160)}`; }

  const en = cad?.ender ?? {};
  const reg = String(cad?.xRegApur ?? '').toUpperCase();
  const crt = /SIMEI|MEI\b/.test(reg) ? 4 : /SIMPLES/.test(reg) ? 1 : reg ? 3 : 1;
  const razao = String(cad?.xNome ?? info.titular?.split(':')[0] ?? '').trim();
  const ts = now();
  const ex = db.prepare('SELECT id FROM nfe_emitters WHERE cnpj = ?').get(info.cnpj) as any;
  const row = {
    razao: razao || info.cnpj, fantasia: cad?.xFant ? String(cad.xFant) : null, ie: cad?.IE ? digits(cad.IE) : '', crt, uf,
    cmun: Number(en.cMun ?? 0), xmun: String(en.xMun ?? ''), lgr: String(en.xLgr ?? ''), nro: String(en.nro ?? ''), cpl: en.xCpl ? String(en.xCpl) : null,
    bairro: String(en.xBairro ?? ''), cep: digits(en.CEP),
  };
  let emitterId: number;
  if (ex) {
    emitterId = ex.id;
    if (cad) db.prepare(`UPDATE nfe_emitters SET razao=:razao, fantasia=:fantasia, ie=:ie, crt=:crt, uf=:uf, cmun=:cmun, xmun=:xmun, lgr=:lgr, nro=:nro, cpl=:cpl, bairro=:bairro, cep=:cep, updated_at=:ts WHERE id=:id`).run({ ...row, ts, id: ex.id } as any);
  } else {
    emitterId = Number(db.prepare(`INSERT INTO nfe_emitters(cnpj, razao, fantasia, ie, crt, uf, cmun, xmun, lgr, nro, cpl, bairro, cep, created_at, updated_at)
      VALUES (:cnpj,:razao,:fantasia,:ie,:crt,:uf,:cmun,:xmun,:lgr,:nro,:cpl,:bairro,:cep,:ts,:ts)`).run({ ...row, cnpj: info.cnpj, ts } as any).lastInsertRowid);
  }
  const file = join(nfeDir(dataDir, 'certs'), `${info.cnpj}.pfx`);
  writeFileSync(file, pfx);
  broker.upsertApp(`nfe:${info.cnpj}` as any, { senha });
  db.prepare('UPDATE nfe_emitters SET cert_file = ?, cert_validade = ?, updated_at = ? WHERE id = ?').run(file, info.validade, ts, emitterId);
  audit(db, { userId: actor.userId, action: 'nfe.emitente_pelo_certificado', details: { cnpj: info.cnpj, uf, consulta, situacao: cad?.cSit ?? null } });
  const faltando = [!row.ie && 'Inscrição Estadual', !row.lgr && 'endereço', String(row.cmun).length !== 7 && 'código IBGE da cidade', !row.cep && 'CEP'].filter(Boolean);
  return { id: emitterId, cnpj: info.cnpj, razao: row.razao, uf, crt, regime: cad?.xRegApur ?? null, situacao: cad?.cSit != null ? (String(cad.cSit) === '1' ? 'habilitada' : 'não habilitada') : null,
    validade: info.validade, consulta, faltando, novo: !ex };
}

/** Preenche IE/endereço/regime de um emitente já cadastrado, usando o certificado guardado (Consulta Cadastro, só leitura). */
export async function refreshEmitterFromSefaz(db: DB, broker: TokenBroker, dataDir: string, actor: Actor, emitterId: number) {
  requireRole(actor as any, 'administrador');
  const e = db.prepare('SELECT * FROM nfe_emitters WHERE id = ?').get(emitterId) as any;
  if (!e) throw new AppError('EMITENTE', 'Emitente não encontrado.', 404);
  if (!e.cert_file || !existsSync(e.cert_file)) throw new AppError('CERT', 'Envie o certificado A1 deste CNPJ primeiro.', 400);
  const senha = broker.app(`nfe:${e.cnpj}` as any)?.senha;
  if (!senha) throw new AppError('CERT', 'Senha do certificado não encontrada no cofre. Envie o certificado de novo.', 400);
  if (!CAD_URLS[e.uf]) throw new AppError('UF', `Consulta de cadastro automática ainda não disponível para ${e.uf}. Preencha à mão.`, 400);
  const r = await consultaCadastro(e.uf, e.cnpj, readFileSync(e.cert_file), senha);
  if (!r.cadastro) throw new AppError('SEFAZ', `SEFAZ-${e.uf} não retornou o cadastro: ${r.cStat ?? ''} ${r.xMotivo ?? ''}`.trim(), 502);
  const k = r.cadastro;
  // SP não devolve o código IBGE: completa pela lista oficial do IBGE (nome da cidade + UF)
  if (!k.cmun && k.xmun) { try { k.cmun = (await cityCode(dataDir, e.uf, k.xmun))?.code ?? null; } catch { /* fica para preencher à mão */ } }
  const reg = String(k.regime ?? '').toUpperCase();
  const crt = /SIMEI|MEI\b/.test(reg) ? 4 : /SIMPLES/.test(reg) ? 1 : reg ? 3 : e.crt;
  db.prepare(`UPDATE nfe_emitters SET razao = coalesce(?, razao), fantasia = coalesce(?, fantasia), ie = coalesce(?, ie), crt = ?, cmun = coalesce(?, cmun),
      xmun = coalesce(?, xmun), lgr = coalesce(?, lgr), nro = coalesce(?, nro), cpl = coalesce(?, cpl), bairro = coalesce(?, bairro), cep = coalesce(?, cep), updated_at = ? WHERE id = ?`)
    .run(k.razao, k.fantasia, k.ie ? digits(k.ie) : null, crt, k.cmun, k.xmun, k.lgr, k.nro || 'S/N', k.cpl, k.bairro, k.cep ? digits(k.cep) : null, now(), e.id);
  audit(db, { userId: actor.userId, action: 'nfe.emitente_sefaz', details: { cnpj: e.cnpj, cStat: r.cStat, situacao: k.situacao } });
  return { razao: k.razao, ie: k.ie, regime: k.regime, situacao: k.situacao === '1' ? 'habilitada' : 'não habilitada', cidade: k.xmun, cmun: k.cmun, crt };
}

// ------------------------------------------------------------------ cliente SEFAZ
let NFeLib: any = null;
async function lib() { if (!NFeLib) { garantirOpenssl(); NFeLib = (await import('@treeunfe/nfe')).NFe; } return NFeLib; }

// A @treeunfe lê o certificado A1 com o pacote "pem", que chama o programa openssl. Aberto pelo atalho, o servidor
// não tem o openssl do Git no PATH ("Could not find openssl"): procuramos nos lugares conhecidos e avisamos o pem.
// Os certificados A1 (ICP-Brasil) usam cifra antiga: o pem chama "openssl pkcs12 -legacy", que exige o provider
// "legacy". O openssl do Git em usr\bin NÃO tem esse provider (falha "openssl exit code: 1"); o de mingw64\bin tem.
// Por isso testamos cada candidato e preferimos o que carrega o legacy.
const temLegacy = (bin: string) => { try { execFileSync(bin, ['list', '-providers', '-provider', 'legacy'], { stdio: 'ignore', timeout: 5000, windowsHide: true }); return true; } catch { return false; } };
export function garantirOpenssl(env = process.env, existe = existsSync, testa = temLegacy): string | null {
  if (env.OPENSSL_BIN && existe(env.OPENSSL_BIN) && testa(env.OPENSSL_BIN)) return env.OPENSSL_BIN;
  const pf = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs'), 'C:\\Program Files'].filter(Boolean) as string[];
  const candidatos = [...new Set([
    join(ROOT, 'runtime', 'openssl', 'openssl.exe'), join(ROOT, 'runtime', 'openssl.exe'),
    ...pf.flatMap(p => [join(p, 'Git', 'mingw64', 'bin', 'openssl.exe'), join(p, 'OpenSSL-Win64', 'bin', 'openssl.exe'), join(p, 'OpenSSL', 'bin', 'openssl.exe')]),
    ...(env.PATH ?? env.Path ?? '').split(';').filter(Boolean).map(d => join(d, 'openssl.exe')),
    ...pf.map(p => join(p, 'Git', 'usr', 'bin', 'openssl.exe')),
  ])].filter(c => { try { return existe(c); } catch { return false; } });
  const achado = candidatos.find(c => testa(c)) ?? candidatos[0];
  if (achado) { env.OPENSSL_BIN = achado; return achado; }
  if (process.platform === 'win32') throw new AppError('OPENSSL', 'O programa openssl não foi encontrado neste computador; ele é necessário para ler o certificado A1. Instale o Git para Windows (git-scm.com) e reabra o Checkout.', 500);
  return null;
}

export const naoConsta = (msg: string) => /\b217\b|n[aã]o consta na base/i.test(msg);

// Erro cru da biblioteca/SEFAZ vira mensagem legível na tela (antes aparecia só "Erro interno").
async function sefaz<T>(oque: string, fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (err: any) {
    if (err instanceof AppError) throw err;
    console.error('[nfe]', oque, err?.message);
    throw new AppError('SEFAZ', `${oque} falhou: ${String(err?.message ?? err).slice(0, 300)}`, 502);
  }
}

async function client(broker: TokenBroker, dataDir: string, e: any, ambiente = e.ambiente) {
  if (!e.cert_file || !existsSync(e.cert_file)) throw new AppError('CERT', `Certificado A1 do CNPJ ${e.cnpj} não enviado. Envie em Configurações fiscais.`, 400);
  const senha = broker.app(`nfe:${e.cnpj}` as any)?.senha;
  if (!senha) throw new AppError('CERT', 'Senha do certificado não encontrada no cofre. Envie o certificado de novo.', 400);
  const NFe = await lib();
  const base = nfeDir(dataDir, ambiente === 1 ? 'producao' : 'homologacao', e.cnpj);
  return new NFe({
    ambiente, versaoDF: '4.00', UF: e.uf,
    certificadoPfx: readFileSync(e.cert_file), senhaCertificado: senha,
    useForSchemaValidation: 'validateSchemaJsBased',
    connection: { timeout: 45_000 },
    armazenarXMLAutorizacao: true, pathXMLAutorizacao: join(base, 'autorizadas'),
    armazenarXMLConsulta: true, pathXMLConsulta: join(base, 'envios'),
    armazenarXMLRetorno: true, pathXMLRetorno: join(base, 'retornos'),
    armazenarRetornoEmJSON: false, incluirTimestampNoNomeDosArquivos: true,
    log: { exibirLogNoConsole: false, armazenarLogs: true, pathLogs: join(base, 'logs') },
  });
}

export async function statusServico(db: DB, broker: TokenBroker, dataDir: string, emitterId: number) {
  const e = db.prepare('SELECT * FROM nfe_emitters WHERE id = ?').get(emitterId) as any;
  if (!e) throw new AppError('EMITENTE', 'Emitente não encontrado.', 404);
  const c = await sefaz('Conexão com a SEFAZ', () => client(broker, dataDir, e));
  const r = await c.ConsultaStatusServico();
  const ret = r?.retConsStatServ ?? r;
  return { ambiente: e.ambiente, uf: e.uf, cStat: String(ret?.cStat ?? ''), xMotivo: String(ret?.xMotivo ?? JSON.stringify(r).slice(0, 300)) };
}

// ------------------------------------------------------------------ emissão
function loadOrderContext(db: DB, orderId: number) {
  const o = db.prepare(`SELECT o.*, s.name AS shop_name, s.platform AS shop_platform, f.emitter_id, f.intermed_cnpj, f.intermed_id, f.emissao_ativa, coalesce(f.inclui_frete, 1) AS inclui_frete, f.valor_percentual_bps
    FROM orders o JOIN shops s ON s.id = o.shop_id LEFT JOIN shop_fiscal f ON f.shop_id = s.id WHERE o.id = ?`).get(orderId) as any;
  if (!o) throw new AppError('PEDIDO', 'Pedido não encontrado.', 404);
  if (o.status === 'cancelado') throw new AppError('CANCELADO', 'Pedido cancelado: não emite nota.', 400);
  if (o.fulfill_external) throw new AppError('FULL', 'Pedido Full/FBA: a nota é do marketplace.', 400);
  const manual = o.source === 'manual_fiscal' ? manualOrder(db, orderId) : undefined;
  if (manual) return { o, manual, e: effectiveEmitter(db, db.prepare('SELECT * FROM nfe_emitters WHERE id = ?').get(manual.emitter_id)) };
  if (!o.emitter_id) throw new AppError('SEM_EMITENTE', `A loja ${o.shop_name} não tem CNPJ emitente configurado.`, 400);
  if (!o.emissao_ativa) throw new AppError('LOJA_DESLIGADA', `Emissão de NF-e desligada para a loja ${o.shop_name}. Ligue em Configurações fiscais (e desligue o emissor antigo).`, 400);
  const e = effectiveEmitter(db, db.prepare('SELECT * FROM nfe_emitters WHERE id = ? AND active = 1').get(o.emitter_id) as any);
  if (!e) throw new AppError('EMITENTE', 'Emitente da loja não encontrado.', 400);
  return { o, e, manual };
}

function fiscalForItems(db: DB, platform: string, skus: string[]): ItemFiscal[] {
  return skus.map(sku => {
    const m = db.prepare(`SELECT m.product_id, m.kit_id, p.sku AS psku, p.ncm AS pncm, p.cest AS pcest, p.origem AS porig, p.gtin AS pgtin,
        k.sku AS ksku, k.ncm AS kncm, k.cest AS kcest, k.origem AS korig
      FROM sku_mappings m LEFT JOIN products p ON p.id = m.product_id LEFT JOIN kits k ON k.id = m.kit_id
      WHERE m.platform = ? AND upper(m.commercial_sku) = upper(?) AND m.verified = 1`).get(platform, sku) as any;
    if (!m) return { kind: null, ncm: null, cest: null, origem: null, gtin: null, sku: null };
    return m.kit_id
      ? { kind: 'kit', sku: m.ksku, ncm: m.kncm, cest: m.kcest, origem: m.korig, gtin: null, kitId: Number(m.kit_id) }
      : { kind: 'produto', sku: m.psku, ncm: m.pncm, cest: m.pcest, origem: m.porig, gtin: m.pgtin };
  });
}

/** A nota sai pelos itens do kit, não pelo kit: cada componente vira uma linha com o SKU, NCM, CEST, origem e GTIN dele.
 *  O valor do kit é dividido pela quantidade de unidades (o Checkout não tem o preço de cada item) e a soma fecha no centavo.
 *  Kit sem composição ativa fica como está e o buildNFe bloqueia. */
export function abrirKits(db: DB, source: FiscalSource, fiscal: ItemFiscal[]): { source: FiscalSource; fiscal: ItemFiscal[] } {
  const items: FiscalSource['items'] = []; const fisc: ItemFiscal[] = [];
  source.items.forEach((it, i) => {
    const f = fiscal[i];
    const comps = f?.kitId ? db.prepare(`SELECT p.sku, p.name, p.variant, p.ncm, p.cest, p.origem, p.gtin, kc.qty FROM kit_versions v
      JOIN kit_components kc ON kc.kit_version_id = v.id JOIN products p ON p.id = kc.product_id
      WHERE v.kit_id = ? AND v.active = 1 ORDER BY p.sku`).all(f.kitId) as any[] : [];
    if (!comps.length) { items.push(it); fisc.push(f); return; }
    const valores = ratear(Math.round(it.qty * it.unitPrice * 100) / 100, comps.map(c => c.qty));
    comps.forEach((c, k) => {
      const qty = it.qty * c.qty;
      items.push({ commercialSku: c.sku, name: [c.name, c.variant].filter(Boolean).join(' - '), qty, unitPrice: valores[k] / qty, kit: f.sku ?? it.commercialSku });
      fisc.push({ kind: 'produto', sku: c.sku, ncm: c.ncm, cest: c.cest, origem: c.origem, gtin: c.gtin });
    });
  });
  return { source: { ...source, items }, fiscal: fisc };
}

/** Confere tudo e devolve a prévia (valores, problemas) sem reservar número nem enviar. */
export async function previewOrder(db: DB, prov: MarketplacesProvider | null, dataDir: string, orderId: number) {
  const { o, e, manual } = loadOrderContext(db, orderId);
  if (!e?.active) throw new AppError('EMITENTE', 'A empresa emitente está inativa.', 400);
  if (!manual && !prov) throw new AppError('MODO', 'NF-e de marketplace só funciona no modo Pedidos reais.', 400);
  if (!manual) await completarIntermediador(db, prov, o);
  const manualFiscal = manual && manualFiscalSource(db, manual, o.order_number);
  const { source: original, aviso } = manualFiscal ? { source: manualFiscal.source, aviso: undefined } : await completarComprador(await fetchFiscalSource(prov!, o.platform, o.shop_name, o.order_number,
    o.platform === 'mercado' ? String(o.external_id).split(':').at(-1) : undefined, String(o.external_id ?? '')), ligacaoDaLoja(db, o.shop_id), o.valor_percentual_bps);
  const comValor = aplicarValorDaLoja(original, !!manualFiscal || !!o.inclui_frete, manualFiscal ? null : o.valor_percentual_bps);
  const { source, fiscal } = abrirKits(db, comValor, manualFiscal?.fiscal ?? fiscalForItems(db, o.platform, comValor.items.map(i => i.commercialSku)));
  let cmun: number | null = null;
  if (source.buyer?.uf && source.buyer.city) { try { cmun = (await cityCode(dataDir, source.buyer.uf, source.buyer.city))?.code ?? null; } catch (err: any) { source.problems.push(`Não consegui consultar o IBGE: ${err.message}`); } }
  const r = buildNFe({ emitter: e as Emitter, source, buyerCMun: cmun, fiscal, intermed: { cnpj: o.intermed_cnpj, id: o.intermed_id }, numero: 1, cNF: '00000000', dhEmi: dhEmiSP(), idLote: 1 });
  if (aviso) r.warnings.push(aviso);
  return { o, e, source, fiscal, cmun, revision: manual?.revision, ...r };
}

function docView(d: any) { return d && { id: d.id, status: d.status, numero: d.numero, serie: d.serie, chave: d.chave, ambiente: d.ambiente, cstat: d.cstat, motivo: d.motivo, protocolo: d.protocolo, valor: d.valor_total }; }

export async function emitirPedido(db: DB, broker: TokenBroker, prov: MarketplacesProvider | null, dataDir: string, actor: Actor, orderId: number, confirmed?: { ambiente?: number; revision?: number; totalCentavos?: number }) {
  requireRole(actor as any, 'supervisor');
  const ctx = loadOrderContext(db, orderId);
  const amb = ctx.e.ambiente;
  if (!ctx.manual && !prov) throw new AppError('MODO', 'NF-e de marketplace só funciona no modo Pedidos reais.', 400);
  if ((confirmed?.ambiente != null && confirmed.ambiente !== amb) ||
      (ctx.manual && (confirmed?.ambiente !== amb || confirmed.revision !== ctx.manual.revision))) {
    throw new AppError('PREVIA', 'O pedido ou ambiente mudou. Abra a prévia novamente antes de emitir.', 409);
  }
  const viva = db.prepare("SELECT * FROM nfe_documents WHERE order_id = ? AND finalidade = 'venda' AND ambiente = ? AND status IN ('processando','autorizada')").get(orderId, amb) as any;
  if (viva?.status === 'autorizada') return { already: true, doc: docView(viva) };
  if (viva?.status === 'processando') return { doc: docView(await consultarDocumento(db, broker, dataDir, actor, viva.id)), consultada: true };

  const pv = await previewOrder(db, prov, dataDir, orderId);
  if (!pv.ok) throw new AppError('NFE_BLOQUEADA', 'Nota não enviada:\n• ' + pv.problems.join('\n• '), 400);
  if (confirmed?.totalCentavos != null && confirmed.totalCentavos !== Math.round(pv.vNF * 100)) {
    throw new AppError('PREVIA', 'O valor da nota mudou. Abra a prévia novamente antes de emitir.', 409);
  }

  // Reserva o número (ou reaproveita o da última tentativa rejeitada DESTE pedido)
  const dhEmi = dhEmiSP();
  const doc = tx(db, () => {
    const e = db.prepare('SELECT * FROM nfe_emitters WHERE id = ?').get(ctx.e.id) as any;
    if (!e?.active || e.ambiente !== amb || pv.e.id !== e.id) {
      throw new AppError('PREVIA', 'O emitente ou ambiente mudou. Abra a prévia novamente antes de emitir.', 409);
    }
    if (pv.source.directSale?.presence === 1) {
      const atual = loadOrderContext(db, orderId);
      if (atual.e.id !== pv.e.id || atual.e.id !== e.id || atual.e.ambiente !== amb ||
          atual.o.inclui_frete !== pv.o.inclui_frete) {
        throw new AppError('PREVIA', 'A configuração da loja mudou. Abra a prévia novamente antes de emitir.', 409);
      }
    }
    if (ctx.manual) {
      const current = manualOrder(db, orderId);
      if (current?.revision !== pv.revision || current?.revision !== confirmed?.revision || !e.active || e.ambiente !== amb) {
        throw new AppError('PREVIA', 'O pedido ou ambiente mudou. Abra a prévia novamente antes de emitir.', 409);
      }
      if (amb === 1 && db.prepare("SELECT 1 FROM nfe_documents WHERE order_id = ? AND finalidade = 'venda' AND ambiente = 1 AND status IN ('cancelada','denegada')").get(orderId)) {
        throw new AppError('NFE', 'Este pedido já possui uma NF-e cancelada ou denegada em produção.', 400);
      }
      if (db.prepare("SELECT 1 FROM nfe_documents WHERE order_id = ? AND finalidade = 'venda' AND ambiente = ? AND status IN ('processando','autorizada')").get(orderId, amb)) {
        throw new AppError('NFE', 'Já existe uma emissão para este pedido. Atualize a lista.', 409);
      }
    }
    const prev = db.prepare("SELECT * FROM nfe_documents WHERE order_id = ? AND finalidade = 'venda' AND ambiente = ? AND emitter_id = ? AND status IN ('rejeitada','erro') ORDER BY id DESC LIMIT 1").get(orderId, amb, e.id) as any;
    if (prev) {
      const chave = chaveAcesso({ uf: e.uf, dhEmi, cnpj: e.cnpj, serie: prev.serie, numero: prev.numero, cNF: prev.c_nf });
      db.prepare("UPDATE nfe_documents SET status = 'processando', chave = ?, cstat = NULL, motivo = NULL, tentativas = tentativas + 1, valor_total = ?, updated_at = ? WHERE id = ?").run(chave, pv.vNF, now(), prev.id);
      return db.prepare('SELECT * FROM nfe_documents WHERE id = ?').get(prev.id) as any;
    }
    const col = amb === 1 ? 'next_number_prod' : 'next_number_homolog';
    const numero = e[col] as number;
    db.prepare(`UPDATE nfe_emitters SET ${col} = ${col} + 1 WHERE id = ?`).run(e.id);
    const cNF = novoCNF(numero);
    const chave = chaveAcesso({ uf: e.uf, dhEmi, cnpj: e.cnpj, serie: e.serie, numero, cNF });
    const id = Number(db.prepare(`INSERT INTO nfe_documents(order_id, emitter_id, ambiente, serie, numero, chave, c_nf, status, valor_total, created_by, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?, 'processando', ?, ?, ?, ?)`).run(orderId, e.id, amb, e.serie, numero, chave, cNF, pv.vNF, actor.userId, now(), now()).lastInsertRowid);
    return db.prepare('SELECT * FROM nfe_documents WHERE id = ?').get(id) as any;
  });

  const built = buildNFe({ emitter: { ...(pv.e as Emitter), serie: doc.serie, ambiente: amb }, source: pv.source, buyerCMun: pv.cmun, fiscal: pv.fiscal,
    intermed: { cnpj: pv.o.intermed_cnpj, id: pv.o.intermed_id }, numero: doc.numero, cNF: doc.c_nf, dhEmi, idLote: doc.id });
  if (!built.ok) throw new AppError('NFE_BLOQUEADA', built.problems.join('\n'), 400);
  (built.nfe.NFe.infNFe as any).Id = doc.chave;
  // Cópia do que foi enviado: se a SEFAZ não responder, a consulta pela chave completa com o protocolo
  const sent = join(nfeDir(dataDir, amb === 1 ? 'producao' : 'homologacao', 'docs'), `${doc.chave}.json`);
  writeFileSync(sent, JSON.stringify({ NFe: built.nfe.NFe }));
  db.prepare('UPDATE nfe_documents SET xml_file = ? WHERE id = ?').run(sent, doc.id);
  doc.xml_file = sent;

  let c: any;
  try { c = await client(broker, dataDir, ctx.e, amb); }
  catch (err: any) { // nada foi enviado (certificado/senha): pode tentar de novo com o mesmo número
    db.prepare("UPDATE nfe_documents SET status = 'erro', motivo = ?, updated_at = ? WHERE id = ?").run(String(err?.message ?? err).slice(0, 500), now(), doc.id);
    throw err instanceof AppError ? err : new AppError('SEFAZ', 'Não foi possível preparar o envio: ' + String(err?.message ?? err).slice(0, 300), 502);
  }
  let resp: any;
  try {
    resp = await c.Autorizacao(built.nfe);
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    // Só é certeza de "não enviado" quando a validação local do XML falhou. Qualquer outra falha PODE ter chegado
    // à SEFAZ: fica "processando" e é consultada pela chave antes de reenviar (217 = não consta -> volta a "erro").
    const local = /Valida[çc][ãa]o do XML|Validacao do XML/i.test(msg);
    db.prepare('UPDATE nfe_documents SET status = ?, motivo = ?, updated_at = ? WHERE id = ?').run(local ? 'erro' : 'processando', msg.slice(0, 500), now(), doc.id);
    audit(db, { userId: actor.userId, action: 'nfe.falha_envio', details: { docId: doc.id, orderId, local, msg: msg.slice(0, 200) } });
    throw new AppError('SEFAZ', local ? `XML recusado na validação antes do envio: ${msg}` : `Falha no envio (${msg.slice(0, 160)}). A nota ${doc.numero} ficou "processando": clique em Consultar antes de reenviar.`, 502);
  }
  return { doc: docView(registrarRetorno(db, dataDir, actor, doc, resp?.[0], built.warnings)), warnings: built.warnings };
}

function registrarRetorno(db: DB, dataDir: string, actor: Actor, doc: any, x: any, warnings: string[] = []) {
  const inf = x?.protNFe?.infProt ?? {};
  const cStat = String(inf.cStat ?? '');
  // 204 = duplicidade: a nota já entrou na SEFAZ numa tentativa anterior -> consultar pela chave
  const status = cStat === '100' || cStat === '150' ? 'autorizada' : ['110', '301', '302', '303'].includes(cStat) ? 'denegada' : (cStat === '204' || !cStat) ? 'processando' : 'rejeitada';
  let file: string | null = null; let proc: string | null = null;
  if (status === 'autorizada' && x) {
    file = join(nfeDir(dataDir, doc.ambiente === 1 ? 'producao' : 'homologacao', 'docs'), `${doc.chave}.json`);
    writeFileSync(file, JSON.stringify(x));
    const e = db.prepare('SELECT cnpj FROM nfe_emitters WHERE id = ?').get(doc.emitter_id) as any;
    proc = findOrBuildProc(dataDir, doc.ambiente, e.cnpj, doc.chave);
  }
  db.prepare('UPDATE nfe_documents SET status = ?, cstat = ?, motivo = ?, protocolo = ?, xml_file = coalesce(?, xml_file), proc_file = coalesce(?, proc_file), updated_at = ? WHERE id = ?')
    .run(status, cStat || null, String(inf.xMotivo ?? '').slice(0, 500) || null, inf.nProt ? String(inf.nProt) : null, file, proc, now(), doc.id);
  audit(db, { userId: actor.userId, action: `nfe.${status}`, details: { docId: doc.id, orderId: doc.order_id, numero: doc.numero, cStat, warnings } });
  return db.prepare('SELECT * FROM nfe_documents WHERE id = ?').get(doc.id);
}

/** XML oficial (nfeProc). Usa o arquivo gravado pela biblioteca; se não houver (ex.: autorizada via consulta),
 *  monta com a NF-e ASSINADA que foi enviada + o protocolo devolvido pela SEFAZ. */
function findOrBuildProc(dataDir: string, ambiente: number, cnpj: string, chave: string): string | null {
  const base = join(dataDir, 'nfe', ambiente === 1 ? 'producao' : 'homologacao', cnpj);
  const files = (d: string) => { try { return readdirSync(join(base, d)).filter(f => /\.xml$/i.test(f)).map(f => join(base, d, f)); } catch { return []; } };
  const newest = (list: string[], needle: string) => list.map(f => ({ f, t: statSync(f).mtimeMs })).sort((a, b) => b.t - a.t).map(x => x.f)
    .find(f => { const t = readFileSync(f, 'utf8'); return t.includes(chave) && t.includes(needle); });
  const ready = newest(files('autorizadas'), '<protNFe');
  if (ready) return ready;
  const sent = newest(files('envios'), '<Signature');
  const ret = newest(files('retornos'), '<protNFe');
  if (!sent || !ret) return null;
  const nfe = readFileSync(sent, 'utf8').match(/<NFe[\s>][\s\S]*?<\/NFe>/)?.[0];
  let prot = readFileSync(ret, 'utf8').match(/<protNFe[\s>][\s\S]*?<\/protNFe>/)?.[0];
  if (!nfe || !prot || !prot.includes(chave)) return null;
  if (!/^<protNFe[^>]*xmlns=/.test(prot)) prot = prot.replace('<protNFe', '<protNFe xmlns="http://www.portalfiscal.inf.br/nfe"');
  const out = join(nfeDir(dataDir, ambiente === 1 ? 'producao' : 'homologacao', 'proc'), `${chave}-procNFe.xml`);
  writeFileSync(out, `<?xml version="1.0" encoding="UTF-8"?><nfeProc xmlns="http://www.portalfiscal.inf.br/nfe" versao="4.00">${nfe}${prot}</nfeProc>`);
  return out;
}

export function xmlFile(db: DB, dataDir: string, docId: number) {
  const d = db.prepare('SELECT * FROM nfe_documents WHERE id = ?').get(docId) as any;
  if (!d || !['autorizada', 'cancelada'].includes(d.status)) throw new AppError('NFE', 'Só nota autorizada tem XML.', 404);
  let f: string | null = d.proc_file;
  if (!f || !existsSync(f)) {
    const e = db.prepare('SELECT cnpj FROM nfe_emitters WHERE id = ?').get(d.emitter_id) as any;
    f = findOrBuildProc(dataDir, d.ambiente, e.cnpj, d.chave);
    if (f) db.prepare('UPDATE nfe_documents SET proc_file = ? WHERE id = ?').run(f, d.id);
  }
  if (!f) throw new AppError('NFE', 'XML autorizado não encontrado na pasta de dados.', 404);
  return { name: `${d.chave}-procNFe.xml`, data: readFileSync(f) };
}

export async function consultarDocumento(db: DB, broker: TokenBroker, dataDir: string, actor: Actor, docId: number) {
  const d = db.prepare('SELECT * FROM nfe_documents WHERE id = ?').get(docId) as any;
  if (!d) throw new AppError('NFE', 'Nota não encontrada.', 404);
  const e = db.prepare('SELECT * FROM nfe_emitters WHERE id = ?').get(d.emitter_id) as any;
  // A biblioteca LANÇA erro quando a SEFAZ responde 217 ("Rejeição: NF-e não consta na base de dados da SEFAZ");
  // não é falha: a nota nunca chegou e pode ser reenviada com o mesmo número.
  const r = await sefaz('Consulta da nota', async () => {
    const c = await client(broker, dataDir, e, d.ambiente);
    try { return await c.ConsultaProtocolo(d.chave); }
    catch (err: any) { const m = String(err?.message ?? err); if (naoConsta(m)) return { cStat: '217', xMotivo: 'NF-e não consta na base de dados da SEFAZ', naoConsta: true }; throw err; }
  });
  const ret = r?.retConsSitNFe ?? r;
  const cStat = String(ret?.cStat ?? '');
  if (cStat === '217' || ret?.naoConsta) { // NF-e não consta na base da SEFAZ: não chegou; pode reenviar com o mesmo número
    db.prepare("UPDATE nfe_documents SET status = 'erro', cstat = ?, motivo = ?, updated_at = ? WHERE id = ?").run(cStat, String(ret?.xMotivo ?? ''), now(), d.id);
    return db.prepare('SELECT * FROM nfe_documents WHERE id = ?').get(d.id);
  }
  if (ret?.protNFe) {
    const prot = Array.isArray(ret.protNFe) ? ret.protNFe[0] : ret.protNFe;
    const prev = d.xml_file && existsSync(d.xml_file) ? JSON.parse(readFileSync(d.xml_file, 'utf8')) : {};
    return registrarRetorno(db, dataDir, actor, d, { ...prev, protNFe: prot });
  }
  if (['101', '135', '151', '155'].includes(cStat)) db.prepare("UPDATE nfe_documents SET status = 'cancelada', cstat = ?, motivo = ?, updated_at = ? WHERE id = ?").run(cStat, String(ret?.xMotivo ?? ''), now(), d.id);
  return db.prepare('SELECT * FROM nfe_documents WHERE id = ?').get(d.id);
}

export async function cancelarDocumento(db: DB, broker: TokenBroker, dataDir: string, actor: Actor, docId: number, justificativa: string) {
  requireRole(actor as any, 'administrador');
  const xJust = String(justificativa ?? '').replace(/\s+/g, ' ').trim();
  if (xJust.length < 15 || xJust.length > 255) throw new AppError('JUSTIFICATIVA', 'Justificativa do cancelamento: de 15 a 255 caracteres.', 400);
  const d = db.prepare('SELECT * FROM nfe_documents WHERE id = ?').get(docId) as any;
  if (!d || d.status !== 'autorizada') throw new AppError('NFE', 'Só nota autorizada pode ser cancelada.', 400);
  const e = db.prepare('SELECT * FROM nfe_emitters WHERE id = ?').get(d.emitter_id) as any;
  const c = await sefaz('Cancelamento', () => client(broker, dataDir, e, d.ambiente));
  const r = await c.Cancelamento({ idLote: d.id, modelo: '55', evento: [{
    tpAmb: d.ambiente, cOrgao: UF_CODE[e.uf], CNPJ: e.cnpj, chNFe: d.chave, dhEvento: dhEmiSP(), tpEvento: '110111', nSeqEvento: 1, verEvento: '1.00',
    detEvento: { descEvento: 'Cancelamento', nProt: d.protocolo, xJust } }] });
  const flat = JSON.stringify(r);
  const cStat = flat.match(/"cStat":"?(\d{3})/g)?.map(s => s.replace(/\D/g, '')).find(s => ['135', '155', '573'].includes(s));
  if (cStat) db.prepare("UPDATE nfe_documents SET status = 'cancelada', cstat = ?, motivo = ?, updated_at = ? WHERE id = ?").run(cStat, `Cancelada: ${xJust}`, now(), d.id);
  audit(db, { userId: actor.userId, action: 'nfe.cancelamento', details: { docId, ok: !!cStat } });
  if (!cStat) throw new AppError('SEFAZ', `Cancelamento não homologado: ${flat.match(/"xMotivo":"([^"]+)/g)?.pop() ?? flat.slice(0, 300)}`, 502);
  return docView(db.prepare('SELECT * FROM nfe_documents WHERE id = ?').get(d.id));
}

export async function danfe(db: DB, broker: TokenBroker, dataDir: string, docId: number): Promise<Buffer> {
  const d = db.prepare('SELECT * FROM nfe_documents WHERE id = ?').get(docId) as any;
  if (!d || !d.xml_file || !existsSync(d.xml_file)) throw new AppError('NFE', 'Nota sem XML autorizado.', 404);
  const e = db.prepare('SELECT * FROM nfe_emitters WHERE id = ?').get(d.emitter_id) as any;
  // v2: chave de acesso no DANFE (a biblioteca lê a chave de infNFe.Id, que o JSON salvo não traz).
  // v3-rt: leiaute Reforma Tributária (NT 2026.010, colunas IBS/CBS/IS), pedido do dono em 18/12/2026.
  const out = join(nfeDir(dataDir, 'danfe'), `${d.chave}-v3-rt.pdf`);
  if (!existsSync(out)) {
    const c = await client(broker, dataDir, e, d.ambiente);
    const x = JSON.parse(readFileSync(d.xml_file, 'utf8'));
    const chave = String(x.protNFe?.infProt?.chNFe ?? d.chave ?? '').replace(/\D/g, '');
    if (x.NFe?.infNFe && !x.NFe.infNFe.Id && chave.length === 44) x.NFe.infNFe.Id = `NFe${chave}`;
    try { await c.GerarDanfe({ data: { NFe: x.NFe, protNFe: x.protNFe }, outputPath: out, modeloLayout: 'REFORMA_TRIBUTARIA' } as any); }
    catch (err: any) { throw new AppError('DANFE', `Não consegui gerar o DANFE desta nota (${String(err?.message ?? err).slice(0, 120)}). Baixe o XML.`, 500); }
  }
  return readFileSync(out);
}

export function documentsForOrders(db: DB, orderIds: number[]) {
  if (!orderIds.length) return {};
  const rows = db.prepare(`SELECT n.*, d.status AS marketplace_status, d.detail AS marketplace_detail, d.remote_ref,
    o.platform, e.ambiente AS ambiente_atual FROM nfe_documents n JOIN orders o ON o.id = n.order_id
    LEFT JOIN shop_fiscal f ON f.shop_id = o.shop_id LEFT JOIN nfe_emitters e ON e.id = f.emitter_id
    LEFT JOIN nfe_marketplace_delivery d ON d.document_id = n.id
    WHERE n.finalidade = 'venda' AND n.order_id IN (${orderIds.map(() => '?').join(',')})
    ORDER BY n.ambiente, CASE n.status WHEN 'autorizada' THEN 0 WHEN 'processando' THEN 1 ELSE 2 END, n.id DESC`).all(...orderIds) as any[];
  const by: Record<number, any> = {};
  for (const r of rows) if (!by[r.order_id]) by[r.order_id] = { ...docView(r), ambienteAtual: r.ambiente_atual,
    marketplace: r.ambiente === 1 && r.status === 'autorizada' && ['mercado', 'shopee', 'tiktok'].includes(r.platform)
      ? { platform: r.platform, status: r.marketplace_status ?? 'pendente', detail: r.marketplace_detail, remote_ref: r.remote_ref }
      : null,
  };
  return by;
}

/** Produtos (inclusive os de dentro dos kits) de pedidos prontos para envio que ainda não têm NCM ou origem (bloqueiam a nota). */
export function pendingFiscalItems(db: DB) {
  return db.prepare(`SELECT 'produto' AS kind, p.id, p.sku, p.name, p.ncm, p.origem, p.cest, COUNT(DISTINCT o.id) AS pedidos
    FROM order_lines ol JOIN orders o ON o.id = ol.order_id
    JOIN sku_mappings m ON m.platform = o.platform AND m.commercial_sku = ol.commercial_sku AND m.verified = 1
    LEFT JOIN kit_versions v ON v.kit_id = m.kit_id AND v.active = 1 LEFT JOIN kit_components kc ON kc.kit_version_id = v.id
    JOIN products p ON p.id = coalesce(kc.product_id, m.product_id)
    WHERE o.status = 'pronto' AND o.fulfill_external = 0 AND (p.ncm IS NULL OR p.origem IS NULL)
    GROUP BY p.id ORDER BY pedidos DESC LIMIT 300`).all();
}

/** Notas emitidas (tela Notas fiscais → Notas emitidas). Filtros opcionais; até 500 notas, mais novas primeiro. */
export function listDocuments(db: DB, q: { ambiente?: string; status?: string; de?: string; ate?: string; busca?: string } = {}) {
  // nota importada (XML de outro sistema) só aparece na aba Devoluções; a devolução dela aparece aqui
  const w: string[] = [`NOT (o.source = '${FONTE_IMPORTADA}' AND n.finalidade = 'venda')`]; const a: any[] = [];
  if (q.ambiente === '1' || q.ambiente === '2') { w.push('n.ambiente = ?'); a.push(Number(q.ambiente)); }
  if (q.status && ['processando', 'autorizada', 'rejeitada', 'cancelada', 'denegada', 'erro'].includes(q.status)) { w.push('n.status = ?'); a.push(q.status); }
  const dia = (s?: string) => /^\d{4}-\d{2}-\d{2}$/.test(s ?? '') ? s : null;
  if (dia(q.de)) { w.push("date(n.created_at, '-3 hours') >= ?"); a.push(q.de); }
  if (dia(q.ate)) { w.push("date(n.created_at, '-3 hours') <= ?"); a.push(q.ate); }
  const busca = String(q.busca ?? '').trim();
  if (busca) { w.push('(CAST(n.numero AS TEXT) = ? OR n.chave LIKE ? OR o.order_number LIKE ?)'); a.push(busca.replace(/\D/g, '') || busca, `%${busca}%`, `%${busca}%`); }
  const rows = db.prepare(`SELECT n.*, o.order_number, o.platform, o.source, s.name AS loja, e.razao, e.cnpj, e.ambiente AS ambiente_atual,
      (SELECT r.numero FROM nfe_documents r WHERE r.ref_document_id = n.id AND r.finalidade = 'devolucao' AND r.status = 'autorizada') AS devolvida_por,
      (SELECT x.numero FROM nfe_documents x WHERE x.id = n.ref_document_id) AS ref_numero,
      d.status AS marketplace_status, d.detail AS marketplace_detail, d.remote_ref
    FROM nfe_documents n JOIN orders o ON o.id = n.order_id JOIN shops s ON s.id = o.shop_id JOIN nfe_emitters e ON e.id = n.emitter_id
    LEFT JOIN nfe_marketplace_delivery d ON d.document_id = n.id
    ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY n.id DESC LIMIT 500`).all(...a) as any[];
  return rows.map(r => ({ ...docView(r), orderId: r.order_id, pedido: r.order_number, platform: r.platform, manual: r.source === 'manual_fiscal',
    loja: r.loja, razao: r.razao, emitidaEm: r.created_at, ambienteAtual: r.ambiente_atual,
    finalidade: r.finalidade, devolvidaPor: r.devolvida_por, refNumero: r.ref_numero,
    marketplace: r.finalidade === 'venda' && r.ambiente === 1 && r.status === 'autorizada' && ['mercado', 'shopee', 'tiktok'].includes(r.platform)
      ? { platform: r.platform, status: r.marketplace_status ?? 'pendente', detail: r.marketplace_detail, remote_ref: r.remote_ref } : null }));
}

// ------------------------------------------------------------------ devolução (NF-e de entrada, finNFe 4)
/** Confere se a nota de venda pode ser devolvida agora. Não altera nada. */
function checarDevolucao(db: DB, refId: number) {
  const d = db.prepare(`SELECT n.*, o.order_number, o.source FROM nfe_documents n JOIN orders o ON o.id = n.order_id WHERE n.id = ?`).get(refId) as any;
  if (!d) return { d: null, e: null, problems: ['Nota não encontrada.'] };
  const problems: string[] = [];
  if (d.finalidade !== 'venda') problems.push('Só nota de venda pode ser devolvida.');
  if (d.status !== 'autorizada') problems.push(`A nota está ${d.status}; só nota autorizada pode ser devolvida.`);
  if (!d.xml_file || !existsSync(d.xml_file)) problems.push('XML autorizado da nota não encontrado na pasta de dados.');
  const raw = db.prepare('SELECT * FROM nfe_emitters WHERE id = ?').get(d.emitter_id) as any;
  const e = raw && effectiveEmitter(db, raw);
  if (!e) problems.push('Empresa emitente não encontrada.');
  else {
    if (!e.active) problems.push('A empresa emitente está inativa.');
    if (e.ambiente !== d.ambiente) problems.push(`A empresa está em ${e.ambiente === 1 ? 'produção' : 'homologação'} e a nota foi emitida em ${d.ambiente === 1 ? 'produção' : 'homologação'}. A devolução sai no mesmo ambiente da nota.`);
    problems.push(...problemasRegraDevolucao(e).map(p => `${p} Configure em Notas fiscais → Empresas (seção Devolução) ou na Classe de Impostos.`));
  }
  const fora = d.chave ? bloqueioExterna(situacaoExterna(db, d.chave)) : null; // devolvida/cancelada no outro sistema, segundo a planilha
  if (fora) problems.push(fora);
  const viva = db.prepare("SELECT status, numero FROM nfe_documents WHERE finalidade = 'devolucao' AND ref_document_id = ? AND status IN ('processando','autorizada')").get(refId) as any;
  if (viva?.status === 'autorizada') problems.push(`Já devolvida pela NF-e ${viva.numero}.`);
  return { d, e, problems, viva };
}

/** Aba Devoluções: vendas autorizadas do período ou, se vierem números colados (pedido, nº da nota ou chave), só elas, de qualquer data. */
export function listarParaDevolucao(db: DB, q: { de?: string; ate?: string; numeros?: string[] }) {
  const numeros = [...new Set((q.numeros ?? []).map(n => String(n).trim()).filter(Boolean))];
  if (numeros.length > 300) throw new AppError('DEVOLUCAO', 'Cole no máximo 300 números por vez.', 400);
  const dia = (s?: string) => /^\d{4}-\d{2}-\d{2}$/.test(s ?? '') ? s! : null;
  const filtro = numeros.length ? 'AND (o.order_number IN (SELECT value FROM json_each(:n)) OR n.chave IN (SELECT value FROM json_each(:n)) OR CAST(n.numero AS TEXT) IN (SELECT value FROM json_each(:n)) OR n.chave IN (SELECT chave FROM nfe_externas WHERE pedido IN (SELECT value FROM json_each(:n))))'
    : "AND date(n.created_at, '-3 hours') BETWEEN :de AND :ate";
  const p: any = numeros.length ? { n: JSON.stringify(numeros) } : { de: dia(q.de) ?? '0000-01-01', ate: dia(q.ate) ?? '9999-12-31' };
  const rows = db.prepare(`SELECT n.id, n.numero, n.serie, n.chave, n.ambiente, n.valor_total, n.created_at, o.order_number, o.platform, o.source, s.name AS loja, e.razao,
      r.id AS dev_id, r.numero AS dev_numero, r.serie AS dev_serie, r.status AS dev_status, r.motivo AS dev_motivo
    FROM nfe_documents n JOIN orders o ON o.id = n.order_id JOIN shops s ON s.id = o.shop_id JOIN nfe_emitters e ON e.id = n.emitter_id
    LEFT JOIN nfe_documents r ON r.id = (SELECT x.id FROM nfe_documents x WHERE x.ref_document_id = n.id AND x.finalidade = 'devolucao'
      ORDER BY x.status IN ('autorizada','processando') DESC, x.id DESC LIMIT 1)
    WHERE n.finalidade = 'venda' AND n.status = 'autorizada' ${filtro} ORDER BY n.id DESC LIMIT 500`).all(p) as any[];
  const fora = new Map(rows.map(r => [r.id, r.chave ? situacaoExterna(db, r.chave) : null]));
  const achados = new Set(rows.flatMap(r => [String(r.order_number), String(r.chave), String(r.numero), String(fora.get(r.id)?.pedido ?? '')]));
  // Venda que está na planilha importada, mas cujo XML ainda não entrou: sem ele não há devolução.
  const naPlanilha = db.prepare("SELECT chave, numero, serie, pedido, pedido_up FROM nfe_externas WHERE tipo = 'venda' AND (pedido = :n OR pedido_up = :n OR chave = :n) LIMIT 5");
  const naoAchados = numeros.filter(n => !achados.has(n));
  const semXml = naoAchados.flatMap(n => (naPlanilha.all({ n }) as any[]).map(x => ({ busca: n, numero: x.numero, serie: x.serie, pedido: x.pedido, pedidoUp: x.pedido_up, problema: bloqueioExterna(situacaoExterna(db, x.chave)) })));
  const comLinha = new Set(semXml.map(x => x.busca));
  return {
    notas: rows.map(r => ({ id: r.id, numero: r.numero, serie: r.serie, ambiente: r.ambiente, valor: r.valor_total, emitidaEm: r.created_at, pedido: fora.get(r.id)?.pedido ?? r.order_number,
      externa: fora.get(r.id) ?? null, bloqueio: bloqueioExterna(fora.get(r.id) ?? null), platform: r.platform, manual: r.source === 'manual_fiscal', importada: r.source === FONTE_IMPORTADA, loja: r.loja, razao: r.razao,
      devolucao: r.dev_id ? { id: r.dev_id, numero: r.dev_numero, serie: r.dev_serie, status: r.dev_status, motivo: r.dev_motivo } : null })),
    naoAchados: naoAchados.filter(n => !comLinha.has(n)), semXml,
  };
}

/** Prévia da devolução em massa: o que sai e o que está bloqueado, sem emitir nada. */
export function previewDevolucoes(db: DB, actor: Actor, ids: number[]) {
  requireRole(actor as any, 'administrador');
  const lista = [...new Set(ids.map(Number).filter(n => Number.isInteger(n) && n > 0))];
  if (!lista.length) throw new AppError('DEVOLUCAO', 'Selecione ao menos uma nota.', 400);
  if (lista.length > 100) throw new AppError('DEVOLUCAO', 'No máximo 100 notas por vez.', 400);
  return lista.map(id => {
    const { d, problems } = checarDevolucao(db, id);
    return { id, numero: d?.numero, serie: d?.serie, pedido: d?.order_number, ambiente: d?.ambiente, valor: d?.valor_total, ok: !problems.length, problems };
  });
}

/** Emite as devoluções uma a uma; uma recusa não interrompe as demais. `confirm` repete o que a prévia mostrou. */
export async function emitirDevolucoes(db: DB, broker: TokenBroker, dataDir: string, actor: Actor, ids: number[], confirm: { quantidade?: number; producao?: string }) {
  const pv = previewDevolucoes(db, actor, ids);
  const prontas = pv.filter(p => p.ok);
  if (confirm?.quantidade !== prontas.length) throw new AppError('PREVIA', 'A lista mudou desde a prévia. Abra a devolução de novo.', 409);
  if (prontas.some(p => p.ambiente === 1) && String(confirm?.producao ?? '').trim().toUpperCase() !== 'DEVOLVER') {
    throw new AppError('CONFIRMACAO', 'Para emitir devoluções em produção, digite DEVOLVER na confirmação.', 400);
  }
  const out: any[] = pv.filter(p => !p.ok).map(p => ({ id: p.id, numero: p.numero, ok: false, erro: p.problems.join(' ') }));
  for (const p of prontas) {
    try { out.push({ id: p.id, numero: p.numero, ok: true, doc: await emitirDevolucao(db, broker, dataDir, actor, p.id) }); }
    catch (err: any) { out.push({ id: p.id, numero: p.numero, ok: false, erro: String(err?.message ?? err).slice(0, 300) }); }
  }
  audit(db, { userId: actor.userId, action: 'nfe.devolucao_lote', details: { notas: out.map(r => ({ id: r.id, ok: r.ok, status: r.doc?.status })) } });
  return out;
}

/** Resposta da consulta da chave → a venda ainda vale? Cancelada vem como 101/151/155 ou com o evento 110111. */
export function vendaVigente(r: any): 'vigente' | 'cancelada' | 'indefinida' {
  const ret = r?.retConsSitNFe ?? r;
  const cStat = String(ret?.cStat ?? '');
  if (['101', '151', '155'].includes(cStat) || /"tpEvento":\s*"?(110111|110112)/.test(JSON.stringify(ret ?? null))) return 'cancelada';
  return ['100', '150'].includes(cStat) ? 'vigente' : 'indefinida';
}

/** Nota importada: o XML não diz se ela foi cancelada depois. Pergunta à SEFAZ antes de gastar um número; sem resposta clara, não devolve. */
async function confirmarVigente(db: DB, broker: TokenBroker, dataDir: string, actor: Actor, d: any, e: any) {
  const r = await sefaz('Consulta da nota de venda', async () => (await client(broker, dataDir, e, d.ambiente)).ConsultaProtocolo(d.chave));
  const s = vendaVigente(r);
  if (s === 'cancelada') {
    db.prepare("UPDATE nfe_documents SET status = 'cancelada', updated_at = ? WHERE id = ?").run(now(), d.id);
    audit(db, { userId: actor.userId, action: 'nfe.cancelada', details: { docId: d.id, importada: true } });
    throw new AppError('DEVOLUCAO', 'A SEFAZ informa que esta nota de venda foi cancelada: não cabe devolução.', 400);
  }
  if (s !== 'vigente') throw new AppError('DEVOLUCAO', 'A SEFAZ não confirmou que a nota de venda está autorizada. Tente de novo.', 409);
}

async function emitirDevolucao(db: DB, broker: TokenBroker, dataDir: string, actor: Actor, refId: number) {
  const { d, e, problems, viva } = checarDevolucao(db, refId);
  if (problems.length) throw new AppError('DEVOLUCAO', problems.join(' '), 400);
  if (viva?.status === 'processando') {
    const p = db.prepare("SELECT id FROM nfe_documents WHERE finalidade = 'devolucao' AND ref_document_id = ? AND status = 'processando'").get(refId) as any;
    return docView(await consultarDocumento(db, broker, dataDir, actor, p.id));
  }
  if (d.source === FONTE_IMPORTADA) await confirmarVigente(db, broker, dataDir, actor, d, e);
  const orig = JSON.parse(readFileSync(d.xml_file, 'utf8'));
  const dhEmi = dhEmiSP();
  const doc = tx(db, () => {
    const atual = db.prepare('SELECT * FROM nfe_emitters WHERE id = ?').get(e.id) as any;
    if (!atual?.active || atual.ambiente !== d.ambiente) throw new AppError('PREVIA', 'O emitente ou ambiente mudou. Abra a devolução de novo.', 409);
    if (db.prepare("SELECT 1 FROM nfe_documents WHERE finalidade = 'devolucao' AND ref_document_id = ? AND status IN ('processando','autorizada')").get(refId)) {
      throw new AppError('DEVOLUCAO', 'Já existe uma devolução em andamento para esta nota.', 409);
    }
    const prev = db.prepare(`SELECT * FROM nfe_documents WHERE finalidade = 'devolucao' AND ref_document_id = ? AND emitter_id = ? AND ambiente = ?
      AND status IN ('rejeitada','erro') ORDER BY id DESC LIMIT 1`).get(refId, e.id, d.ambiente) as any;
    if (prev) {
      const chave = chaveAcesso({ uf: e.uf, dhEmi, cnpj: e.cnpj, serie: prev.serie, numero: prev.numero, cNF: prev.c_nf });
      db.prepare("UPDATE nfe_documents SET status = 'processando', chave = ?, cstat = NULL, motivo = NULL, tentativas = tentativas + 1, updated_at = ? WHERE id = ?").run(chave, now(), prev.id);
      return db.prepare('SELECT * FROM nfe_documents WHERE id = ?').get(prev.id) as any;
    }
    const col = d.ambiente === 1 ? 'next_number_prod' : 'next_number_homolog';
    const numero = atual[col] as number;
    db.prepare(`UPDATE nfe_emitters SET ${col} = ${col} + 1 WHERE id = ?`).run(e.id);
    const cNF = novoCNF(numero);
    const chave = chaveAcesso({ uf: e.uf, dhEmi, cnpj: e.cnpj, serie: atual.serie, numero, cNF });
    const id = Number(db.prepare(`INSERT INTO nfe_documents(order_id, emitter_id, ambiente, serie, numero, chave, c_nf, status, valor_total, finalidade, ref_document_id, ref_chave, created_by, created_at, updated_at)
      VALUES (?,?,?,?,?,?,?, 'processando', ?, 'devolucao', ?, ?, ?, ?, ?)`).run(d.order_id, e.id, d.ambiente, atual.serie, numero, chave, cNF, d.valor_total, refId, d.chave, actor.userId, now(), now()).lastInsertRowid);
    return db.prepare('SELECT * FROM nfe_documents WHERE id = ?').get(id) as any;
  });

  const built = montarDevolucao(orig.NFe, e, { numero: doc.numero, cNF: doc.c_nf, dhEmi, serie: doc.serie, ambiente: d.ambiente, idLote: doc.id, refChave: d.chave, refNumero: d.numero, refSerie: d.serie });
  if (!built.ok) {
    db.prepare("UPDATE nfe_documents SET status = 'erro', motivo = ?, updated_at = ? WHERE id = ?").run(built.problems.join(' ').slice(0, 500), now(), doc.id);
    throw new AppError('DEVOLUCAO', built.problems.join(' '), 400);
  }
  (built.nfe.NFe.infNFe as any).Id = doc.chave;
  const sent = join(nfeDir(dataDir, d.ambiente === 1 ? 'producao' : 'homologacao', 'docs'), `${doc.chave}.json`);
  writeFileSync(sent, JSON.stringify({ NFe: built.nfe.NFe }));
  db.prepare('UPDATE nfe_documents SET xml_file = ?, valor_total = ? WHERE id = ?').run(sent, built.vNF, doc.id);
  doc.xml_file = sent;
  let c: any;
  try { c = await client(broker, dataDir, e, d.ambiente); }
  catch (err: any) {
    db.prepare("UPDATE nfe_documents SET status = 'erro', motivo = ?, updated_at = ? WHERE id = ?").run(String(err?.message ?? err).slice(0, 500), now(), doc.id);
    throw err instanceof AppError ? err : new AppError('SEFAZ', 'Não foi possível preparar o envio: ' + String(err?.message ?? err).slice(0, 300), 502);
  }
  let resp: any;
  try { resp = await c.Autorizacao(built.nfe); }
  catch (err: any) {
    const msg = String(err?.message ?? err);
    const local = /Valida[çc][ãa]o do XML|Validacao do XML/i.test(msg);
    db.prepare('UPDATE nfe_documents SET status = ?, motivo = ?, updated_at = ? WHERE id = ?').run(local ? 'erro' : 'processando', msg.slice(0, 500), now(), doc.id);
    throw new AppError('SEFAZ', local ? `XML recusado na validação antes do envio: ${msg}` : `Falha no envio (${msg.slice(0, 160)}). A devolução ${doc.numero} ficou "processando": consulte antes de reenviar.`, 502);
  }
  return docView(registrarRetorno(db, dataDir, actor, doc, resp?.[0]));
}
