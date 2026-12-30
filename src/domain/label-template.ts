// Modelo de etiqueta: metade esquerda = etiqueta de envio (oficial do marketplace ou interna),
// metade direita = painel do volume (lote, data/hora, n/N, pedido, código de barras para bipar, SKU/descrição/variação/QTD).
// Sem nome/endereço do comprador no painel (LGPD); esses dados só aparecem na etiqueta oficial do marketplace.
import type { DB } from '../db.ts';
import { code128Svg } from './barcode.ts';
import { simplifyName, isGenericName } from './short-name.ts';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));
const PLATFORM: Record<string, string> = { mercado: 'Mercado Livre', shopee: 'Shopee', amazon: 'Amazon', tiktok: 'TikTok Shop' };
const fmt = (iso: string) => new Date(iso).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }).replace(',', '');
const safeCode = (s: string) => s.replace(/[^\x20-\x7e]/g, '');

export type Page = {
  jobId: number; seq: number; total: number; batchCode: string; batchAt: string; source: string; hasFile: boolean; isReprint: boolean;
  orderNumber: string; platform: string; shop: string; volumeNo: number; volumeTotal: number; tracking: string | null; checkStatus: string; checkedBy: string | null; responsible: string | null;
  items: { sku: string; name: string; variant: string | null; qty: number }[];
  /** Endereço do PDF oficial; padrão = arquivo do trabalho de impressão. A aba Pedidos antigos usa o seu. */
  pdfUrl?: string;
};
const pdfOf = (p: Page) => p.pdfUrl ?? `/api/print-jobs/${p.jobId}/file`;

export function loadPages(db: DB, jobIds: number[]): Page[] {
  const pages: Page[] = [];
  for (const id of jobIds) {
    const j = db.prepare(`SELECT j.*, b.code AS batch_code, b.created_at AS batch_at, b.total AS batch_total,
                                 p.volume_no, p.volume_total, p.tracking_code, p.check_status, o.order_number, o.platform, s.name AS shop_name,
                                 (SELECT u.name FROM checkout_sessions cs JOIN users u ON u.id = cs.user_id WHERE cs.package_id = p.id AND cs.status = 'concluida' ORDER BY cs.id DESC LIMIT 1) AS checked_by,
                                 o.responsible AS responsible
                            FROM print_jobs j JOIN packages p ON p.id = j.package_id JOIN orders o ON o.id = p.order_id JOIN shops s ON s.id = o.shop_id
                            LEFT JOIN print_batches b ON b.id = j.batch_id WHERE j.id = ?`).get(id) as any;
    if (!j) continue;
    // Conteúdo: SKU físico quando o vínculo está verificado (como no armazém); senão o SKU do anúncio
    const lines = db.prepare(`SELECT ol.commercial_sku, ol.name, ol.variant, pl.qty, o.platform,
                                     pr.sku AS psku, COALESCE(pr.short_name, pr.name) AS pname, pr.variant AS pvariant, k.sku AS ksku, COALESCE(k.short_name, k.name) AS kname
                                FROM package_lines pl JOIN order_lines ol ON ol.id = pl.order_line_id JOIN orders o ON o.id = ol.order_id
                                LEFT JOIN sku_mappings m ON m.platform = o.platform AND m.commercial_sku = ol.commercial_sku AND m.verified = 1
                                LEFT JOIN products pr ON pr.id = m.product_id LEFT JOIN kits k ON k.id = m.kit_id
                               WHERE pl.package_id = ? AND pl.qty > 0 ORDER BY ol.id`).all(j.package_id) as any[];
    pages.push({
      jobId: j.id, seq: j.batch_seq ?? 1, total: j.batch_total ?? 1, batchCode: j.batch_code ?? `EZJ${j.id}`, batchAt: j.batch_at ?? j.created_at,
      source: j.label_source, hasFile: !!j.label_file, isReprint: !!j.is_reprint,
      orderNumber: j.order_number, platform: j.platform, shop: j.shop_name, volumeNo: j.volume_no, volumeTotal: j.volume_total,
      tracking: j.tracking_code, checkStatus: j.check_status, checkedBy: j.checked_by,
      // responsável pelo pedido: nome escolhido na tela de Pedidos
      responsible: j.responsible ?? null,
      items: explodeKits(db, lines),
    });
  }
  return pages;
}

/** Itens da etiqueta. Anúncio vinculado a kit sai "explodido": um item por componente da versão ativa do kit
 *  (quantidade = qtd. do pedido × qtd. no kit). O mesmo SKU físico repetido é somado numa linha só. */
export function explodeKits(db: DB, lines: any[]): Page['items'] {
  const out: Page['items'] = [];
  const add = (it: Page['items'][number]) => { const ex = out.find(x => x.sku === it.sku && x.variant === it.variant); if (ex) ex.qty += it.qty; else out.push(it); };
  for (const l of lines) {
    if (l.ksku) {
      const comps = db.prepare(`SELECT c.qty, p.sku, COALESCE(p.short_name, p.name) AS name, p.variant FROM kits k
                                  JOIN kit_versions v ON v.kit_id = k.id AND v.active = 1 JOIN kit_components c ON c.kit_version_id = v.id
                                  JOIN products p ON p.id = c.product_id WHERE k.sku = ? ORDER BY p.sku`).all(l.ksku) as any[];
      if (comps.length) {
        for (const c of comps) add({ sku: c.sku, name: c.name && !isGenericName(c.name) ? c.name : simplifyName(c.name ?? l.name), variant: c.variant ?? null, qty: l.qty * c.qty });
        continue;
      }
    }
    const own = l.pname ?? l.kname;
    const generic = !own || isGenericName(own);
    add({ sku: l.psku ?? l.ksku ?? l.commercial_sku,
      name: generic ? simplifyName(l.name) : own,
      variant: (generic && own ? own : null) ?? (l.psku ? l.pvariant : null) ?? l.variant ?? null, qty: l.qty });
  }
  return out;
}

function shippingSide(p: Page) {
  if (p.source === 'oficial' && p.hasFile) return `<div class="ship official"><canvas data-pdf="${pdfOf(p)}"></canvas></div>`;
  const code = safeCode(p.tracking || p.orderNumber);
  return `<div class="ship internal">
    <div class="warn">ETIQUETA INTERNA — NÃO É ETIQUETA DE TRANSPORTE</div>
    <div class="k">${esc(PLATFORM[p.platform] ?? p.platform)} · ${esc(p.shop)}</div>
    <div class="big">${esc(p.orderNumber)}</div>
    <div class="vol">VOLUME ${p.volumeNo}/${p.volumeTotal}</div>
    ${code ? code128Svg(code, { widthMm: 64, heightMm: 16 }) : ''}<div class="mono">${esc(code)}</div>
    <div class="k" style="margin-top:2mm">Ligue a etiqueta oficial em Conexões para imprimir a etiqueta do marketplace aqui.</div></div>`;
}

/** Modelo vertical (padrão): cabeçalho curto + tabela de itens em cima, etiqueta de envio ocupando o resto da página. */
function vertical(p: Page, official: boolean) {
  // Lista de itens o mais enxuta possível (1 linha por item, sem cabeçalho) para sobrar o máximo para a etiqueta oficial
  const totalQty = p.items.reduce((a, i) => a + i.qty, 0);
  const MAX = 5;
  const rows = p.items.length > MAX ? p.items.slice(0, MAX - 1) : p.items;
  const rest = p.items.slice(rows.length);
  const code = safeCode(p.tracking || p.orderNumber);
  const ship = official
    ? `<div class="vship"><canvas data-pdf="${pdfOf(p)}" data-fit="box"></canvas></div>`
    : `<div class="vship internal"><div class="warn">ETIQUETA INTERNA — NÃO É ETIQUETA DE TRANSPORTE</div>
        <div class="k">${esc(PLATFORM[p.platform] ?? p.platform)} · ${esc(p.shop)}</div><div class="big">${esc(p.orderNumber)}</div>
        <div class="vol">VOLUME ${p.volumeNo}/${p.volumeTotal}</div>${code ? code128Svg(code, { widthMm: 80, heightMm: 18 }) : ''}<div class="mono">${esc(code)}</div>
        <div class="k">Ligue a etiqueta oficial em Conexões para sair a etiqueta do marketplace aqui.</div></div>`;
  return `<div class="vsheet">
    <table class="vitems"><colgroup><col class="v-sku"><col><col class="v-var"><col class="v-q"></colgroup>
      <tbody>${rows.map(i => `<tr><td class="sku">${esc(i.sku)}</td><td class="d">${esc(i.name)}</td><td class="v">${esc(i.variant ?? '')}</td><td class="q">${i.qty}</td></tr>`).join('')}
      ${rest.length ? `<tr><td colspan="3" class="d">+${rest.length} itens: ${esc(rest.map(i => `${i.qty}× ${i.sku}`).join(', '))}</td><td class="q">${rest.reduce((a, i) => a + i.qty, 0)}</td></tr>` : ''}
      <tr class="tot"><td colspan="3" class="d"><b>Informações complementares:</b> ${esc(p.orderNumber)}${p.responsible ? ` · <b class="resp">${esc(p.responsible)}</b>` : ''}</td><td class="q">${totalQty}</td></tr>
      </tbody></table>
    ${ship}
  </div>`;
}

function panel(p: Page) {
  const totalQty = p.items.reduce((a, i) => a + i.qty, 0);
  const scan = safeCode(p.tracking || p.orderNumber);
  return `<div class="panel">
    <div class="phead"><span class="lote">${esc(p.batchCode)} ${esc(fmt(p.batchAt))}${p.responsible ? ` · <span class="resp">${esc(p.responsible)}</span>` : ''}</span><span class="count">${p.seq}/${p.total}</span></div>
    <div class="ptitle">CONTEÚDO DO VOLUME${p.isReprint ? ' · REIMPRESSÃO' : ''}</div>
    <div class="prow"><b class="pnum">${esc(p.orderNumber)}</b><span>${esc(PLATFORM[p.platform] ?? p.platform)} · ${esc(p.shop)} · Vol ${p.volumeNo}/${p.volumeTotal}</span></div>
    ${scan ? `<div class="pbar">${code128Svg(scan, { widthMm: 60, heightMm: 10 })}<div class="mono small">${esc(scan)}</div></div>` : ''}
    <table><colgroup><col class="c-sku"><col><col class="c-var"><col class="c-q"></colgroup><thead><tr><th>SKU</th><th>Descrição</th><th>Variação</th><th class="q">QTD</th></tr></thead>
      <tbody>${p.items.map(i => `<tr><td class="sku">${esc(i.sku)}</td><td>${esc(i.name)}</td><td>${esc(i.variant ?? '')}</td><td class="q">${i.qty}</td></tr>`).join('')}</tbody>
      <tfoot><tr><td colspan="3"><b>Total</b></td><td class="q"><b>${totalQty}</b></td></tr></tfoot></table>
    <div class="pfoot">${p.checkStatus === 'conferido' ? `Conferido ✔${p.checkedBy ? ' por ' + esc(p.checkedBy) : ''}` : 'Conferência pendente'} · Checkout<span class="escala"></span></div>
  </div>`;
}

/**
 * Documento HTML para a térmica 10x15.
 * - Etiqueta OFICIAL do marketplace: sai em TAMANHO REAL (1:1, ~300 dpi) numa página própria, para o motorista/transportadora
 *   conseguir bipar. Depois vem a página de conteúdo do volume (layout 'combinada'), ou nada (layout 'so_oficial').
 * - Etiqueta interna (sem oficial): etiqueta + painel na mesma página, como no modelo do UpSeller.
 * A folha de saída é sempre 100x150 mm (10x15 cm), em retrato.
 */
export function renderLabelDocument(pages: Page[], opts: { orientation?: string; layout?: string; layoutShopee?: string; layoutTiktok?: string | null; autoPrint?: boolean } = {}) {
  // ZD220 e a maioria das térmicas de expedição imprimem a 203 dpi; renderizar a 300 dpi só aumenta o trabalho sem acrescentar pontos físicos.
  const printDpi = 203;
  const portrait = true;
  // combinada (padrão): etiqueta oficial recortada + conteúdo na MESMA página, como no UpSeller
  // separada: etiqueta oficial em tamanho real numa página + conteúdo na seguinte; so_oficial: só a etiqueta
  const pick = (l?: string) => ['so_oficial', 'separada', 'combinada'].includes(l ?? '') ? l : 'vertical';
  const sheets = pages.map(p => {
    // Shopee tem modelo próprio (padrão lado a lado); TikTok também, se escolhido (senão igual ao geral); os demais usam o modelo da estação
    const layout = p.platform === 'shopee' ? pick(opts.layoutShopee ?? 'combinada') : p.platform === 'tiktok' ? pick(opts.layoutTiktok ?? opts.layout) : pick(opts.layout);
    const official = p.source === 'oficial' && p.hasFile;
    if (layout === 'vertical') return `<section class="page">${vertical(p, official)}</section>`;
    if (!official) return `<section class="page"><div class="sheet">${shippingSide(p)}${panel(p)}</div></section>`;
    if (layout === 'combinada') return `<section class="page"><div class="sheet"><div class="ship official"><canvas data-pdf="${pdfOf(p)}" data-fit="1"></canvas></div>${panel(p)}</div></section>`;
    return `<section class="page official"><div class="real"><canvas data-pdf="${pdfOf(p)}"></canvas></div></section>`
      + (layout === 'so_oficial' ? '' : `<section class="page"><div class="sheet content">${panel(p)}</div></section>`);
  }).join('');
  const needsPdf = pages.some(p => p.source === 'oficial' && p.hasFile);
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Etiquetas ${esc(pages[0]?.batchCode ?? '')}</title>
<style>
@page { size: 100mm 150mm; margin: 0; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: #fff; color: #000; font-family: Arial, Helvetica, sans-serif; }
.page { width: 100mm; height: 150mm; overflow: hidden; position: relative; page-break-after: always; break-after: page; }
.sheet { width: 150mm; height: 100mm; display: flex; padding: 2.5mm; gap: 2.5mm; ${portrait ? 'position:absolute; top:0; left:100mm; transform-origin: top left; transform: rotate(90deg);' : ''} }
.ship { width: 71mm; height: 95mm; border: 0.3mm solid #000; display: flex; align-items: center; justify-content: center; overflow: hidden; }
.sheet.content .panel { height: 95mm; font-size: 10pt; }
.sheet.content table { font-size: 9.5pt; } .sheet.content .pnum { font-size: 16pt; }
/* Etiqueta oficial em tamanho real: 100x150 mm, sem margem, sem reduzir */
.page.official .real { width: 100mm; height: 150mm; display: flex; align-items: center; justify-content: center; ${portrait ? '' : 'position:absolute; top:0; left:150mm; transform-origin: top left; transform: rotate(90deg);'} }
.page.official canvas { display: block; }
/* Modelo vertical (em pé) */
.vsheet { width: 100mm; height: 150mm; padding: 1mm; display: flex; flex-direction: column; gap: 0.6mm; ${portrait ? '' : 'position:absolute; top:0; left:150mm; transform-origin: top left; transform: rotate(90deg);'} }
table.vitems { table-layout: fixed; width: 100%; border-collapse: collapse; font-size: 7.5pt; line-height: 1.15; }
table.vitems td { border: 0.2mm solid #000; padding: 0.15mm 0.8mm; height: 3.3mm; line-height: 2.9mm; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; vertical-align: middle; }
table.vitems col.v-sku { width: 30%; } table.vitems col.v-var { width: 19%; } table.vitems col.v-q { width: 7mm; }
table.vitems td.sku { font-family: Arial, Helvetica, sans-serif; font-weight: bold; font-size: 7.5pt; overflow-wrap: normal; }
table.vitems td.v { font-weight: bold; }
table.vitems td.q { text-align: center; font-weight: bold; font-size: 8.5pt; }
table.vitems tr.tot td { font-size: 6.5pt; } table.vitems tr.tot td.q { font-size: 8.5pt; }
.vship { flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center; overflow: hidden; }
.vship canvas { display: block; }
.vship.internal { flex-direction: column; gap: 2mm; border: 0.3mm solid #000; padding: 3mm; text-align: center; }
.ship canvas { display: block; }
.ship.official { width: 80mm; flex: none; border: none; } /* 80 + 2,5 + painel 62,5 = 145 mm úteis */
.ship.internal { flex-direction: column; gap: 2mm; padding: 3mm; text-align: center; }
.warn { border: 0.4mm dashed #000; padding: 1.5mm; font-weight: bold; font-size: 8pt; }
.big { font-size: 15pt; font-weight: bold; word-break: break-all; }
.vol { font-size: 14pt; font-weight: bold; background: #000; color: #fff; padding: 1mm 3mm; }
.k { font-size: 8pt; }
.mono { font-family: 'Courier New', monospace; font-size: 9pt; letter-spacing: 0.5px; }
.small { font-size: 7.5pt; }
.panel { flex: 1; min-width: 0; height: 95mm; display: flex; flex-direction: column; gap: 1.5mm; font-size: 8pt; }
.phead { display: flex; justify-content: space-between; align-items: baseline; border-bottom: 0.4mm solid #000; padding-bottom: 1mm; }
.lote { font-weight: bold; font-size: 9pt; }
.count { font-weight: bold; font-size: 13pt; }
.ptitle { font-weight: bold; font-size: 9pt; letter-spacing: .3px; }
.prow { display: flex; flex-direction: column; }
.pnum { font-size: 12pt; word-break: break-all; }
.pbar { margin: 0.5mm 0; }
table { width: 100%; border-collapse: collapse; font-size: 7.5pt; table-layout: fixed; }
col.c-sku { width: 34%; } col.c-var { width: 18%; } col.c-q { width: 9mm; }
th, td { border: 0.25mm solid #000; padding: 0.7mm 1mm; text-align: left; vertical-align: top; }
th { font-size: 7pt; }
td.sku { font-family: 'Courier New', monospace; font-weight: bold; font-size: 7pt; overflow-wrap: anywhere; }
td { overflow-wrap: anywhere; }
.q { text-align: center; font-weight: bold; }
.pfoot { margin-top: auto; font-size: 7pt; border-top: 0.25mm solid #000; padding-top: 1mm; }
@media screen { body { background: #888; } .page { background: #fff; margin: 6mm auto; box-shadow: 0 2px 8px rgba(0,0,0,.4); } }
@media print {
  html, body { width: 100mm; margin: 0 !important; padding: 0 !important; }
  .page { width: 100mm !important; height: 150mm !important; margin: 0 !important; box-shadow: none !important; }
}
</style></head><body>${sheets}
${needsPdf ? `<script src="https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js"></script>` : ''}
<script>
(async () => {
  try {
    const canvases = [...document.querySelectorAll('canvas[data-pdf]')];
    if (canvases.length) {
      if (!window.pdfjsLib) throw new Error('Leitor de PDF não carregou (sem internet?).');
      pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
      // Janela minimizada/atrás de outra: o navegador para o requestAnimationFrame e o PDF nunca terminaria (impressão enviada pelo servidor)
      const quadro = window.requestAnimationFrame.bind(window);
      window.requestAnimationFrame = f => { if (!document.hidden) return quadro(f); const m = new MessageChannel(); m.port1.onmessage = () => { m.port1.close(); f(performance.now()); }; m.port2.postMessage(0); return 0; };
      const PT_MM = 25.4 / 72;
      // Recorta a margem branca da etiqueta oficial e encaixa no espaço da esquerda (modelo combinado)
      const drawFitted = async (pdf, canvas, boxW = 80, boxH = 95, n = 1) => {
        if (canvas.dataset.fit === 'box') { const r = canvas.parentElement.getBoundingClientRect(); const pxmm = 96 / 25.4; boxW = r.width / pxmm; boxH = r.height / pxmm; }
        const page = await pdf.getPage(n);
        const vp = page.getViewport({ scale: ${printDpi} / 72 });
        const off = document.createElement('canvas'); off.width = Math.round(vp.width); off.height = Math.round(vp.height);
        const ctx = off.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, off.width, off.height);
        await page.render({ canvasContext: ctx, viewport: vp }).promise;
        const img = ctx.getImageData(0, 0, off.width, off.height).data;
        let x0 = off.width, y0 = off.height, x1 = 0, y1 = 0;
        for (let y = 0; y < off.height; y += 2) for (let x = 0; x < off.width; x += 2) {
          const i = (y * off.width + x) * 4;
          if (img[i] < 200 || img[i + 1] < 200 || img[i + 2] < 200) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
        }
        const pad = Math.round(${printDpi} / 25.4 * 0.4); // recorte justo: só 0,4 mm de folga
        if (x1 <= x0) { x0 = 0; y0 = 0; x1 = off.width; y1 = off.height; }
        x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(off.width, x1 + pad); y1 = Math.min(off.height, y1 + pad);
        const cw = x1 - x0, chh = y1 - y0;
        canvas.width = cw; canvas.height = chh;
        canvas.getContext('2d').drawImage(off, x0, y0, cw, chh, 0, 0, cw, chh);
        const pxMm = ${printDpi} / 25.4, wmm = cw / pxMm, hmm = chh / pxMm;
        // No layout vertical, amplie o recorte oficial para aproveitar a área
        // disponível; para etiqueta em tamanho real, nunca amplie além de 1:1.
        const k = canvas.dataset.fit === 'box'
          ? Math.min(boxW / wmm, boxH / hmm)
          : Math.min(1, boxW / wmm, boxH / hmm);
        canvas.style.width = (wmm * k) + 'mm'; canvas.style.height = (hmm * k) + 'mm';
        const tag = (canvas.closest('.sheet') || canvas.closest('.vsheet'))?.querySelector('.escala');
        if (tag) tag.textContent = ' · etiqueta ' + Math.round(k * 100) + '%';
        canvas.dataset.escala = String(Math.round(k * 100));
      };
      const drawPage = async (pdf, n, canvas) => {
        const page = await pdf.getPage(n);
        const base = page.getViewport({ scale: 1 });
        // Renderiza na resolução nativa da térmica para evitar rasterização e transferência desnecessárias.
        const vp = page.getViewport({ scale: ${printDpi} / 72 });
        canvas.width = Math.round(vp.width); canvas.height = Math.round(vp.height);
        // tamanho real: 1 pt do PDF = 0,3528 mm; só reduz se o PDF for maior que 100x150 mm
        let wmm = base.width * PT_MM, hmm = base.height * PT_MM;
        const k = Math.min(1, 100 / wmm, 150 / hmm);
        canvas.style.width = (wmm * k) + 'mm'; canvas.style.height = (hmm * k) + 'mm';
        canvas.dataset.escala = String(Math.round(k * 100));
        await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
      };
      for (const c of canvases) {
        const pdf = await pdfjsLib.getDocument(c.dataset.pdf).promise;
        if (c.dataset.fit) { await drawFitted(pdf, c); continue; }
        // tamanho real: recorta a margem branca (ex.: Shopee manda a etiqueta no canto de uma folha A4) e imprime 1:1 até 100x150 mm
        await drawFitted(pdf, c, 100, 150, 1);
        // páginas extras do PDF (ex.: declaração/DANFE do marketplace) viram páginas seguintes
        let after = c.closest('section');
        for (let n = 2; n <= pdf.numPages; n++) {
          const sec = document.createElement('section'); sec.className = 'page official';
          sec.innerHTML = '<div class="real"><canvas></canvas></div>';
          after.after(sec); after = sec;
          await drawFitted(pdf, sec.querySelector('canvas'), 100, 150, n);
        }
      }
    }
    window.__ezooReady = true;
  } catch (e) { window.__ezooError = String(e && e.message || e); window.__ezooReady = true; document.body.insertAdjacentHTML('afterbegin', '<p style="color:red;font:14px Arial">' + window.__ezooError + '</p>'); }
  ${opts.autoPrint ? 'window.print();' : ''}
})();
</script></body></html>`;
}
