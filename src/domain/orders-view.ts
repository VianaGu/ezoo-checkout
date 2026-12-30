// Visão de pedidos por situação (abas), filtros por canal/loja, SKUs sem vínculo e importação de catálogo.
import type { DB } from '../db.ts';
import { tx, now, audit } from '../db.ts';
import { AppError, requireRole } from './errors.ts';
import type { Actor } from './errors.ts';
import { shopScope } from './shop-access.ts';

const LOCAL = "o.status = 'pronto' AND o.fulfill_external = 0";
export const TABS: Record<string, { label: string; where: string }> = {
  nfe_pendentes: { label: 'NF-e pendentes', where: `o.status <> 'cancelado' AND o.fulfill_external = 0 AND
    (o.source_status IN ('INVOICE_PENDING','PENDING_INVOICE') OR o.source_status LIKE '%/invoice_pending/%' OR EXISTS (
      SELECT 1 FROM nfe_documents n LEFT JOIN nfe_marketplace_delivery d ON d.document_id = n.id
      WHERE n.order_id = o.id AND n.finalidade = 'venda' AND n.ambiente = 1 AND n.status IN ('processando','autorizada') AND coalesce(d.status, '') <> 'enviado'
    )) AND o.platform IN ('mercado','shopee')` },
  enviar_hoje: { label: 'Enviar hoje', where: `o.status = 'pronto' AND o.fulfill_external = 0
    AND lower(COALESCE(o.source_status, '')) NOT LIKE '%fulfillment%' AND p.check_status <> 'excecao'
    AND NOT (o.platform = 'mercado' AND (
      lower(COALESCE(o.source_status, '')) LIKE 'ready_to_ship/dropped_off%'
      OR lower(COALESCE(o.source_status, '')) LIKE 'ready_to_ship/picked_up%'
      OR lower(COALESCE(o.source_status, '')) LIKE 'ready_to_ship/authorized_by_carrier%'
      OR lower(COALESCE(o.source_status, '')) LIKE 'ready_to_ship/in_hub%'
    ))
    AND o.deadline_at IS NOT NULL AND date(o.deadline_at, '-3 hours') <= date('now', '-3 hours')` },
  // prontos com prazo da plataforma depois de hoje: ainda não entram em "Enviar hoje", mas já podem ser conferidos/impressos
  proximos: { label: 'Próximos dias', where: `${LOCAL} AND p.check_status <> 'excecao' AND o.deadline_at IS NOT NULL AND date(o.deadline_at, '-3 hours') > date('now', '-3 hours')` },
  a_conferir: { label: 'A conferir', where: `${LOCAL} AND p.check_status = 'pendente'` },
  em_conferencia: { label: 'Em conferência', where: `p.check_status = 'em_conferencia'` },
  a_imprimir: { label: 'Conferidos — imprimir', where: `p.check_status = 'conferido' AND p.print_status IN ('nenhum','na_fila','falhou') AND o.status <> 'cancelado'` },
  prontos_envio: { label: 'Prontos para envio', where: `p.check_status = 'conferido' AND p.print_status = 'enviado' AND o.status <> 'cancelado'` },
  excecao: { label: 'Exceções', where: `p.check_status = 'excecao'` },
  cancelados: { label: 'Cancelados', where: `o.status = 'cancelado' AND o.fulfill_external = 0` },
  fulfillment: { label: 'Fulfillment (Full/FBA)', where: `o.fulfill_external = 1` },
  fora: { label: 'Fora da fila', where: `o.status IN ('expedido','fora_escopo') AND o.fulfill_external = 0` },
  todos: { label: 'Todos', where: '1=1' },
};

/** Etiqueta já impressa fora do Checkout (ex.: UpSeller): o Mercado Livre devolve ready_to_ship/printed — no UpSeller fica em "Para Retirada".
 *  Shein: AGUARDANDO_COLETA = etiqueta impressa. Shopee/TikTok não informam a impressão na API: vêm da importação da lista "Para Retirada" do UpSeller (orders.printed_outside_at). */
export const IMPRESSO_FORA = "(o.printed_outside_at IS NOT NULL OR (o.platform = 'mercado' AND lower(COALESCE(o.source_status, '')) LIKE 'ready_to_ship/printed%') OR (o.platform = 'shein' AND o.source_status = 'AGUARDANDO_COLETA'))";
const IMPRESSO = `(p.print_status = 'enviado' OR ${IMPRESSO_FORA})`;

/** Pedido que ainda espera a NF-e: sem nota autorizada em produção e a loja (marketplace) ainda aguardando por ela.
 *  Conta quando o próprio marketplace diz que falta a nota, ou quando a loja emite pelo Checkout. Loja que emite por fora
 *  não entra: o Checkout não enxerga a nota dela e o pedido ficaria preso aqui. */
const SEM_NOTA = `(NOT EXISTS (SELECT 1 FROM nfe_documents n WHERE n.order_id = o.id AND n.ambiente = 1 AND n.finalidade = 'venda' AND n.status = 'autorizada')
  AND ((o.platform = 'shopee' AND upper(COALESCE(o.source_status, '')) IN ('INVOICE_PENDING','PENDING_INVOICE'))
    OR (o.platform = 'mercado' AND lower(COALESCE(o.source_status, '')) LIKE '%/invoice_pending/%')
    OR (((o.platform = 'shopee' AND upper(COALESCE(o.source_status, '')) = 'READY_TO_SHIP') OR (o.platform = 'tiktok' AND o.source_status = 'AWAITING_SHIPMENT'))
      AND EXISTS (SELECT 1 FROM shop_fiscal sf WHERE sf.shop_id = o.shop_id AND sf.emitter_id IS NOT NULL AND sf.emissao_ativa = 1))))`;

/** Nota pronta, falta marcar a coleta: só nas lojas com "Organizar o envio automaticamente" ligado (as outras organizam ao imprimir). */
export const ORGANIZANDO = `(((o.platform = 'shopee' AND upper(COALESCE(o.source_status, '')) IN ('READY_TO_SHIP','INVOICE_PENDING','PENDING_INVOICE')) OR (o.platform = 'tiktok' AND o.source_status = 'AWAITING_SHIPMENT'))
  AND NOT EXISTS (SELECT 1 FROM envio_organizacao eo2 WHERE eo2.package_id = p.id AND eo2.status = 'organizado')
  AND EXISTS (SELECT 1 FROM shop_fiscal sf JOIN nfe_documents n ON n.order_id = o.id WHERE sf.shop_id = o.shop_id AND sf.organizar_automatico = 1 AND sf.emissao_ativa = 1
    AND n.ambiente = 1 AND n.finalidade = 'venda' AND n.status = 'autorizada' AND n.created_at >= sf.organizar_automatico_desde))`;

/** Etapas dentro de "Enviar hoje". */
export const ETAPAS: Record<string, string> = {
  todos: '1=1',
  // prazo de envio vence hoje (não inclui os atrasados)
  // etiqueta já impressa (no Checkout ou fora) sai de "Envios de hoje" e fica em "Etiqueta impressa" (Atrasados continua mostrando)
  hoje: `date(o.deadline_at, '-3 hours') = date('now', '-3 hours') AND NOT ${IMPRESSO} AND NOT ${SEM_NOTA} AND NOT ${ORGANIZANDO}`,
  // sem nota ainda (de hoje ou atrasado): vai para "Envios de hoje" sozinho quando a nota é autorizada
  emitindo: `${SEM_NOTA} AND NOT ${IMPRESSO}`,
  organizando: `${ORGANIZANDO} AND NOT ${IMPRESSO}`,
  atrasados: "date(o.deadline_at, '-3 hours') < date('now', '-3 hours')",
  a_conferir: `p.check_status IN ('pendente','em_conferencia') AND NOT ${IMPRESSO_FORA}`,
  a_imprimir: `p.check_status = 'conferido' AND p.print_status IN ('nenhum','na_fila','falhou') AND NOT ${IMPRESSO_FORA}`,
  impressos: `(p.check_status = 'conferido' AND p.print_status = 'enviado') OR ${IMPRESSO_FORA}`,
};

/** Tipo do pedido (por volume), como no UpSeller: item único qtd = 1, item único qtd > 1, múltiplos itens.
 *  Conta os itens FÍSICOS com o kit explodido (mesma regra da etiqueta): kit de 2 produtos diferentes = múltiplos itens;
 *  kit de 3× o mesmo produto = item único qtd > 1. Sem vínculo verificado, conta o SKU do anúncio. */
const FISICOS = `FROM package_lines pl JOIN order_lines ol ON ol.id = pl.order_line_id
  LEFT JOIN sku_mappings m ON m.platform = o.platform AND m.commercial_sku = ol.commercial_sku AND m.verified = 1
  LEFT JOIN kit_versions kv ON kv.kit_id = m.kit_id AND kv.active = 1 LEFT JOIN kit_components kc ON kc.kit_version_id = kv.id
  WHERE pl.package_id = p.id AND pl.qty > 0`;
const LINHAS = `(SELECT COUNT(DISTINCT CASE WHEN kc.product_id IS NOT NULL THEN 'p' || kc.product_id WHEN m.product_id IS NOT NULL THEN 'p' || m.product_id ELSE 'c' || ol.commercial_sku END) ${FISICOS})`;
const UNIDADES = `(SELECT COALESCE(SUM(pl.qty * COALESCE(kc.qty, 1)), 0) ${FISICOS})`;
// Kit vinculado mas SEM composição ativa no Checkout: não dá para saber quantos itens tem — nunca entra como item único.
const KIT_SEM_COMPOSICAO = `EXISTS (SELECT 1 FROM package_lines pl JOIN order_lines ol ON ol.id = pl.order_line_id
  JOIN sku_mappings m ON m.platform = o.platform AND m.commercial_sku = ol.commercial_sku AND m.verified = 1 AND m.kit_id IS NOT NULL
  WHERE pl.package_id = p.id AND pl.qty > 0 AND NOT EXISTS (SELECT 1 FROM kit_versions kv JOIN kit_components kc ON kc.kit_version_id = kv.id WHERE kv.kit_id = m.kit_id AND kv.active = 1))`;
export const TIPOS: Record<string, string> = {
  unico1: `${LINHAS} = 1 AND ${UNIDADES} = 1 AND NOT ${KIT_SEM_COMPOSICAO}`,
  unicoN: `${LINHAS} = 1 AND ${UNIDADES} > 1 AND NOT ${KIT_SEM_COMPOSICAO}`,
  multi: `(${LINHAS} > 1 OR ${KIT_SEM_COMPOSICAO})`,
};

type Q = { channel?: string; shop?: string; search?: string; tipo?: string; db?: DB; actor?: Actor };
function filters(q: Q) {
  const w: string[] = []; const a: any[] = [];
  if (q.db) { const sc = shopScope(q.db, q.actor); if (sc.sql) { w.push(sc.sql); a.push(...sc.args); } }
  if (q.channel) { w.push('o.platform = ?'); a.push(q.channel); }
  // loja: uma ou várias, separadas por vírgula; cada uma "canal:nome" (ou só "nome", qualquer canal)
  const shops = (q.shop ?? '').split(',').map(x => x.trim()).filter(Boolean);
  if (shops.length) {
    const ors: string[] = [];
    for (const sh of shops) {
      const i = sh.indexOf(':');
      if (i > 0) { ors.push('(o.platform = ? AND s.name = ?)'); a.push(sh.slice(0, i), sh.slice(i + 1)); }
      else { ors.push('s.name = ?'); a.push(sh); }
    }
    w.push(`(${ors.join(' OR ')})`);
  }
  const tipos = (q.tipo ?? '').split(',').filter(t => TIPOS[t]);
  if (tipos.length && tipos.length < Object.keys(TIPOS).length) w.push(`(${tipos.map(t => `(${TIPOS[t]})`).join(' OR ')})`);
  if (q.search) { w.push('(o.order_number LIKE ? OR p.tracking_code LIKE ? OR EXISTS (SELECT 1 FROM package_lines pl JOIN order_lines ol ON ol.id = pl.order_line_id WHERE pl.package_id = p.id AND (ol.commercial_sku LIKE ? OR ol.name LIKE ?)))'); const s = `%${q.search}%`; a.push(s, s, s, s); }
  return { w, a };
}

export function orderCounts(db: DB, q: Q) {
  const { w, a } = filters({ ...q, db });
  const base = `FROM packages p JOIN orders o ON o.id = p.order_id JOIN shops s ON s.id = o.shop_id ${w.length ? 'WHERE ' + w.join(' AND ') : ''}`;
  const out: Record<string, number> = {};
  for (const [k, t] of Object.entries(TABS)) out[k] = (db.prepare(`SELECT COUNT(*) n ${base} ${w.length ? 'AND' : 'WHERE'} (${t.where})`).get(...a) as any).n;
  const sc = shopScope(db, q.actor);
  const shops = db.prepare(`SELECT DISTINCT s.name, o.platform FROM shops s JOIN orders o ON o.shop_id = s.id WHERE o.source NOT IN ('manual_fiscal', 'nfe_importada') ${sc.sql ? 'AND ' + sc.sql : ''} ORDER BY o.platform, s.name`).all(...sc.args);
  const unmapped = (db.prepare(`SELECT COUNT(DISTINCT o.platform || ol.commercial_sku) n FROM order_lines ol JOIN orders o ON o.id = ol.order_id
                                  WHERE ${LOCAL} AND ol.qty > 0 AND NOT EXISTS (SELECT 1 FROM sku_mappings m WHERE m.platform = o.platform AND m.commercial_sku = ol.commercial_sku AND m.verified = 1)`).get() as any).n;
  // Resumo do dia: o que falta para expedir hoje, por etapa
  const hojeW = `${base} ${w.length ? 'AND' : 'WHERE'} (${TABS.enviar_hoje.where})`;
  const hoje: Record<string, number> = {};
  for (const [k, cond] of Object.entries(ETAPAS)) hoje[k] = (db.prepare(`SELECT COUNT(*) n ${hojeW} AND (${cond})`).get(...a) as any).n;
  return { counts: out, tabs: Object.fromEntries(Object.entries(TABS).map(([k, v]) => [k, v.label])), shops, unmappedSkus: unmapped, hoje, responsibles: responsibleNames(db) };
}

/** Menu "Ordem" da tela Pedidos (como no UpSeller). Só campos que o Checkout tem: horário de pagamento, horário
 *  programado/retirada e nº da estante não vêm das lojas, então não existem aqui. Padrão = prazo, do mais urgente. */
const SKU_ARMAZEM = `(SELECT MIN(COALESCE(pr.sku, k.sku, ol.commercial_sku)) FROM package_lines pl JOIN order_lines ol ON ol.id = pl.order_line_id
   LEFT JOIN sku_mappings m ON m.platform = o.platform AND m.commercial_sku = ol.commercial_sku AND m.verified = 1
   LEFT JOIN products pr ON pr.id = m.product_id LEFT JOIN kits k ON k.id = m.kit_id WHERE pl.package_id = p.id AND pl.qty > 0)`;
export const ORDENS: Record<string, { label: string; expr: string }> = {
  prazo: { label: 'Prazo de envio (expira em)', expr: 'o.deadline_at' },
  entrada: { label: 'Chegada do pedido', expr: 'o.first_seen_at' },
  sku_anuncio: { label: 'Anúncio / SKU do anúncio', expr: '(SELECT MIN(ol.commercial_sku) FROM package_lines pl JOIN order_lines ol ON ol.id = pl.order_line_id WHERE pl.package_id = p.id AND pl.qty > 0)' },
  sku_armazem: { label: 'SKU (Armazém)', expr: SKU_ARMAZEM },
  itens: { label: 'Total (itens)', expr: '(SELECT COALESCE(SUM(pl.qty), 0) FROM package_lines pl WHERE pl.package_id = p.id)' },
  pedido: { label: 'Nº do pedido', expr: 'o.order_number' },
  loja: { label: 'Loja', expr: 's.name' },
};
export function orderBy(ordem?: string) {
  const [k, dir] = String(ordem ?? '').split(':');
  const o = ORDENS[k] ?? ORDENS.prazo;
  const d = dir === 'desc' ? 'DESC' : 'ASC';
  // vazios sempre no fim; desempate estável pelo prazo, número e volume
  return `(${o.expr}) IS NULL, (${o.expr}) ${d}, (o.deadline_at IS NULL), o.deadline_at, o.order_number, p.volume_no`;
}

export function listOrdersTab(db: DB, q: Q & { tab?: string; limit?: number; etapa?: string; impressosNoFim?: boolean; ordem?: string }) {
  const tab = TABS[q.tab ?? 'enviar_hoje'] ?? TABS.enviar_hoje;
  const { w, a } = filters({ ...q, db });
  w.push(`(${tab.where})`);
  if (q.etapa && ETAPAS[q.etapa]) w.push(`(${ETAPAS[q.etapa]})`);
  if (!q.limit && (q.tab ?? 'enviar_hoje') === 'enviar_hoje') q.limit = 2000; // a lista do dia vem inteira
  const rows = db.prepare(`SELECT p.id AS package_id, p.volume_no, p.volume_total, p.tracking_code, p.check_status, p.print_status, p.ship_status,
                                  o.id AS order_id, o.order_number, o.platform, o.status AS order_status, o.source_status, o.fulfill_external, o.deadline_at, o.synced_at, s.name AS shop_name, o.responsible, ${IMPRESSO_FORA} AS impressa_fora,
                                  (SELECT q.last_error FROM nfe_auto_queue q WHERE q.order_id = o.id AND q.status = 'bloqueada') AS nota_parada, ${SEM_NOTA} AS sem_nota, (${ORGANIZANDO} AND NOT ${IMPRESSO}) AS organizando,
                                  (SELECT eo.last_error FROM envio_organizacao eo WHERE eo.package_id = p.id AND eo.status = 'erro') AS organizar_erro,
                                  (SELECT d.status || '|' || COALESCE(d.detail, '') FROM nfe_documents n JOIN nfe_marketplace_delivery d ON d.document_id = n.id WHERE n.order_id = o.id AND n.ambiente = 1 AND n.finalidade = 'venda' AND n.status = 'autorizada') AS nota_entrega,
                                  CASE WHEN p.print_status = 'falhou' THEN (SELECT a.error FROM print_attempts a JOIN print_jobs j ON j.id = a.job_id WHERE j.package_id = p.id AND a.error IS NOT NULL ORDER BY a.id DESC LIMIT 1) END AS print_error,
                                  (SELECT json_group_array(json_object('sku', ol.commercial_sku, 'name', ol.name, 'variant', ol.variant, 'qty', pl.qty, 'img', ol.image_url,
                                          'mapped', EXISTS (SELECT 1 FROM sku_mappings m WHERE m.platform = o.platform AND m.commercial_sku = ol.commercial_sku AND m.verified = 1)))
                                     FROM package_lines pl JOIN order_lines ol ON ol.id = pl.order_line_id WHERE pl.package_id = p.id AND pl.qty > 0) AS items
                             FROM packages p JOIN orders o ON o.id = p.order_id JOIN shops s ON s.id = o.shop_id
                            WHERE ${w.join(' AND ')} ORDER BY ${q.impressosNoFim ? `${IMPRESSO},` : ''} ${orderBy(q.ordem)} LIMIT ?`).all(...a, Math.min(q.limit ?? 300, 2000)) as any[];
  for (const r of rows) r.items = JSON.parse(r.items);
  return rows;
}

/** SKUs de anúncio presentes em pedidos locais pendentes que ainda não têm vínculo verificado. */
export function unmappedSkus(db: DB) {
  return db.prepare(`SELECT o.platform, ol.commercial_sku, MAX(ol.name) AS name, MAX(ol.variant) AS variant, MAX(ol.image_url) AS img, COUNT(DISTINCT o.id) AS orders,
                            (SELECT json_object('product', p.sku, 'kit', k.sku, 'suggested', m.suggested) FROM sku_mappings m LEFT JOIN products p ON p.id = m.product_id LEFT JOIN kits k ON k.id = m.kit_id
                              WHERE m.platform = o.platform AND m.commercial_sku = ol.commercial_sku) AS current
                       FROM order_lines ol JOIN orders o ON o.id = ol.order_id
                      WHERE ${LOCAL} AND ol.qty > 0 AND NOT EXISTS (SELECT 1 FROM sku_mappings m WHERE m.platform = o.platform AND m.commercial_sku = ol.commercial_sku AND m.verified = 1)
                      GROUP BY o.platform, ol.commercial_sku ORDER BY orders DESC, ol.commercial_sku LIMIT 500`).all().map((r: any) => ({ ...r, current: r.current ? JSON.parse(r.current) : null }));
}

// ------------------------------------------------------------ CSV
export function parseCsv(text: string): Record<string, string>[] {
  const clean = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').trim();
  if (!clean) return [];
  const firstLine = clean.split('\n')[0];
  const sep = (firstLine.match(/;/g)?.length ?? 0) >= (firstLine.match(/,/g)?.length ?? 0) ? ';' : ',';
  const rows: string[][] = []; let row: string[] = []; let cell = ''; let q = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (q) { if (ch === '"' && clean[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') q = false; else cell += ch; }
    else if (ch === '"') q = true;
    else if (ch === sep) { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else cell += ch;
  }
  row.push(cell); rows.push(row);
  const norm = (h: string) => h.trim().toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  const head = rows[0].map(norm);
  return rows.slice(1).filter(r => r.some(c => c.trim())).map(r => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? '').trim()])));
}

const pick = (r: Record<string, string>, ...keys: string[]) => { for (const k of keys) if (r[k]) return r[k]; return ''; };

/**
 * Importa planilha (CSV) — por exemplo, a exportação de produtos do UpSeller/ERP.
 *  produtos: colunas sku, nome, variante, ean (vários separados por | ou espaço), unidades_por_leitura, imagem
 *  vinculos: plataforma, sku_anuncio, sku_fisico OU sku_kit, verificado (sim/não)
 */
export function importCsv(db: DB, actor: Actor, kind: string, text: string) {
  requireRole(actor, 'supervisor');
  const rows = parseCsv(String(text ?? ''));
  if (!rows.length) throw new AppError('CSV', 'Planilha vazia ou sem cabeçalho.', 400);
  const errors: string[] = []; let ok = 0;
  tx(db, () => {
    rows.forEach((r, i) => {
      const line = i + 2;
      if (kind === 'produtos') {
        const sku = pick(r, 'sku', 'sku_fisico', 'sku_do_armazem', 'codigo', 'sku_armazem').toUpperCase();
        const name = pick(r, 'nome', 'produto', 'titulo', 'nome_do_produto', 'descricao');
        if (!sku || !name) { errors.push(`linha ${line}: SKU e nome obrigatórios`); return; }
        const variant = pick(r, 'variante', 'variacao', 'atributos') || null;
        const img = pick(r, 'imagem', 'foto', 'url_da_imagem', 'image') || null;
        const ex = db.prepare('SELECT id FROM products WHERE sku = ?').get(sku) as any;
        const id = ex ? ex.id : Number(db.prepare('INSERT INTO products(sku, name, variant, image_url, created_at) VALUES (?,?,?,?,?)').run(sku, name, variant, img, now()).lastInsertRowid);
        if (ex) db.prepare('UPDATE products SET name = ?, variant = COALESCE(?, variant), image_url = COALESCE(?, image_url) WHERE id = ?').run(name, variant, img, id);
        const units = Math.max(1, Number(pick(r, 'unidades_por_leitura', 'unidades', 'qtd_por_codigo')) || 1);
        for (const code of pick(r, 'ean', 'gtin', 'codigo_de_barras', 'eans', 'codigos').split(/[|\s,]+/).filter(c => /^[0-9A-Za-z-]{4,40}$/.test(c)))
          db.prepare('INSERT OR REPLACE INTO product_barcodes(code, product_id, kind, units) VALUES (?,?,?,?)').run(code, id, code.length === 14 ? 'DUN14' : 'EAN', units);
        ok++;
      } else if (kind === 'vinculos') {
        const platform = pick(r, 'plataforma', 'canal', 'marketplace').toLowerCase().replace('mercado livre', 'mercado').replace('mercadolivre', 'mercado');
        const csku = pick(r, 'sku_anuncio', 'sku_do_anuncio', 'sku_variacao', 'sku_marketplace');
        const psku = pick(r, 'sku_fisico', 'sku_armazem', 'sku_do_armazem').toUpperCase();
        const ksku = pick(r, 'sku_kit', 'kit').toUpperCase();
        const verified = /^(s|sim|1|true|x)$/i.test(pick(r, 'verificado', 'conferido'));
        if (!platform || !csku || (!psku && !ksku)) { errors.push(`linha ${line}: plataforma, sku_anuncio e sku_fisico/sku_kit obrigatórios`); return; }
        const p = psku ? db.prepare('SELECT id FROM products WHERE sku = ?').get(psku) as any : null;
        const k = ksku ? db.prepare('SELECT id FROM kits WHERE sku = ?').get(ksku) as any : null;
        if (!p && !k) { errors.push(`linha ${line}: ${psku || ksku} não existe no catálogo`); return; }
        db.prepare(`INSERT INTO sku_mappings(platform, commercial_sku, product_id, kit_id, verified, suggested, created_at) VALUES (?,?,?,?,?,0,?)
                    ON CONFLICT(platform, commercial_sku) DO UPDATE SET product_id = excluded.product_id, kit_id = excluded.kit_id, verified = excluded.verified, suggested = 0`)
          .run(platform, csku, k ? null : p.id, k ? k.id : null, verified ? 1 : 0, now());
        ok++;
      } else throw new AppError('CSV', 'Tipo de importação inválido.', 400);
    });
    audit(db, { userId: actor.userId, action: 'catalogo.importado', details: { kind, ok, errors: errors.length } });
  });
  return { ok, errors: errors.slice(0, 50), totalErrors: errors.length };
}


/** Nomes sugeridos para "Responsável": os já usados em pedidos e os nomes dos logins ativos. */
export function responsibleNames(db: DB): string[] {
  const used = (db.prepare("SELECT responsible AS n, MAX(id) AS last FROM orders WHERE responsible IS NOT NULL AND responsible <> '' GROUP BY responsible ORDER BY last DESC LIMIT 50").all() as any[]).map(r => r.n);
  const users = (db.prepare('SELECT name AS n FROM users WHERE active = 1 AND deleted_at IS NULL ORDER BY name').all() as any[]).map(r => r.n);
  return [...new Set([...used, ...users])];
}

/** Define (ou limpa, com nome vazio) o responsável de um ou vários pedidos. Respeita as lojas liberadas do login. */
/** Marca como "impressa fora" os pedidos cujos números aparecem na lista importada (ex.: exportação "Para Retirada" do UpSeller).
 *  `numbers` = palavras extraídas do arquivo/texto; só casam números de pedido existentes, não cancelados e fora do Full.
 *  dryRun: só conta (para o usuário confirmar antes). Respeita as lojas liberadas para o usuário. */
export function markPrintedOutside(db: DB, actor: Actor, numbers: unknown, dryRun = false) {
  requireRole(actor, 'supervisor');
  const toks = [...new Set((Array.isArray(numbers) ? numbers : []).map(x => String(x ?? '').trim()).filter(x => /^[A-Za-z0-9-]{8,40}$/.test(x)))].slice(0, 50000);
  if (!toks.length) throw new AppError('DADOS', 'Nenhum número de pedido encontrado no arquivo/texto.', 400);
  const sc = shopScope(db, actor);
  const found: any[] = [];
  for (let i = 0; i < toks.length; i += 500) {
    const part = toks.slice(i, i + 500);
    found.push(...db.prepare(`SELECT o.id, o.platform, o.printed_outside_at FROM orders o JOIN shops s ON s.id = o.shop_id
      WHERE o.order_number IN (${part.map(() => '?').join(',')}) AND o.status <> 'cancelado' AND o.fulfill_external = 0 ${sc.sql ? 'AND ' + sc.sql : ''}`).all(...part, ...sc.args) as any[]);
  }
  const novos = found.filter(r => !r.printed_outside_at);
  const porCanal: Record<string, number> = {};
  for (const r of novos) porCanal[r.platform] = (porCanal[r.platform] ?? 0) + 1;
  const res = { ok: true, encontrados: found.length, novos: novos.length, jaMarcados: found.length - novos.length, porCanal, at: null as string | null };
  if (dryRun || !novos.length) return res;
  const at = now();
  tx(db, () => {
    const up = db.prepare('UPDATE orders SET printed_outside_at = ? WHERE id = ? AND printed_outside_at IS NULL');
    for (const r of novos) up.run(at, r.id);
    audit(db, { userId: actor.userId, stationId: actor.stationId, action: 'pedido.impressa_fora', entity: 'order', entityId: `${novos.length} pedidos`, details: { at, porCanal } });
  });
  return { ...res, at };
}

/** Desfaz uma importação de "impressa fora" (pelo horário devolvido em markPrintedOutside). */
export function undoPrintedOutside(db: DB, actor: Actor, at: unknown) {
  requireRole(actor, 'supervisor');
  const ts = String(at ?? '');
  if (!/^\d{4}-\d{2}-\d{2}T/.test(ts)) throw new AppError('DADOS', 'Importação não informada.', 400);
  const sc = shopScope(db, actor);
  return tx(db, () => {
    const r = db.prepare(`UPDATE orders SET printed_outside_at = NULL WHERE printed_outside_at = ? AND id IN (SELECT o.id FROM orders o JOIN shops s ON s.id = o.shop_id ${sc.sql ? 'WHERE ' + sc.sql : ''})`).run(ts, ...sc.args);
    audit(db, { userId: actor.userId, stationId: actor.stationId, action: 'pedido.impressa_fora.desfazer', entity: 'order', entityId: `${r.changes} pedidos`, details: { at: ts } });
    return { ok: true, desfeitos: Number(r.changes) };
  });
}

export function setResponsible(db: DB, actor: Actor, orderIds: unknown, name: unknown) {
  const ids = (Array.isArray(orderIds) ? orderIds : []).map(Number).filter(n => Number.isInteger(n) && n > 0).slice(0, 2000);
  if (!ids.length) throw new AppError('DADOS', 'Selecione ao menos um pedido.', 400);
  const nome = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 60) || null;
  const sc = shopScope(db, actor);
  return tx(db, () => {
    const ok: number[] = [];
    for (const id of ids) {
      const row = db.prepare(`SELECT o.id FROM orders o JOIN shops s ON s.id = o.shop_id WHERE o.id = ? ${sc.sql ? 'AND ' + sc.sql : ''}`).get(id, ...sc.args) as any;
      if (!row) continue;
      db.prepare('UPDATE orders SET responsible = ? WHERE id = ?').run(nome, id);
      ok.push(id);
    }
    audit(db, { userId: actor.userId, stationId: actor.stationId, action: 'pedido.responsavel', entity: 'order', entityId: ok.length === 1 ? ok[0] : `${ok.length} pedidos`, details: { responsavel: nome, pedidos: ok.slice(0, 50) } });
    return { ok: true, updated: ok.length, skipped: ids.length - ok.length, name: nome };
  });
}
