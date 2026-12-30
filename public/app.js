/* Checkout — interface (JavaScript puro, sem build). */
'use strict';

// ------------------------------------------------------------------ utilidades
const $ = (sel, el = document) => el.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const TZ = 'America/Sao_Paulo';
const fmtDT = iso => iso ? new Date(iso).toLocaleString('pt-BR', { timeZone: TZ, day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';
const fmtT = iso => iso ? new Date(iso).toLocaleTimeString('pt-BR', { timeZone: TZ }) : '';
const fmtSec = s => s == null ? '—' : s < 60 ? `${Math.round(s)} s` : `${Math.floor(s / 60)} min ${Math.round(s % 60)} s`;
const pct = v => v == null ? '—' : `${Math.round(v * 100)}%`;
const uuid = () => (crypto.randomUUID ? crypto.randomUUID() : 'ev-' + Date.now() + '-' + Math.random().toString(16).slice(2));
const store = {
  get(k, d) { try { const v = localStorage.getItem('ezoo.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('ezoo.' + k, JSON.stringify(v)); } catch { } },
};
const PLATFORM = { mercado: 'Mercado Livre', shopee: 'Shopee', tiktok: 'TikTok Shop', amazon: 'Amazon', shein: 'Shein', nuvemshop: 'Nuvemshop', physical: 'Loja física' };
const CHECK = { pendente: ['neutral', 'Pendente'], em_conferencia: ['info', 'Em conferência'], conferido: ['ok', 'Conferido ✔'], excecao: ['err', 'Exceção ⚠'] };
const PRINT = { nenhum: ['neutral', '—'], na_fila: ['info', 'Na fila'], enviado: ['ok', 'Enviado*'], falhou: ['err', 'Falhou ✖'] };
const tag = (map, k) => { const [c, t] = map[k] ?? ['neutral', k]; return `<span class="tag ${c}">${esc(t)}</span>`; };

class ApiError extends Error { constructor(status, data) { super(data?.message || 'Erro'); this.status = status; this.data = data || {}; } }
async function api(path, opts = {}) {
  let res;
  try {
    res = await fetch(path, { method: opts.method || 'GET', headers: opts.body ? { 'Content-Type': 'application/json' } : {}, body: opts.body ? JSON.stringify(opts.body) : undefined, credentials: 'same-origin' });
  } catch {
    state.online = false; renderStatus();
    throw new ApiError(0, { error: 'SEM_CONEXAO', message: 'Sem conexão com o servidor. Verifique a rede; nada foi gravado.' });
  }
  state.online = true;
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
  if (res.status === 401 && path !== '/api/auth/login') { state.me = null; go('/login'); throw new ApiError(401, data); }
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

// ------------------------------------------------------------------ sons (WebAudio, sem arquivos)
const sound = (() => {
  let ctx;
  const tone = (freq, start, dur, type = 'sine', gain = 1) => {
    ctx = ctx || new (window.AudioContext || window.webkitAudioContext)();
    const vol = store.get('volume', 0.7) * gain; if (vol <= 0) return;
    const o = ctx.createOscillator(), g = ctx.createGain();
    o.type = type; o.frequency.value = freq; o.connect(g); g.connect(ctx.destination);
    const t = ctx.currentTime + start;
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.35 * vol, t + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.start(t); o.stop(t + dur + 0.02);
  };
  return {
    ok() { tone(1320, 0, 0.09, 'square', 0.6); },
    err() { tone(220, 0, 0.22, 'sawtooth'); tone(180, 0.26, 0.32, 'sawtooth'); },
    warn() { tone(440, 0, 0.15, 'triangle'); tone(440, 0.2, 0.15, 'triangle'); },
    done() { [784, 988, 1175, 1568].forEach((f, i) => tone(f, i * 0.09, 0.16, 'triangle')); },
  };
})();

// ------------------------------------------------------------------ estado e roteamento
const state = { me: null, online: true, sourceOnline: null, provider: null, lastSync: null, checkout: null, banner: null, busy: false, modalOpen: false, flashSku: null };
const NAV = [
  ['Expedição'],
  ['/pedidos', '📋 Pedidos', 'operador'], ['/checkout', '📦 Conferência', 'operador'], ['/supervisao', '🛡 Supervisão', 'supervisor'],
  ['Armazém'],
  ['/produtos', '🏷 Produtos e vínculos', 'operador'], ['/kits', '🧩 Kits', 'operador'],
  ['Gestão'],
  ['/dashboard', '📊 Dashboard', 'operador'], ['/historico', '🕘 Histórico', 'operador'], ['/fiscal', '🧾 Notas fiscais', 'supervisor'],
  ['/lojas', '🏬 Lojas conectadas', 'administrador'], ['/respostas', '💬 Respostas automáticas', 'administrador'],
  ['Sistema'],
  ['/conexoes', '🔌 Conexões', 'administrador'], ['/configuracoes', '⚙ Configurações', 'operador'],
];
const RANK = { operador: 1, supervisor: 2, administrador: 3 };
const can = role => state.me && RANK[state.me.role] >= RANK[role];

function go(path) { if (location.pathname + location.search !== path) history.pushState({}, '', path); render(); }
window.addEventListener('popstate', render);
document.addEventListener('click', e => {
  const a = e.target.closest('a[data-link]'); if (!a) return;
  e.preventDefault(); go(a.getAttribute('href'));
});

async function boot() {
  try { state.me = await api('/api/me'); } catch { state.me = null; }
  pollHealth(); setInterval(pollHealth, 15000);
  intervaloFirme(receberImpressoes, 3000);
  if (!state.me) return go('/login');
  if (location.pathname === '/' || location.pathname === '/login') history.replaceState({}, '', '/checkout');
  render();
}
async function pollHealth() {
  try {
    const h = await api('/api/health');
    state.sourceOnline = h.sourceOnline; state.provider = h.provider; state.lanUrls = h.lanUrls || []; state.mode = h.mode;
    if (state.me) { const d = await api('/api/dashboard?days=1').catch(() => null); if (d) state.lastSync = d.lastSync; }
  } catch { }
  renderStatus();
}

function shell(content) {
  const p = location.pathname;
  const st = state.me.station;
  const nav = NAV.filter(n => n.length === 1 || can(n[2])).map(n => n.length === 1 ? `<div class="navsec">${n[0]}</div>`
    : `<a data-link href="${n[0]}" class="${p.startsWith(n[0]) ? 'on' : ''}"><span class="ic" aria-hidden="true">${n[1].split(' ')[0]}</span><span>${n[1].split(' ').slice(1).join(' ')}</span></a>`).join('');
  const mode = state.mode === 'marketplaces' ? '<span class="pill modebadge real">● Pedidos reais</span>' : state.mode ? '<span class="pill modebadge demo">● Demonstração</span>' : '';
  return `<div class="layout"><aside class="side-nav"><div class="logo"><img src="/icon.svg" alt="">Checkout</div>${nav}</aside><div class="content"><header class="top">
    <div class="meta">
      <span class="pill" title="Estação">🖥 ${esc(st?.name ?? 'sem estação')}</span>
      <span class="pill" title="Operador">👤 ${esc(state.me.name)} · ${esc(state.me.role)}</span>
      <span class="pill" title="Armazém">🏭 ${esc(state.me.warehouse ?? '—')}</span>
      <span id="status-pills"></span>
      <button class="link" id="logout">Sair</button>
    </div></header><main id="main">${content}</main></div></div>`;
}
function renderStatus() {
  const el = $('#status-pills'); if (!el) return;
  const src = state.sourceOnline == null ? '' : `<span class="pill" title="Fonte de pedidos"><span class="dot ${state.sourceOnline ? 'ok' : 'err'}"></span>Fonte ${esc(state.provider)}: ${state.sourceOnline ? 'online' : 'FORA DO AR'}</span> `;
  const ls = state.lastSync;
  const stale = ls && Date.now() - Date.parse(ls.started_at) > 5 * 60_000;
  const sync = ls ? `<span class="pill" title="${esc(ls.partial_errors || ls.error || 'Última sincronização')}"><span class="dot ${ls.status === 'ok' && !stale ? 'ok' : ls.status === 'falhou' ? 'err' : 'warn'}"></span>Sinc. ${fmtT(ls.started_at)}${ls.status === 'falhou' ? ' (falhou)' : ls.status === 'parcial' ? ' (parcial)' : stale ? ' (desatualizada)' : ''}</span> ` : '';
  const mode = state.mode === 'marketplaces' ? '<span class="pill modebadge real">● Pedidos reais</span> ' : state.mode ? '<span class="pill modebadge demo">● Demonstração</span> ' : '';
  el.innerHTML = mode + `<span class="pill"><span class="dot ${state.online ? 'ok' : 'err'}"></span>${state.online ? 'Servidor conectado' : 'SEM CONEXÃO'}</span> ${src}${sync}`;
  alturaTopo();
}
// as barras de seleção grudam logo abaixo da barra superior, que pode ter uma ou duas linhas
const alturaTopo = () => { const t = $('.top'); if (t) document.documentElement.style.setProperty('--topo', `${t.offsetHeight}px`); };
window.addEventListener('resize', alturaTopo);

async function render() {
  const p = location.pathname;
  if (!state.me && p !== '/login') return go('/login');
  if (p === '/login') return renderLogin();
  const page = PAGES[p] || PAGES['/checkout'];
  $('#app').innerHTML = shell('<div class="muted">Carregando…</div>');
  $('#logout').onclick = async () => { await api('/api/auth/logout', { method: 'POST' }).catch(() => { }); state.me = null; go('/login'); };
  renderStatus();
  try { await page($('#main')); }
  catch (e) { if (e.status !== 401) $('#main').innerHTML = `<div class="banner err"><span class="ic">✖</span>${esc(e.message)}</div>`; }
}

// ------------------------------------------------------------------ modal (teclado: Enter confirma, Esc cancela)
function modal(html, { onOpen } = {}) {
  return new Promise(resolve => {
    state.modalOpen = true;
    const root = $('#modal-root');
    root.innerHTML = `<div class="modal-bg"><div class="modal" role="dialog" aria-modal="true">${html}</div></div>`;
    const close = v => { root.innerHTML = ''; state.modalOpen = false; document.removeEventListener('keydown', onKey, true); resolve(v); refocus(); };
    const onKey = e => { if (e.key === 'Escape') { e.preventDefault(); close(null); } };
    document.addEventListener('keydown', onKey, true);
    root.querySelectorAll('[data-close]').forEach(b => b.onclick = () => close(null));
    onOpen && onOpen(root, close);
  });
}
function ask(title, { label = 'Motivo', placeholder = '', okText = 'Confirmar', options } = {}) {
  return modal(`<h3>${esc(title)}</h3><form id="mf">
    ${options ? `<label class="f">Tipo<select id="mt">${options.map(o => `<option value="${esc(o[0])}">${esc(o[1])}</option>`).join('')}</select></label><br>` : ''}
    <label class="f">${esc(label)}<input type="text" id="mi" placeholder="${esc(placeholder)}" autocomplete="off" required minlength="3"></label>
    <div class="row" style="margin-top:14px;justify-content:flex-end"><button type="button" class="btn" data-close>Cancelar <span class="kbd">Esc</span></button><button class="btn primary">${esc(okText)} <span class="kbd">Enter</span></button></div></form>`,
    { onOpen: (root, close) => { $('#mi', root).focus(); $('#mf', root).onsubmit = e => { e.preventDefault(); const v = $('#mi', root).value.trim(); if (v.length >= 3) close({ text: v, type: $('#mt', root)?.value }); }; } });
}
function toast(msg, kind = 'info') {
  const d = document.createElement('div'); d.className = `toast banner ${kind}`; d.style.fontSize = '1rem'; d.innerHTML = esc(msg);
  document.body.appendChild(d); setTimeout(() => d.remove(), 4000);
}

// ------------------------------------------------------------------ impressão pela bancada (navegador)
// Abre a etiqueta num quadro invisível e manda imprimir. Com o app aberto em modo quiosque,
// vai direto para a impressora padrão do Windows, sem janela de diálogo.
const PRINTER_KEY = 'checkout_printer_name';
// QZ Tray: o servidor entrega o certificado do Checkout e assina cada pedido; com o certificado liberado
// no QZ Tray da estação, ele imprime sem perguntar "Permitir".
let qzSecurityReady = false;
function qzSetupSecurity() {
  if (qzSecurityReady) return; qzSecurityReady = true;
  qz.security.setCertificatePromise((resolve, reject) => {
    fetch('/api/qz/certificate', { cache: 'no-store' }).then(r => r.ok ? r.text().then(resolve) : resolve()).catch(() => resolve());
  });
  qz.security.setSignatureAlgorithm('SHA512');
  qz.security.setSignaturePromise(toSign => (resolve, reject) => {
    fetch('/api/qz/sign', { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ request: toSign }) })
      .then(r => r.ok ? r.text().then(resolve) : resolve()).catch(() => resolve());
  });
}
async function qzConnect() {
  if (!window.qz) throw new Error('Biblioteca do QZ Tray não carregou. Atualize a página (Ctrl+F5).');
  qzSetupSecurity();
  if (!qz.websocket.isActive()) {
    try { await qz.websocket.connect({ retries: 1, delay: 1 }); }
    catch (e) { throw new Error('QZ Tray não está aberto neste computador. Abra o QZ Tray (ícone perto do relógio) e tente de novo.'); }
  }
}
/** Estação com driver agente_local: sempre pelo QZ Tray, sem cair na janela de impressão do navegador. */
const stationUsesQz = () => state.me?.station?.printer_driver === 'agente_local';
async function renderPrintHtml(doc) {
  const clone = doc.documentElement.cloneNode(true);
  const originals = [...doc.querySelectorAll('canvas')];
  const copies = [...clone.querySelectorAll('canvas')];
  originals.forEach((canvas, i) => {
    const img = doc.createElement('img');
    img.src = canvas.toDataURL('image/png'); img.style.cssText = canvas.style.cssText; img.style.display = 'block';
    img.width = canvas.width; img.height = canvas.height;
    copies[i]?.replaceWith(img);
  });
  clone.querySelectorAll('script').forEach(s => s.remove());
  return '<!doctype html>' + clone.outerHTML;
}
const LABEL_DOTS = { w: 800, h: 1200 };
/** Desenha cada página 10×15 da etiqueta numa imagem preto e branco do tamanho exato da Zebra (203 dpi). */
async function labelPagesToCanvas(doc) {
  const css = [...doc.querySelectorAll('style')].map(x => x.textContent).join('\n');
  const sections = [...doc.querySelectorAll('section.page')];
  const out = [];
  for (const sec of sections) {
    const clone = sec.cloneNode(true);
    // canvases (PDF oficial e códigos) viram imagens dentro do clone
    const orig = [...sec.querySelectorAll('canvas')], copies = [...clone.querySelectorAll('canvas')];
    orig.forEach((c, i) => { const img = doc.createElement('img'); img.src = c.toDataURL('image/png'); img.style.cssText = c.style.cssText; img.style.display = 'block'; img.width = c.width; img.height = c.height; if (c.getAttribute('style')) img.setAttribute('style', c.getAttribute('style')); copies[i]?.replaceWith(img); });
    // imagens externas viram data URL (o SVG não carrega nada de fora)
    for (const img of clone.querySelectorAll('img')) if (!img.src.startsWith('data:')) {
      try { const b = await (await fetch(img.src)).blob(); img.src = await new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(b); }); } catch { }
    }
    const wPx = 100 / 25.4 * 96, hPx = 150 / 25.4 * 96; // 10×15 cm em pixels CSS
    const xhtml = new XMLSerializer().serializeToString(clone);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${LABEL_DOTS.w}" height="${LABEL_DOTS.h}" viewBox="0 0 ${wPx} ${hPx}"><foreignObject x="0" y="0" width="${wPx}" height="${hPx}"><div xmlns="http://www.w3.org/1999/xhtml" style="width:${wPx}px;height:${hPx}px;overflow:hidden;background:#fff;color:#000;font-family:Arial,Helvetica,sans-serif;margin:0"><style>${css.replace(/@page[^}]*}/g, '').replace(/</g, '&lt;')}
.page{margin:0!important;box-shadow:none!important;background:#fff!important}</style>${xhtml}</div></foreignObject></svg>`;
    const img = new Image();
    await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('Não consegui desenhar a etiqueta.')); img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg); });
    const cv = document.createElement('canvas'); cv.width = LABEL_DOTS.w; cv.height = LABEL_DOTS.h;
    const ctx = cv.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cv.width, cv.height); ctx.drawImage(img, 0, 0, cv.width, cv.height);
    // preto e branco puro: a térmica não tem cinza
    const d = ctx.getImageData(0, 0, cv.width, cv.height), a = d.data;
    for (let i = 0; i < a.length; i += 4) { const v = (a[i] * 299 + a[i + 1] * 587 + a[i + 2] * 114) / 1000 < 160 ? 0 : 255; a[i] = a[i + 1] = a[i + 2] = v; a[i + 3] = 255; }
    ctx.putImageData(d, 0, 0);
    out.push(cv);
  }
  return out;
}
/** Página (canvas 800×1200 já em preto e branco) → comando ZPL com a imagem (^GFA, 1 bit por ponto). */
function canvasToZpl(cv) {
  const { width: w, height: h } = cv;
  const a = cv.getContext('2d').getImageData(0, 0, w, h).data;
  const bpr = Math.ceil(w / 8), hex = '0123456789ABCDEF';
  const rows = [];
  for (let y = 0; y < h; y++) {
    let row = '';
    for (let bx = 0; bx < bpr; bx++) {
      let byte = 0;
      for (let k = 0; k < 8; k++) { const x = bx * 8 + k; if (x < w && a[(y * w + x) * 4] === 0) byte |= 0x80 >> k; }
      row += hex[byte >> 4] + hex[byte & 15];
    }
    rows.push(row);
  }
  const total = bpr * h;
  return `^XA^PW${w}^LL${h}^LH0,0^FO0,0^GFA,${total},${total},${bpr},${rows.join('')}^FS^XZ
`;
}
async function sendToSelectedPrinter(doc) {
  const forceQz = stationUsesQz();
  // ordem: a escolhida NESTE computador > a escrita na estação > a padrão do Windows (nomes mudam de PC para PC)
  const wanted = localStorage.getItem(PRINTER_KEY) || (forceQz ? state.me.station.printer_name : '');
  if (!wanted && !forceQz) return false;
  const printer = await qzResolvePrinter(wanted);
  const pages = await labelPagesToCanvas(doc);
  if (!pages.length) throw new Error('A etiqueta não tem páginas para imprimir.');
  // ZPL direto: o caminho "imagem pelo driver do Windows" não sai papel na Zebra
  await qz.print(qz.configs.create(printer), pages.map(canvasToZpl));
  state.lastPrinter = printer;
  return true;
}
/** Confere no QZ Tray se a impressora existe neste PC e devolve o nome exato (vazio = padrão do Windows). */
async function qzResolvePrinter(wanted) {
  await qzConnect();
  if (!wanted) {
    const def = await qz.printers.getDefault();
    if (!def) throw new Error('Este computador não tem impressora padrão. Escolha uma em Configurações > Buscar impressoras.');
    return def;
  }
  const all = await qz.printers.find();
  if (all.includes(wanted)) return wanted;
  throw new Error(`A impressora "${wanted}" não existe neste computador. Escolha uma em Configurações > Buscar impressoras${stationUsesQz() && wanted === state.me?.station?.printer_name ? ' ou corrija o campo Impressora da estação' : ''}.`);
}
/** Etiqueta de teste 10×15 pelo QZ Tray, para descobrir se a impressora escolhida imprime. */
async function qzTestPrint() {
  const printer = await qzResolvePrinter(localStorage.getItem(PRINTER_KEY) || (stationUsesQz() ? state.me.station.printer_name : ''));
  const z = t => String(t).replace(/[\^~]/g, ' ');
  // ZPL puro (texto + moldura): é a linguagem da Zebra, não depende do driver do Windows
  const zpl = ['^XA^CI28^PW800^LL1200^LH0,0',
    '^FO20,20^GB760,1160,6^FS',
    '^FO0,380^FB800,1,0,C^A0N,140,140^FDTESTE^FS',
    '^FO0,560^FB800,1,0,C^A0N,50,50^FDCheckout - QZ Tray^FS',
    `^FO40,660^FB720,3,0,C^A0N,36,36^FD${z(printer)}^FS`,
    `^FO0,820^FB800,1,0,C^A0N,36,36^FD${z(new Date().toLocaleString('pt-BR'))}^FS`,
    '^XZ\n'].join('');
  await qz.print(qz.configs.create(printer), [zpl]);
  return printer;
}
/** setInterval que não fica lento com a janela minimizada (o navegador segura os temporizadores da página, não os do worker). Devolve a função que para. */
function intervaloFirme(fn, ms) {
  try {
    const u = URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${Number(ms)})`], { type: 'text/javascript' }));
    const w = new Worker(u); w.onmessage = fn; URL.revokeObjectURL(u);
    return () => w.terminate();
  } catch { const t = setInterval(fn, ms); return () => clearInterval(t); }
}
function printLabelInFrame(url) {
  state.lastPrinter = null;
  return new Promise((resolve, reject) => {
    const f = document.createElement('iframe');
    f.style.cssText = 'position:fixed;right:0;bottom:0;width:400px;height:600px;border:0;opacity:0;pointer-events:none';
    f.src = url;
    const fail = msg => { poll?.(); f.remove(); reject(new Error(msg)); };
    const t0 = Date.now();
    let poll;
    f.onload = () => {
      // espera o documento terminar de desenhar as etiquetas oficiais (PDF) antes de imprimir
      poll = intervaloFirme(() => {
        let w; try { w = f.contentWindow; } catch { return fail('Não consegui abrir a etiqueta.'); }
        if (w.__ezooReady) {
          poll();
          if (w.__ezooError) return fail('Etiqueta oficial não carregou: ' + w.__ezooError);
          (async () => {
            try {
              const sent = await sendToSelectedPrinter(w.document);
              if (!sent) { w.focus(); w.print(); }
              resolve();
            } catch (e) { reject(new Error(`Não foi possível imprimir na impressora selecionada: ${e.message || e}`)); }
          })();
          setTimeout(() => f.remove(), 60000);
        } else if (Date.now() - t0 > 45000) fail('A etiqueta demorou demais para carregar.');
      }, 250);
    };
    document.body.appendChild(f);
  });
}
/** PDF 10×15 igual ao que sai na impressora: mesmo documento e mesmo desenho das páginas (labelPagesToCanvas), uma imagem de 1 bit por página. */
async function labelPdf(url) {
  const f = document.createElement('iframe');
  f.style.cssText = 'position:fixed;right:0;bottom:0;width:400px;height:600px;border:0;opacity:0;pointer-events:none';
  try {
    f.src = url; document.body.appendChild(f);
    await new Promise((ok, erro) => {
      const t0 = Date.now();
      const para = intervaloFirme(() => {
        const w = f.contentWindow;
        if (w?.__ezooReady) { para(); w.__ezooError ? erro(new Error('A etiqueta não carregou: ' + w.__ezooError)) : ok(); }
        else if (Date.now() - t0 > 45000) { para(); erro(new Error('A etiqueta demorou demais para carregar.')); }
      }, 250);
    });
    const pages = await labelPagesToCanvas(f.contentDocument);
    if (!pages.length) throw new Error('A etiqueta não tem páginas.');
    return await canvasesToPdf(pages);
  } finally { f.remove(); }
}
async function canvasesToPdf(pages) {
  const enc = new TextEncoder(), parts = [], offs = []; let len = 0;
  const put = x => { const b = typeof x === 'string' ? enc.encode(x) : x; parts.push(b); len += b.length; };
  const obj = (n, head, data) => { offs[n] = len; put(`${n} 0 obj\n${head}\n`); if (data) { put('stream\n'); put(data); put('\nendstream\n'); } put('endobj\n'); };
  const W = (100 / 25.4 * 72).toFixed(2), H = (150 / 25.4 * 72).toFixed(2);
  put('%PDF-1.4\n');
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${3 + i * 3} 0 R`).join(' ')}] >>`);
  for (const [i, cv] of pages.entries()) {
    const { width: w, height: h } = cv, a = cv.getContext('2d').getImageData(0, 0, w, h).data, bpr = Math.ceil(w / 8), bits = new Uint8Array(bpr * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (a[(y * w + x) * 4]) bits[y * bpr + (x >> 3)] |= 0x80 >> (x & 7);
    const z = new Uint8Array(await new Response(new Blob([bits]).stream().pipeThrough(new CompressionStream('deflate'))).arrayBuffer());
    const n = 3 + i * 3, draw = enc.encode(`q ${W} 0 0 ${H} 0 0 cm /E Do Q`);
    obj(n, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /XObject << /E ${n + 2} 0 R >> >> /Contents ${n + 1} 0 R >>`);
    obj(n + 1, `<< /Length ${draw.length} >>`, draw);
    obj(n + 2, `<< /Type /XObject /Subtype /Image /Width ${w} /Height ${h} /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /FlateDecode /Length ${z.length} >>`, z);
  }
  const xref = len;
  put(`xref\n0 ${offs.length}\n0000000000 65535 f \n${offs.slice(1).map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${offs.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(parts, { type: 'application/pdf' });
}
/** Recebe o retorno do servidor e, se for impressão pelo navegador, imprime o documento e confirma. */
async function completePrint(job) {
  if (!job) return;
  if (job.status === 'falhou') throw new Error(job.error || 'Falha na impressão.');
  if (job.status === 'na_fila') {
    await printLabelInFrame(job.documentUrl || `/api/print-jobs/${job.jobId ?? job.id}/label`);
    if (job.batchId || job.batch_id) await api(`/api/print-batches/${job.batchId || job.batch_id}/printed`, { method: 'POST' });
    else await api(`/api/print-jobs/${job.jobId ?? job.id}/printed`, { method: 'POST' });
  }
}
/**
 * Imprime vários volumes em lotes de até 10 (PRINT_CHUNK). Cada lote é um documento (n/N do lote). Enquanto um lote
 * vai para a impressora, o servidor já prepara o próximo (baixa as etiquetas), para não esperar tudo processar antes
 * de sair a primeira folha. Erro de impressora/QZ para no lote que falhou; o que já saiu continua valendo.
 * Reimpressões pedem um motivo só, no fim. onProgress(feitos, total) atualiza a tela.
 */
const PRINT_CHUNK = 10;
async function printPackages(ids, reason, onProgress) {
  const chunks = [];
  for (let i = 0; i < ids.length; i += PRINT_CHUNK) chunks.push(ids.slice(i, i + PRINT_CHUNK));
  const prepare = c => api('/api/print-batches', { method: 'POST', body: { packageIds: c, ...(reason ? { reason } : {}) } });
  let ok = 0, handled = 0;
  const errors = [], again = [], codes = [];
  let next = chunks.length ? prepare(chunks[0]) : null;
  for (let i = 0; i < chunks.length; i++) {
    let r;
    try { r = await next; }
    catch (e) { errors.push(`Lote ${i + 1} de ${chunks.length} não foi preparado: ${e.message}`); break; }
    // já pede ao servidor o próximo lote enquanto este é desenhado e enviado à impressora
    next = i + 1 < chunks.length ? prepare(chunks[i + 1]) : null;
    next?.catch(() => { }); // o erro é tratado no await acima, na próxima volta
    const failedJobs = r.jobs.filter(j => j.status === 'falhou');
    if (r.documentUrl) {
      try {
        await printLabelInFrame(r.documentUrl);
        await api(`/api/print-batches/${r.batchId}/printed`, { method: 'POST' });
      } catch (e) {
        errors.push(`Parou no lote ${i + 1} de ${chunks.length}: ${e.message}`);
        if (next) errors.push('O lote seguinte já tinha sido preparado e ficou na fila; use Imprimir de novo nesses pedidos.');
        break;
      }
      codes.push(r.code);
    }
    ok += r.jobs.length - failedJobs.length;
    errors.push(...r.errors.filter(e => !e.needsReason).map(e => e.message), ...failedJobs.map(j => j.error));
    again.push(...r.errors.filter(e => e.needsReason).map(e => e.packageId));
    handled += chunks[i].length;
    onProgress?.(handled, ids.length);
  }
  if (again.length && !reason) {
    const q = await ask(`${again.length} volume(s) já tiveram etiqueta impressa. Reimprimir?`, { label: 'Motivo da reimpressão', okText: 'Reimprimir' });
    if (q) { const r2 = await printPackages(again, q.text, onProgress); ok += r2.ok; errors.push(...r2.errors); codes.push(...r2.codes); }
  }
  return { ok, errors, code: codes[0] ?? null, codes };
}
// ---- Imprimir em outra bancada
/** Identifica este navegador: ele nunca imprime o que ele mesmo enviou. */
const navegadorId = () => { let v = store.get('navegador', ''); if (!v) store.set('navegador', v = uuid()); return v; };
/** Busca a cada 3 s o que outro computador mandou para esta bancada, imprime na impressora daqui e responde. */
const recebeImpressoes = () => store.get('receberImpressoes', !/Android|iPhone|iPad|Mobile/i.test(navigator.userAgent));
let recebendo = false;
async function receberImpressoes() {
  if (recebendo || !state.me?.station || !state.me.enviaImpressoes || !recebeImpressoes()) return;
  recebendo = true;
  try {
    for (;;) {
      const printer = localStorage.getItem(PRINTER_KEY) || (stationUsesQz() ? state.me.station.printer_name : '') || '';
      const { push } = await api('/api/print-pushes/next', { method: 'POST', body: { printer, nav: navegadorId() } });
      if (!push) break;
      toast(`${push.de || 'Outra bancada'} enviou ${push.total} etiqueta(s). Imprimindo…`, 'info');
      let ok = true, error = '';
      try { await printLabelInFrame(push.documentUrl); } catch (e) { ok = false; error = e.message; toast(error, 'err'); sound.err(); }
      // sem esta resposta o servidor não sabe que saiu: tenta algumas vezes
      for (let i = 0; ; i++) {
        try { await api(`/api/print-pushes/${push.id}/done`, { method: 'POST', body: { ok, error } }); break; }
        catch (e) { if (i >= 4 || e.status === 401) throw e; await new Promise(r => setTimeout(r, 2000)); }
      }
    }
  } catch { /* sem conexão: tenta de novo no próximo ciclo */ }
  finally { recebendo = false; }
}
/** Escolhe a bancada, prepara em lotes e acompanha até sair. Devolve true se mandou alguma coisa. */
async function enviarParaEstacao(ids) {
  let stations;
  try { stations = await api('/api/print-pushes/stations?nav=' + encodeURIComponent(navegadorId())); } catch (e) { toast(e.message, 'err'); return false; }
  const plural = n => `${n} etiqueta${n === 1 ? '' : 's'}`;
  let enviou = false, aberto = true;
  await modal(`<h3>Enviar ${plural(ids.length)} para outra bancada</h3><form id="ef">
    <div class="estacoes">${stations.map(s => `<label class="${s.online ? '' : 'off'}"><input type="radio" name="est" value="${s.id}" ${s.online ? '' : 'disabled'}>
      <span><b>${esc(s.name)}</b><small>${s.online ? [s.user, s.printer || 'impressora padrão', s.fila ? `${s.fila} na fila` : ''].filter(Boolean).map(esc).join(' · ') : s.id === state.me.station?.id ? 'Para imprimir aqui, use Imprimir selecionadas' : 'Checkout fechado nesta bancada'}</small></span>
      <span class="tag ${s.online ? 'ok' : 'neutral'}">${s.online ? 'Ligada' : s.id === state.me.station?.id ? 'Esta bancada' : 'Desligada'}</span></label>`).join('') || '<p class="muted">Nenhuma bancada cadastrada para imprimir.</p>'}</div>
    ${stations.some(s => s.online) ? '' : '<p class="notice">Nenhuma outra bancada ligada. Abra o Checkout no computador dela, entre escolhendo a bancada e tente de novo.</p>'}
    <div id="eprog" aria-live="polite"></div>
    <div class="row" style="margin-top:14px;justify-content:flex-end"><button type="button" class="btn" data-close>Fechar</button><button class="btn ok" id="eok" disabled>Enviar</button></div></form>`,
    { onOpen: (root, close) => {
      const prog = $('#eprog', root), ok = $('#eok', root), erros = [], pushes = [];
      let repetir = [], motivo;
      root.querySelectorAll('[name=est]').forEach(r => r.onchange = () => { ok.disabled = false; });
      const ligadas = root.querySelectorAll('[name=est]:not(:disabled)');
      if (ligadas.length === 1) { ligadas[0].checked = true; ok.disabled = false; }
      const desenha = (texto, reimp = false) => {
        const soma = st => pushes.filter(p => p.status === st).reduce((a, p) => a + p.total, 0);
        const falhas = pushes.filter(p => p.status === 'falhou');
        prog.innerHTML = `<p><b>${esc(texto)}</b></p>${pushes.length ? `<p class="muted">${soma('impressa')} impressa(s) · ${soma('imprimindo')} imprimindo · ${soma('aguardando')} na fila${falhas.length ? ` · <span class="tag err">${soma('falhou')} com falha</span>` : ''}</p>` : ''}
          ${[...new Set([...falhas.map(p => p.error), ...erros])].slice(0, 5).map(m => `<p class="notice">${esc(m)}</p>`).join('')}
          ${reimp ? `<label class="f">${plural(repetir.length)} já tinha(m) sido impressa(s). Motivo para imprimir de novo<input type="text" id="emot" minlength="3" autocomplete="off"></label>` : ''}`;
      };
      $('#ef', root).onsubmit = async e => {
        e.preventDefault();
        const st = stations.find(s => String(s.id) === $('[name=est]:checked', root)?.value); if (!st) return;
        let lista = ids;
        if (repetir.length) { motivo = $('#emot', root).value.trim(); if (motivo.length < 3) return $('#emot', root).focus(); lista = repetir; repetir = []; }
        ok.disabled = true; root.querySelectorAll('[name=est]').forEach(r => { r.disabled = true; }); erros.length = 0;
        const atualiza = async () => { const a = pushes.filter(p => ['aguardando', 'imprimindo'].includes(p.status)); if (a.length) for (const n of await api('/api/print-pushes/status', { method: 'POST', body: { ids: a.map(p => p.id) } })) Object.assign(pushes.find(p => p.id === n.id), n); };
        for (let i = 0; i < lista.length; i += PRINT_CHUNK) {
          desenha(`Preparando ${Math.min(i + PRINT_CHUNK, lista.length)} de ${lista.length} para ${st.name}…`);
          try {
            const r = await api('/api/print-pushes', { method: 'POST', body: { stationId: st.id, nav: navegadorId(), packageIds: lista.slice(i, i + PRINT_CHUNK), ...(motivo ? { reason: motivo } : {}) } });
            if (r.pushId) { enviou = true; pushes.push({ id: r.pushId, total: r.total, status: 'aguardando' }); }
            for (const x of r.errors) x.needsReason ? repetir.push(x.packageId) : erros.push(x.message);
            await atualiza();
          } catch (x) { erros.push(`Parou no pedido ${i + 1} de ${lista.length}: ${x.message}`); break; }
        }
        const fim = () => {
          const mal = erros.length || pushes.some(p => p.status === 'falhou');
          const n = pushes.filter(p => p.status === 'impressa').reduce((a, p) => a + p.total, 0);
          if (aberto) { desenha(n ? `${st.name}: ${n === 1 ? '1 etiqueta enviada' : `${n} etiquetas enviadas`} à impressora.` : repetir.length ? 'Falta confirmar a reimpressão.' : 'Nada foi impresso.', repetir.length > 0); if (repetir.length) { ok.disabled = false; ok.textContent = 'Reimprimir'; $('#emot', root).focus(); } else ok.remove(); }
          else toast(`${st.name}: ${plural(n)} enviada(s) à impressora${mal ? ', com falhas: veja a lista de pedidos' : ''}.`, mal ? 'warn' : 'ok');
          mal ? sound.err() : sound.done();
        };
        while (pushes.some(p => ['aguardando', 'imprimindo'].includes(p.status))) {
          if (aberto) desenha(`Enviado para ${st.name}. Pode fechar esta janela.`);
          await new Promise(r => setTimeout(r, 1500));
          try { await atualiza(); } catch (x) { if (x.status) { erros.push(x.message); break; } }
        }
        fim();
      };
    } });
  aberto = false;
  return enviou;
}
async function printPackage(packageId) {
  try { const r = await printPackages([packageId]); return r.errors.length ? { ok: false, error: r.errors.join(' | ') } : r.ok ? { ok: true } : { ok: false, cancelled: true }; }
  catch (e) { return { ok: false, error: e.message }; }
}

// ------------------------------------------------------------------ login
async function renderLogin() {
  const stations = await api('/api/stations/public').catch(() => []);
  // Bancada favorita (por computador) tem prioridade sobre a última usada.
  const fav = store.get('stationFav', null);
  const last = stations.some(s => s.id === fav) ? fav : store.get('station', null);
  $('#app').innerHTML = `<div class="login"><form class="card" id="lf">
    <h1><img src="/icon.svg" width="40" alt=""> Checkout</h1>
    <label class="f">Estação de trabalho<span class="row" style="gap:6px;flex-wrap:nowrap"><select id="ls" style="flex:1">${stations.map(s => `<option value="${s.id}" ${s.id === last ? 'selected' : ''}>${s.id === fav ? '★ ' : ''}${esc(s.name)}</option>`).join('')}</select><button type="button" class="btn" id="lfav" style="font-size:1.2rem;padding:6px 12px"></button></span></label>
    <label class="f">Usuário<input type="text" id="lu" autocomplete="username" required></label>
    <label class="f">Senha<input type="password" id="lp" autocomplete="current-password" required></label>
    <div id="le" class="err-text" role="alert"></div>
    <button class="btn primary" style="font-size:1.15rem;padding:12px">Entrar</button>
    <div class="muted" style="font-size:.85rem">A estação fica salva neste computador. Use a ☆ para deixar uma bancada como favorita: ela vem escolhida sempre. Horários em America/São_Paulo.</div>
    <div class="muted" style="font-size:.85rem" id="lan"></div></form></div>`;
  api('/api/health').then(h => { if (h.lanUrls?.length) $('#lan').innerHTML = 'Endereço para as outras estações: ' + h.lanUrls.map(u => `<b class="mono">${esc(u)}</b>`).join(' ou '); }).catch(() => { });
  const favBtn = () => { const on = Number($('#ls').value) === store.get('stationFav', null); $('#lfav').textContent = on ? '★' : '☆'; $('#lfav').title = on ? 'Bancada favorita deste computador (clique para tirar)' : 'Deixar esta bancada como favorita neste computador'; $('#lfav').setAttribute('aria-pressed', String(on)); };
  $('#ls').onchange = favBtn;
  $('#lfav').onclick = () => {
    const id = Number($('#ls').value) || null, on = id === store.get('stationFav', null);
    store.set('stationFav', on ? null : id);
    for (const o of $('#ls').options) o.textContent = o.textContent.replace(/^★ /, '') ;
    if (!on) $('#ls').selectedOptions[0].textContent = '★ ' + $('#ls').selectedOptions[0].textContent;
    favBtn(); toast(on ? 'Bancada favorita removida.' : 'Bancada favorita salva neste computador.', 'ok');
  };
  favBtn();
  $('#lu').focus();
  // Enter no usuário vai para a senha (não tenta entrar sem senha).
  $('#lu').onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); $('#lp').focus(); } };
  $('#lf').onsubmit = async e => {
    e.preventDefault();
    try {
      const stationId = Number($('#ls').value) || null;
      await api('/api/auth/login', { method: 'POST', body: { username: $('#lu').value, password: $('#lp').value, stationId } });
      store.set('station', stationId);
      state.me = await api('/api/me'); go('/checkout');
    } catch (err) { $('#le').textContent = err.message; sound.err(); }
  };
}

// ------------------------------------------------------------------ CONFERÊNCIA
function refocus() {
  const i = $('#scan'); if (i && !state.modalOpen && document.activeElement !== i && !document.activeElement?.closest('.side .keepfocus')) i.focus();
}
setInterval(() => { if (location.pathname === '/checkout') refocus(); }, 700);

function setBanner(kind, text, icon) { state.banner = { kind, text, icon }; const b = $('#banner'); if (b) b.outerHTML = bannerHtml(); }
function bannerHtml() {
  const b = state.banner || (state.checkout ? { kind: 'info', icon: '▶', text: 'Bipe os produtos do volume.' } : { kind: 'info', icon: '▶', text: 'Bipe o número do pedido, a etiqueta ou o código de rastreio.' });
  return `<div id="banner" class="banner ${b.kind}" role="status" aria-live="assertive"><span class="ic" aria-hidden="true">${b.icon}</span><span>${esc(b.text)}</span></div>`;
}

async function pageCheckout(main) {
  if (!state.checkout) state.checkout = await api('/api/checkouts/current').catch(() => null);
  main.innerHTML = `<div class="co"><section>
      <div class="card">
        <div class="scanlabel" id="scanlabel"></div>
        <form class="scanbox" id="sf" autocomplete="off"><input id="scan" type="text" inputmode="none" spellcheck="false" aria-label="Campo de leitura"><button class="btn primary">OK</button></form>
        ${bannerHtml()}
        <div id="ohead"></div>
      </div>
      <div id="items"></div>
    </section>
    <aside class="side"><div class="card"><div class="actions" id="actions"></div><div class="log" id="log"></div></div>
      <div class="card" style="margin-top:12px"><div class="row" style="justify-content:space-between"><span>🔊 Volume</span>
      <input type="range" min="0" max="1" step="0.1" id="vol" value="${store.get('volume', 0.7)}" class="keepfocus" style="flex:1"></div></div></aside></div>`;
  $('#vol').oninput = e => store.set('volume', Number(e.target.value));
  $('#vol').onchange = () => { sound.ok(); refocus(); };
  $('#sf').onsubmit = e => { e.preventDefault(); const v = $('#scan').value; $('#scan').value = ''; if (v.trim()) handleScan(v.trim()); };
  drawCheckout(); refocus();
}

function drawCheckout() {
  const v = state.checkout;
  const lbl = $('#scanlabel'); if (!lbl) return;
  lbl.innerHTML = v ? '📦 Bipe o PRODUTO' : '🔎 Bipe o PEDIDO / ETIQUETA / RASTREIO';
  $('#ohead').innerHTML = v ? `<div class="ohead">
      <div><div class="k">Pedido</div><div class="v big mono">${esc(v.order.orderNumber)}</div></div>
      <div><div class="k">Marketplace</div><div class="v">${esc(PLATFORM[v.order.platform] ?? v.order.platform)}</div></div>
      <div><div class="k">Loja</div><div class="v">${esc(v.order.shop)}</div></div>
      <div><div class="k">Volume</div><div class="v big">${v.package.volumeNo}/${v.package.volumeTotal}</div></div>
      <div><div class="k">Rastreio</div><div class="v mono">${esc(v.package.trackingCode ?? '—')}</div></div>
      <div><div class="k">Prazo</div><div class="v">${fmtDT(v.order.deadlineAt)}</div></div></div>` : '';
  $('#items').innerHTML = v ? `<div class="items">${v.lines.map(l => {
      const done = l.checked >= l.expected, left = l.expected - l.checked;
      return `<div class="item ${done ? 'done' : ''} ${state.flashSku === l.sku ? 'flash' : ''}">
        <img src="${esc(l.image_url || '/icon.svg')}" alt="">
        <div><div class="nm">${esc(l.name)}</div>${l.variant ? `<div class="var">${esc(l.variant)}</div>` : ''}
          <div class="sku">SKU ${esc(l.sku)}</div><div class="origin">${esc(l.origin.join(' · '))}</div></div>
        <div class="count"><span class="n">${l.checked}</span><span class="of"> / ${l.expected}</span>
          <div class="st">${done ? '<span class="tag ok">✔ COMPLETO</span>' : `<span class="tag warn">FALTAM ${left}</span>`}</div>
          <div class="bar"><i style="width:${Math.round(100 * l.checked / l.expected)}%"></i></div></div></div>`; }).join('')}</div>
      <div class="total card" style="margin-top:12px">Total: ${v.totalChecked} de ${v.totalExpected} ${v.complete ? '— <span class="tag ok">PRONTO PARA FINALIZAR</span>' : ''}</div>`
    : `<div class="card idle" style="margin-top:14px"><div class="big">📦</div>Aguardando leitura do pedido.<br><span style="font-size:1rem">Leitor USB: aponte e bipe. Teclado: digite e Enter.</span></div>`;
  state.flashSku = null;

  const a = $('#actions');
  a.innerHTML = v ? `
    <button class="btn finalize" id="bf" ${v.complete ? '' : 'disabled'}>Finalizar e imprimir <span class="kbd">F2</span></button>
    <button class="btn warn" id="bx">Exceção / falta <span class="kbd">F9</span></button>
    <button class="btn" id="ba">Abortar conferência <span class="kbd">F8</span></button>`
    : `<div class="muted">Atalhos: <b>F2</b> finalizar · <b>F8</b> abortar · <b>F9</b> exceção · <b>Esc</b> fecha janelas.</div>
       <div class="muted" style="margin-top:8px">Finalização automática: <b>${state.me.station?.auto_finalize ? 'LIGADA' : 'desligada'}</b> nesta estação.</div>`;
  if (v) { $('#bf').onclick = finalize; $('#bx').onclick = exceptionFlow; $('#ba').onclick = abortFlow; }
  $('#log').innerHTML = v ? '<b>Últimas leituras</b>' + v.scans.map(s => `<div><span class="muted">${fmtT(s.created_at)}</span><span>${s.result === 'ok' ? '✔' : '✖'}</span><span>${esc(s.message)}</span></div>`).join('') : '';
}

async function handleScan(code) {
  if (state.busy) { sound.warn(); setBanner('warn', 'Aguarde: processando a leitura anterior…', '⏳'); return; }
  state.busy = true;
  try {
    if (!state.checkout) await startFlow({ code });
    else {
      const r = await api(`/api/checkouts/${state.checkout.session.id}/scan`, { method: 'POST', body: { code, clientEventId: uuid() } });
      state.checkout = r;
      if (r.ok) {
        state.flashSku = r.lines.find(l => r.message.includes(`(${l.sku})`))?.sku;
        sound.ok(); setBanner('ok', r.message, '✔');
        if (r.complete) {
          setBanner('ok', 'Tudo conferido! ' + (state.me.station?.auto_finalize ? 'Finalizando…' : 'Pressione F2 ou Enter vazio para finalizar.'), '✔');
          if (state.me.station?.auto_finalize) { drawCheckout(); state.busy = false; return finalize(); }
        }
      } else { sound.err(); setBanner('err', r.message, '✖'); }
      drawCheckout();
    }
  } catch (e) { handleError(e); }
  finally { state.busy = false; }
}

async function startFlow(body) {
  try {
    const r = await api('/api/checkouts/start', { method: 'POST', body });
    state.checkout = r; sound.ok();
    setBanner('info', r.resumed ? 'Conferência retomada. Continue bipando os produtos.' : `Pedido ${r.order.orderNumber} — volume ${r.package.volumeNo}/${r.package.volumeTotal}. Bipe os produtos.`, '▶');
    drawCheckout();
  } catch (e) {
    if (e.data?.error === 'CODIGO_AMBIGUO') {
      sound.warn(); setBanner('warn', e.message, '⚠');
      const opts = e.data.options;
      const pick = await modal(`<h3>Escolha o volume</h3><p>${esc(e.message)}</p>${opts.map((o, i) => `
        <button class="opt" data-i="${i}"><span class="num">${i + 1}</span><span><b class="mono">${esc(o.orderNumber)}</b> · ${esc(PLATFORM[o.platform] ?? o.platform)} · ${esc(o.shop)}<br>
        Volume <b>${o.volumeNo}/${o.volumeTotal}</b> · rastreio <span class="mono">${esc(o.trackingCode ?? '—')}</span> · ${tag(CHECK, o.checkStatus)}</span></button>`).join('')}
        <div class="row" style="justify-content:flex-end"><button class="btn" data-close>Cancelar <span class="kbd">Esc</span></button></div>`,
        { onOpen: (root, close) => {
          root.querySelectorAll('.opt').forEach(b => b.onclick = () => close(opts[Number(b.dataset.i)]));
          const k = ev => { const n = Number(ev.key); if (n >= 1 && n <= opts.length) { ev.preventDefault(); document.removeEventListener('keydown', k, true); close(opts[n - 1]); } };
          document.addEventListener('keydown', k, true); root.querySelector('.opt')?.focus();
        } });
      if (pick) return startFlow({ packageId: pick.packageId });
      return;
    }
    throw e;
  }
}

async function finalize() {
  const v = state.checkout; if (!v) return;
  if (!v.complete) { sound.err(); setBanner('err', 'Não é possível finalizar: ainda faltam itens.', '✖'); return; }
  const btn = $('#bf'); if (btn) btn.disabled = true;
  setBanner('info', 'Revalidando pedido na fonte e finalizando…', '⏳');
  try {
    const r = await api(`/api/checkouts/${v.session.id}/finalize`, { method: 'POST' });
    const job = r.printJob;
    if (job?.status === 'na_fila') { try { await completePrint({ ...job, jobId: job.id, batchId: job.batch_id }); job.status = 'enviado'; } catch (pe) { job.status = 'falhou'; job.error = pe.message; } }
    const printMsg = !job ? (r.package.printStatus === 'enviado' ? 'etiqueta já tinha sido impressa pela lista de pedidos' : 'sem trabalho de impressão') : job.status === 'enviado' ? `etiqueta ${job.label_source === 'oficial' ? 'oficial ' : ''}enviada à impressora${state.lastPrinter ? ' ' + state.lastPrinter : ''}` : job.status === 'falhou' ? 'FALHA NA IMPRESSÃO — conferência mantida; reimprima pela Supervisão/Pedidos' : 'etiqueta na fila';
    if (job?.status === 'falhou') { sound.err(); setBanner('warn', `Conferido ✔ — ${printMsg}.`, '⚠'); }
    else { sound.done(); setBanner('done', `CONCLUÍDO ✔ ${r.order.orderNumber} vol ${r.package.volumeNo}/${r.package.volumeTotal} — ${printMsg}.`, '✔'); }
    state.checkout = null; drawCheckout();
  } catch (e) { handleError(e); if (btn) btn.disabled = false; }
}

async function abortFlow() {
  const v = state.checkout; if (!v) return;
  const r = await ask('Abortar conferência? As leituras deste volume serão descartadas.', { label: 'Motivo', okText: 'Abortar' });
  if (!r) return;
  try { await api(`/api/checkouts/${v.session.id}/abort`, { method: 'POST', body: { reason: r.text } }); state.checkout = null; setBanner('warn', 'Conferência abortada. Bipe o próximo pedido.', '↩'); sound.warn(); drawCheckout(); }
  catch (e) { handleError(e); }
}
async function exceptionFlow() {
  const v = state.checkout; if (!v) return;
  const r = await ask('Encaminhar à supervisão', { label: 'Descreva o problema', okText: 'Encaminhar',
    options: [['falta_estoque', 'Falta de produto'], ['avaria', 'Produto avariado'], ['divergencia', 'Divergência de item/variante'], ['outro', 'Outro']] });
  if (!r) return;
  try { await api(`/api/checkouts/${v.session.id}/exception`, { method: 'POST', body: { type: r.type, reason: r.text } }); state.checkout = null; setBanner('warn', 'Volume encaminhado à supervisão. NÃO despache. Bipe o próximo pedido.', '⚠'); sound.warn(); drawCheckout(); }
  catch (e) { handleError(e); }
}

function handleError(e) {
  const code = e.data?.error;
  sound.err();
  if (['SESSAO_EXPIRADA', 'SESSAO_INATIVA', 'PEDIDO_CANCELADO', 'PEDIDO_ALTERADO', 'SESSAO_DE_OUTRO'].includes(code) && state.checkout) { state.checkout = null; drawCheckout(); }
  setBanner(code === 'FONTE_INDISPONIVEL' || code === 'SEM_CONEXAO' ? 'warn' : 'err', e.message, code === 'SEM_CONEXAO' ? '📡' : '✖');
}

document.addEventListener('keydown', e => {
  if (location.pathname !== '/checkout' || state.modalOpen) return;
  if (e.key === 'F2') { e.preventDefault(); finalize(); }
  else if (e.key === 'F8') { e.preventDefault(); abortFlow(); }
  else if (e.key === 'F9') { e.preventDefault(); exceptionFlow(); }
  else if (e.key === 'Enter' && document.activeElement?.id === 'scan' && !$('#scan').value.trim() && state.checkout?.complete) { e.preventDefault(); finalize(); }
});

// ------------------------------------------------------------------ PEDIDOS
// Texto de um arquivo exportado (xlsx = zip de XMLs; csv/html/txt = texto), para achar números de pedido.
async function arquivoTexto(file) {
  const buf = await file.arrayBuffer(); const dv = new DataView(buf); const dec = new TextDecoder();
  if (buf.byteLength < 4 || dv.getUint32(0, true) !== 0x04034b50) return dec.decode(buf);
  let eocd = -1;
  for (let i = buf.byteLength - 22; i >= Math.max(0, buf.byteLength - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('Arquivo compactado inválido.');
  const n = dv.getUint16(eocd + 10, true); let p = dv.getUint32(eocd + 16, true); const out = [];
  for (let k = 0; k < n; k++) {
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true), nlen = dv.getUint16(p + 28, true), elen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true), off = dv.getUint32(p + 42, true);
    const name = dec.decode(new Uint8Array(buf, p + 46, nlen)); p += 46 + nlen + elen + clen;
    if (!/(sharedStrings|sheet\d*)\.xml$/i.test(name)) continue;
    const data = new Uint8Array(buf, off + 30 + dv.getUint16(off + 26, true) + dv.getUint16(off + 28, true), csize);
    const bytes = method === 0 ? data : new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
    out.push(dec.decode(bytes));
  }
  return out.join('\n');
}
// Importa a lista "Para Retirada" do UpSeller (arquivo exportado ou números colados) e marca os pedidos como "Impressa fora".
async function importarImpressosFora() {
  const lido = await modal(`<h3>Pedidos já impressos no UpSeller</h3>
    <p class="muted">No UpSeller, abra <b>Para Retirada</b> e clique em <b>Exportar</b>. Envie o arquivo aqui (ou cole os números dos pedidos).
    Esses pedidos passam a contar como <b>Etiqueta impressa</b> e vão para o fim da lista quando "Impressos no final" estiver marcado.</p>
    <form id="ifm"><label class="f">Arquivo exportado (xlsx, csv, html ou txt)<input type="file" id="iff" accept=".xlsx,.csv,.txt,.html,.htm"></label>
    <label class="f">ou cole os números dos pedidos<textarea id="ift" rows="5" placeholder="Um ou vários por linha"></textarea></label>
    <p class="err" id="ife"></p>
    <div class="row" style="margin-top:14px;justify-content:flex-end"><button type="button" class="btn" data-close>Cancelar</button><button class="btn primary">Conferir</button></div></form>`,
    { onOpen: (root, close) => { $('#ifm', root).onsubmit = async e => {
      e.preventDefault(); const err = $('#ife', root); err.textContent = '';
      try {
        const f = $('#iff', root).files[0];
        let txt = $('#ift', root).value + '\n' + (f ? await arquivoTexto(f) : '');
        txt = txt.replace(/<[^>]+>/g, ' ');
        const numbers = [...new Set(txt.match(/[A-Za-z0-9-]{8,40}/g) ?? [])];
        if (!numbers.length) { err.textContent = 'Envie o arquivo ou cole os números.'; return; }
        const prev = await api('/api/orders/printed-outside', { method: 'POST', body: { numbers, dryRun: true } });
        close({ numbers, prev });
      } catch (x) { err.textContent = x.message; }
    }; } });
  if (!lido) return null;
  const { numbers, prev } = lido;
  const canais = Object.entries(prev.porCanal).map(([k, v]) => `${v} ${PLATFORM[k] ?? k}`).join(', ');
  if (!prev.novos) { alert(prev.encontrados ? `Os ${prev.encontrados} pedidos encontrados já estavam marcados como impressos.` : 'Nenhum pedido da lista foi encontrado no Checkout.'); return null; }
  if (!confirm(`Marcar ${prev.novos} pedido(s) como "Impressa fora"? (${canais})${prev.jaMarcados ? `\n${prev.jaMarcados} já estavam marcados.` : ''}\nConfira se o arquivo é mesmo da aba Para Retirada.`)) return null;
  const r = await api('/api/orders/printed-outside', { method: 'POST', body: { numbers } });
  const b = document.createElement('div'); b.className = 'toast banner ok'; b.style.fontSize = '1rem';
  b.innerHTML = `${r.novos} pedido(s) marcados como Impressa fora. <button class="btn small">Desfazer</button>`;
  document.body.appendChild(b); setTimeout(() => b.remove(), 15000);
  b.querySelector('button').onclick = async () => { b.remove(); const u = await api('/api/orders/printed-outside/undo', { method: 'POST', body: { at: r.at } }); toast(`${u.desfeitos} pedido(s) voltaram para a fila.`, 'ok'); render(); };
  return r;
}
// Menu Ordem da tela Pedidos (mesmas chaves de ORDENS em orders-view.ts)
const ORDENS_PED = [['prazo', 'Prazo de envio (expira em)'], ['entrada', 'Chegada do pedido'], ['sku_anuncio', 'Anúncio / SKU do anúncio'], ['sku_armazem', 'SKU (Armazém)'], ['itens', 'Total (itens)'], ['pedido', 'Nº do pedido'], ['loja', 'Loja']];
async function pagePedidos(main) {
  const qp = new URLSearchParams(location.search);
  const f = { aba: qp.get('aba') || 'enviar_hoje', etapa: qp.get('etapa') || '', canal: qp.get('canal') || '', loja: qp.get('loja') || '', q: qp.get('q') || '', tipo: qp.get('tipo') || '' };
  // abre em Envios de hoje; uma busca procura em Tudo
  if (f.aba === 'enviar_hoje' && !f.etapa) f.etapa = f.q ? 'todos' : 'hoje';
  const qs = o => '?' + new URLSearchParams(Object.entries(o).filter(([, v]) => v)).toString();
  const impFim = store.get('pedidos.impressosNoFim', false);
  const ordem = store.get('pedidos.ordem', 'prazo:asc');
  const [meta, rows] = await Promise.all([api('/api/orders/counts' + qs({ canal: f.canal, loja: f.loja, q: f.q, tipo: f.tipo })), api('/api/orders/tab' + qs({ ...f, impfim: impFim ? '1' : '', ordem }))]);
  const TIPOS_PED = [['unico1', 'Item único (qtd. = 1)'], ['unicoN', 'Item único (qtd. > 1)'], ['multi', 'Múltiplos itens']];
  const shops = meta.shops.filter(x => !f.canal || x.platform === f.canal);
  main.innerHTML = `${pedidosTopo('recentes', `<button class="btn primary" id="bs">⟳ Sincronizar agora</button>${can('supervisor') ? '<button class="btn" id="bimpfora" title="Marca como Impressa fora os pedidos que já estão em Para Retirada no UpSeller">Impressos no UpSeller</button>' : ''}<a class="btn" data-link href="/checkout">Ir para conferência</a>`)}
    ${meta.unmappedSkus ? `<div class="notice">⚠ <b>${meta.unmappedSkus}</b> SKU(s) de anúncio sem vínculo verificado com o armazém: esses pedidos ficam bloqueados na conferência. <a data-link href="/produtos?aba=semvinculo">Vincular agora</a></div>` : ''}
    <div class="card pfiltros"><div class="pbusca"><input type="search" id="fq" value="${esc(f.q)}" placeholder="Nº do pedido, rastreio, SKU ou produto" aria-label="Buscar pedidos"><button class="btn" id="bq">Buscar</button></div>
      <div class="pmenus"><select id="fc" aria-label="Canal"><option value="">Todos os canais</option>${Object.entries(PLATFORM).filter(([k]) => ['mercado', 'shopee', 'amazon', 'tiktok', 'shein'].includes(k)).map(([k, v]) => `<option value="${k}" ${f.canal === k ? 'selected' : ''}>${v}</option>`).join('')}</select>
      ${(() => {
        const sel = new Set(f.loja.split(',').filter(Boolean));
        const on = x => sel.has(`${x.platform}:${x.name}`) || sel.has(x.name);
        const n = shops.filter(on).length;
        const resumo = !n ? 'Todas as lojas' : n === 1 ? esc(shops.find(on).name) + ` <small class="muted">${esc(PLATFORM[shops.find(on).platform] ?? '')}</small>` : `${n} lojas`;
        const grupos = [...new Set(shops.map(x => x.platform))];
        return `<details class="msel" id="fl"><summary>${resumo}</summary><div class="msel-pop">
          ${grupos.map(g => `<div class="msel-g"><label class="msel-h"><input type="checkbox" data-grp="${esc(g)}"> ${esc(PLATFORM[g] ?? g)}</label>
            ${shops.filter(x => x.platform === g).map(x => `<label><input type="checkbox" class="lj" data-grp-of="${esc(g)}" value="${esc(x.platform + ':' + x.name)}" ${on(x) ? 'checked' : ''}> ${esc(x.name)}</label>`).join('')}</div>`).join('')}
          <div class="msel-acts"><button class="btn small" id="fl-clear">Limpar</button><button class="btn small primary" id="fl-ok">Aplicar</button></div></div></details>`;
      })()}
      ${(() => {
        const sel = new Set(f.tipo.split(',').filter(Boolean));
        const marcados = TIPOS_PED.filter(([k]) => sel.has(k));
        const resumo = !marcados.length || marcados.length === TIPOS_PED.length ? 'Todos os tipos de pedido' : marcados.length === 1 ? esc(marcados[0][1]) : `${marcados.length} tipos`;
        return `<details class="msel" id="ft"><summary>${resumo}</summary><div class="msel-pop">
          <label class="msel-h"><input type="checkbox" id="ft-all" ${marcados.length === TIPOS_PED.length ? 'checked' : ''}> Tudo</label>
          ${TIPOS_PED.map(([k, l]) => `<label><input type="checkbox" class="tp" value="${k}" ${sel.has(k) ? 'checked' : ''}> ${l}</label>`).join('')}
          <div class="msel-acts"><button class="btn small" id="ft-cancel">Cancelar</button><button class="btn small primary" id="ft-ok">Salvar</button></div></div></details>`;
      })()}
      <label class="pcheck" title="Os pedidos com etiqueta já impressa vão para o fim da lista (fica salvo neste computador)"><input type="checkbox" id="fimp" ${impFim ? 'checked' : ''}> Impressos no final</label>
      ${(() => {
        const [ok, od] = ordem.split(':');
        const cur = ORDENS_PED.find(([k]) => k === ok) ?? ORDENS_PED[0];
        return `<details class="msel" id="ford" title="Ordem da lista (fica salva neste computador)"><summary>Ordem: ${esc(cur[1])} ${od === 'desc' ? '↓' : '↑'}</summary><div class="msel-pop">
          ${ORDENS_PED.map(([k, l]) => `<div class="row" style="justify-content:space-between;gap:10px;padding:3px 0"><span style="${k === ok ? 'font-weight:bold;color:var(--brand,#0b6)' : ''}">${l}</span>
            <span class="row" style="gap:4px"><button class="btn small ${k === ok && od !== 'desc' ? 'primary' : ''}" data-ord="${k}:asc" title="Crescente (menor primeiro)">↑</button><button class="btn small ${k === ok && od === 'desc' ? 'primary' : ''}" data-ord="${k}:desc" title="Decrescente (maior primeiro)">↓</button></span></div>`).join('')}
        </div></details>`;
      })()}
      </div></div>
    ${(() => {
      const hoje = meta.hoje || {}; const isHoje = f.aba === 'enviar_hoje';
      const dia = new Date().toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: '2-digit', timeZone: TZ });
      const etapas = [['hoje', 'Envios de hoje', hoje.hoje], ['atrasados', 'Atrasados', hoje.atrasados], ['impressos', 'Etiqueta impressa', hoje.impressos], ...(hoje.emitindo == null ? [] : [['emitindo', 'Emitindo', hoje.emitindo]]), ...(hoje.organizando == null ? [] : [['organizando', 'Organizando envios', hoje.organizando]]), ['todos', 'Tudo', hoje.todos]];
      const outras = Object.entries(meta.tabs).filter(([k]) => k !== 'enviar_hoje');
      return `<div class="hoje-card ${isHoje ? 'on' : ''}">
          <a data-link class="hoje-titulo" href="/pedidos${qs({ etapa: 'todos', canal: f.canal, loja: f.loja, q: f.q, tipo: f.tipo })}"><span class="hoje-n">${hoje.todos ?? 0}</span><span>para expedir hoje<br><small>${esc(dia)}</small></span></a>
          ${hoje.atrasados ? `<span class="tag err">${hoje.atrasados} atrasado(s)</span>` : '<span class="tag ok">nada atrasado</span>'}
          ${meta.counts.proximos ? `<a data-link class="tag" href="/pedidos${qs({ canal: f.canal, loja: f.loja, q: f.q, tipo: f.tipo, aba: 'proximos' })}">📅 ${meta.counts.proximos} com prazo nos próximos dias — ver</a>` : ''}
        </div>
        ${isHoje ? `<div class="tabs">${etapas.map(([k, l, n]) => `<a data-link class="tab ${f.etapa === k ? 'on' : ''}" href="/pedidos${qs({ ...f, aba: '', etapa: k })}">${l} <span class="cnt">${n ?? 0}</span></a>`).join('')}</div>` : ''}
        <details class="outras" ${isHoje ? '' : 'open'}><summary>Outras situações</summary><div class="tabs">${outras.map(([k, label]) => `<a data-link class="tab ${f.aba === k ? 'on' : ''}" href="/pedidos${qs({ ...f, etapa: '', aba: k })}">${esc(label)} <span class="cnt">${meta.counts[k]}</span></a>`).join('')}</div></details>`;
    })()}
    <div class="selbar"><span class="muted" id="seltxt" aria-live="polite">Marque os pedidos</span>
      <div class="row"><button class="btn" id="bresp" disabled><span>Responsável (<span id="nsel2">0</span>)</span></button>${can('supervisor') && state.mode === 'marketplaces' ? '<button class="btn" id="bnfe" disabled title="Confere e emite a nota dos pedidos marcados">🧾 <span>Emitir NF-e (<span id="nsel3">0</span>)</span></button>' : ''}${state.me.enviaImpressoes ? '<button class="btn" id="best" disabled title="Imprime na impressora de outra bancada ligada"><span>Outra bancada (<span id="nsel4">0</span>)</span></button>' : ''}<button class="btn ok" id="bpr" disabled>🖨 <span>Imprimir selecionadas (<span id="nsel">0</span>)</span></button></div></div>
    <div class="table-wrap"><table class="orders"><thead><tr><th><input type="checkbox" id="selall" title="Selecionar todos imprimíveis"></th><th>Pedido / loja</th><th>Produtos</th><th>Vol.</th><th>Prazo</th><th>Situação</th><th>Conferência / etiqueta</th><th></th></tr></thead><tbody>
    ${rows.map(r => { const printable = r.order_status !== 'cancelado' && !r.fulfill_external && r.check_status !== 'excecao' && (r.order_status === 'pronto' || r.check_status === 'conferido'); return `<tr>
      <td>${printable ? `<input type="checkbox" class="sel" value="${r.package_id}">` : ''}</td>
      <td><b class="mono">${esc(r.order_number)}</b><br><span class="chan ${esc(r.platform)}">${esc(PLATFORM[r.platform] ?? r.platform)}</span> <span class="muted">${esc(r.shop_name)}</span>${r.tracking_code ? `<div class="trk muted mono" title="Rastreio">${esc(r.tracking_code)}</div>` : ''}
        <button class="resp-chip ${r.responsible ? 'on' : ''}" data-resp="${r.order_id}" title="Responsável pelo pedido (sai no topo da etiqueta)">${r.responsible ? '👤 ' + esc(r.responsible) : '＋ responsável'}</button></td>
      <td>${r.items.map(i => `<div class="pline">${i.img ? `<img src="${esc(i.img)}" alt="">` : ''}<span><b>${i.qty}×</b> ${esc(i.name)}${i.variant ? ` <b class="var">${esc(i.variant)}</b>` : ''}<br><span class="mono muted">${esc(i.sku)}</span> ${i.mapped ? '' : '<span class="tag err">sem vínculo</span>'}</span></div>`).join('')}</td>
      <td>${r.volume_no}/${r.volume_total}</td>
      <td>${deadline(r.deadline_at)}</td>
      <td>${r.order_status === 'cancelado' ? '<span class="tag err">Cancelado</span>' : r.fulfill_external ? '<span class="tag neutral">Fulfillment</span>' : r.order_status === 'pronto' ? '<span class="tag ok">Pronto p/ envio</span>' : `<span class="tag neutral">${esc(r.order_status)}</span>`}${r.source_status ? `<div class="srcst muted" title="${esc(r.source_status)}">${esc(r.source_status)}</div>` : ''}</td>
      <td><div class="stk"><span class="par"><small>Conferência</small>${tag(CHECK, r.check_status)}</span><span class="par"><small>Etiqueta</small>${r.print_status !== 'enviado' && r.impressa_fora ? '<span class="tag ok" title="Etiqueta já impressa fora do Checkout (ex.: UpSeller) — no UpSeller está em Para Retirada">Impressa fora</span>' : r.print_status === 'nenhum' ? '<span class="tag neutral">Não impressa</span>' : tag(PRINT, r.print_status)}</span>${r.print_error ? `<span class="muted small" title="${esc(r.print_error)}" style="max-width:220px;white-space:normal">${esc(r.print_error.slice(0, 140))}</span>` : ''}${NFE_TAG(r.nfe)}${r.sem_nota ? (r.nota_parada ? `<span class="tag err">Nota parada</span><span class="muted small" style="max-width:220px;white-space:normal">${esc(r.nota_parada.slice(0, 200))}</span>` : r.nfe ? '' : '<span class="tag warn">Sem nota ainda</span>') : ''}${ORG_TAG(r)}</div></td>
      <td class="acts">${printable ? `<button class="btn small ${r.print_status === 'enviado' ? '' : 'ok'}" data-pr="${r.package_id}">🖨 ${r.print_status === 'enviado' ? 'Reimprimir' : 'Imprimir'}</button>` : ''} ${can('supervisor') && r.order_status !== 'cancelado' && !r.fulfill_external && r.volume_no === 1 && ['mercado', 'shopee', 'tiktok'].includes(r.platform) && state.mode === 'marketplaces' ? `<button class="btn small" data-nfe="${r.order_id}">🧾 NF-e</button>
        ${r.nfe?.ambiente === 2 && r.nfe.ambienteAtual === 1 ? `<button class="btn small" data-nfe-prod="${r.order_id}">Emitir em produção</button>` : ''}` : ''} ${r.check_status === 'conferido' && can('supervisor') ? `<button class="btn small" data-ro="${r.package_id}">Reabrir</button>` : ''}</td></tr>`; }).join('')}</tbody></table>
    ${rows.length ? '' : '<p class="muted" style="padding:16px">Nenhum pedido nesta aba.</p>'}</div>
    ${f.aba === 'enviar_hoje' && f.etapa === 'emitindo' ? '<p class="muted">Pedidos esperando a nota fiscal. Quando a nota é autorizada, o pedido sai daqui sozinho.</p>' : ''}
    ${f.aba === 'enviar_hoje' && f.etapa === 'organizando' ? '<p class="muted">Pedidos com nota pronta, esperando o marketplace aceitar a nota e a coleta ser marcada. Depois disso o pedido de hoje passa para Envios de hoje. Imprimir por aqui também marca a coleta, mas espere a nota ser aceita.</p>' : ''}
    <p class="muted">"Enviado*" = entregue à impressora, sem confirmação física. Imprimir não é despachar. Horários em America/São_Paulo.</p>`;
  const nav = o => go('/pedidos' + qs({ ...f, ...o }));
  $('#fc').onchange = e => nav({ canal: e.target.value, loja: '' });
  const fl = $('#fl');
  const syncGrp = () => fl.querySelectorAll('[data-grp]').forEach(h => {
    const its = [...fl.querySelectorAll(`.lj[data-grp-of="${CSS.escape(h.dataset.grp)}"]`)];
    const k = its.filter(x => x.checked).length; h.checked = k === its.length && k > 0; h.indeterminate = k > 0 && k < its.length;
  });
  syncGrp();
  fl.querySelectorAll('[data-grp]').forEach(h => h.onchange = () => { fl.querySelectorAll(`.lj[data-grp-of="${CSS.escape(h.dataset.grp)}"]`).forEach(x => x.checked = h.checked); syncGrp(); });
  fl.querySelectorAll('.lj').forEach(x => x.onchange = syncGrp);
  $('#fl-ok').onclick = e => { e.preventDefault(); nav({ loja: [...fl.querySelectorAll('.lj:checked')].map(x => x.value).join(',') }); };
  $('#fl-clear').onclick = e => { e.preventDefault(); nav({ loja: '' }); };
  document.addEventListener('click', function fecha(e) { if (!document.body.contains(fl)) return document.removeEventListener('click', fecha); if (!fl.contains(e.target)) fl.open = false; });
  // tipo de pedido (item único qtd = 1 / qtd > 1 / múltiplos itens)
  const ft = $('#ft');
  const tps = () => [...ft.querySelectorAll('.tp')];
  const syncTp = () => { const k = tps().filter(x => x.checked).length; $('#ft-all').checked = k === tps().length; $('#ft-all').indeterminate = k > 0 && k < tps().length; };
  syncTp();
  $('#ft-all').onchange = e => { tps().forEach(x => x.checked = e.target.checked); syncTp(); };
  tps().forEach(x => x.onchange = syncTp);
  $('#ft-ok').onclick = e => { e.preventDefault(); const v = tps().filter(x => x.checked).map(x => x.value); nav({ tipo: v.length === tps().length ? '' : v.join(',') }); };
  $('#ft-cancel').onclick = e => { e.preventDefault(); ft.open = false; render(); };
  document.addEventListener('click', function fechaT(e) { if (!document.body.contains(ft)) return document.removeEventListener('click', fechaT); if (!ft.contains(e.target)) ft.open = false; });
  if ($('#bimpfora')) $('#bimpfora').onclick = () => importarImpressosFora().then(r => r && render()).catch(e => alert('Não foi importado: ' + e.message));
  $('#fimp').onchange = e => { store.set('pedidos.impressosNoFim', e.target.checked); render(); };
  main.querySelectorAll('[data-ord]').forEach(b => b.onclick = e => { e.preventDefault(); store.set('pedidos.ordem', b.dataset.ord); render(); });
  const buscar = () => { const q = $('#fq').value.trim(); nav({ q, ...(f.aba !== 'enviar_hoje' ? {} : { etapa: q ? 'todos' : f.q ? '' : f.etapa }) }); };
  $('#bq').onclick = buscar; $('#fq').onkeydown = e => { if (e.key === 'Enter') buscar(); };
  $('#bs').onclick = async () => { $('#bs').disabled = true; $('#bs').textContent = 'Sincronizando…'; try { const r = await api('/api/sync', { method: 'POST' }); toast(r.ok ? `Sincronizado: ${r.imported} novos, ${r.updated} atualizados${r.partialErrors?.length ? ` — falhas: ${r.partialErrors.join(' | ')}` : ''}.` : 'Falha na sincronização: ' + r.error, r.ok && !r.partialErrors?.length ? 'ok' : 'warn'); } catch (e) { toast(e.message, 'err'); } pollHealth(); render(); };
  const sels = () => [...main.querySelectorAll('.sel:checked')].map(x => Number(x.value));
  const upd = () => { const n = sels().length; $('#seltxt').innerHTML = n ? `<b>${n} pedido(s) marcado(s)</b>` : 'Marque os pedidos'; $('#nsel').textContent = n; $('#nsel2').textContent = n; $('#bpr').disabled = !n; $('#bresp').disabled = !n; if ($('#bnfe')) { $('#nsel3').textContent = n; $('#bnfe').disabled = !n; } if ($('#best')) { $('#nsel4').textContent = n; $('#best').disabled = !n; } };
  const pickResp = async (orderIds, current) => {
    const r = await modal(`<h3>Responsável ${orderIds.length > 1 ? `por ${orderIds.length} pedidos` : 'pelo pedido'}</h3><form id="rf">
      <label class="f">Nome<input type="text" id="rn" list="rlist" maxlength="60" value="${esc(current ?? '')}" placeholder="Digite ou escolha um nome" autocomplete="off"></label>
      <datalist id="rlist">${(meta.responsibles || []).map(n => `<option value="${esc(n)}">`).join('')}</datalist>
      <div class="resp-quick">${(meta.responsibles || []).slice(0, 12).map(n => `<button type="button" class="btn small" data-qn="${esc(n)}">${esc(n)}</button>`).join('')}</div>
      <p class="muted">O nome sai no topo da etiqueta, junto do código e da data/hora. Deixe vazio para tirar o responsável.</p>
      <div class="row" style="margin-top:14px;justify-content:flex-end"><button type="button" class="btn" data-close>Cancelar</button><button class="btn primary">Salvar</button></div></form>`,
      { onOpen: (root, close) => { const i = $('#rn', root); i.focus(); i.select();
        root.querySelectorAll('[data-qn]').forEach(b => b.onclick = () => close({ name: b.dataset.qn }));
        $('#rf', root).onsubmit = e => { e.preventDefault(); close({ name: i.value.trim() }); }; } });
    if (!r) return;
    try {
      const x = await api('/api/orders/responsible', { method: 'POST', body: { orderIds, name: r.name } });
      toast(x.name ? `Responsável "${x.name}" em ${x.updated} pedido(s).` : `Responsável removido de ${x.updated} pedido(s).`, 'ok'); render();
    } catch (e) { toast(e.message, 'err'); }
  };
  main.querySelectorAll('[data-resp]').forEach(b => b.onclick = () => pickResp([Number(b.dataset.resp)], rows.find(r => String(r.order_id) === b.dataset.resp)?.responsible));
  $('#bresp').onclick = () => { const ids = [...new Set(sels().map(pid => rows.find(r => r.package_id === pid)?.order_id).filter(Boolean))]; if (ids.length) pickResp(ids, ''); };
  if ($('#bnfe')) $('#bnfe').onclick = () => {
    const pk = new Set(sels()); const vistos = new Set();
    nfeEmMassa(rows.filter(r => pk.has(r.package_id) && !vistos.has(r.order_id) && vistos.add(r.order_id)));
  };
  main.querySelectorAll('.sel').forEach(x => x.onchange = upd);
  $('#selall').onchange = e => { main.querySelectorAll('.sel').forEach(x => x.checked = e.target.checked); upd(); };
  main.querySelectorAll('[data-nfe]').forEach(b => b.onclick = () => nfeModal(Number(b.dataset.nfe), rows.find(r => String(r.order_id) === b.dataset.nfe)?.nfe));
  main.querySelectorAll('[data-nfe-prod]').forEach(b => b.onclick = () => nfeModal(Number(b.dataset.nfeProd)));
  main.querySelectorAll('[data-pr]').forEach(b => b.onclick = async () => {
    b.disabled = true;
    const r = await printPackage(Number(b.dataset.pr));
    if (r.ok) { toast(`Etiqueta enviada à impressora${state.lastPrinter ? ' ' + state.lastPrinter : ''}.`, 'ok'); sound.ok(); render(); }
    else if (!r.cancelled) { toast(r.error, 'err'); sound.err(); b.disabled = false; }
    else b.disabled = false;
  });
  if ($('#best')) $('#best').onclick = async () => { const ids = sels(); if (ids.length && await enviarParaEstacao(ids) && location.pathname === '/pedidos') render(); };
  $('#bpr').onclick = async () => {
    const ids = sels(); if (!ids.length) return;
    if (ids.length > 1 && !confirm(`Imprimir ${ids.length} etiquetas agora?`)) return;
    $('#bpr').disabled = true; $('#bpr').innerHTML = `🖨 Preparando ${ids.length} etiqueta(s)…`;
    try {
      const r = await printPackages(ids, undefined, (n, t) => { $('#bpr').innerHTML = `🖨 Imprimindo… ${n} de ${t}`; });
      toast(`${r.codes.length > 1 ? `${r.codes.length} lotes de até ${PRINT_CHUNK}` : `Lote ${r.code ?? ''}`}: ${r.ok} etiqueta(s) enviada(s)${state.lastPrinter ? ` para ${state.lastPrinter}` : ''}${r.errors.length ? ` · ${r.errors.length} com problema: ${r.errors.slice(0, 3).join(' | ')}` : ''}.`, r.errors.length ? 'warn' : 'ok');
      r.errors.length ? sound.err() : sound.done();
    } catch (e) { toast(e.message, 'err'); sound.err(); }
    render();
  };
  main.querySelectorAll('[data-ro]').forEach(b => b.onclick = async () => {
    const r = await ask('Reabrir volume conferido (exigirá nova conferência completa)', { label: 'Justificativa', okText: 'Reabrir' }); if (!r) return;
    try { await api(`/api/packages/${b.dataset.ro}/reopen`, { method: 'POST', body: { justification: r.text } }); toast('Volume reaberto.', 'ok'); render(); } catch (e) { toast(e.message, 'err'); }
  });
}
// ------------------------------------------------------------------ PEDIDOS ANTIGOS (busca direto na loja; nada vai para as outras abas)
const pedidosTopo = (cur, acoes = '') => `<div class="ptopo"><h1>Pedidos</h1><nav class="segm" aria-label="Pedidos"><a data-link class="${cur === 'recentes' ? 'on' : ''}" href="/pedidos">Recentes</a><a data-link class="${cur === 'antigos' ? 'on' : ''}" href="/pedidos-antigos">Antigos</a></nav><div class="row acoes">${acoes}</div></div>`;
const isoDay = d => new Date(d.getTime() - 3 * 3600_000).toISOString().slice(0, 10); // dia em Brasília
const oldState = { de: isoDay(new Date(Date.now() - 30 * 86400_000)), ate: isoDay(new Date()), contas: [], numero: '', busca: '', situacao: 'todos', meta: null, aviso: null };
async function pageAntigos(main) {
  let meta;
  try { meta = oldState.meta ??= await api('/api/old-orders/accounts'); }
  catch (e) { main.innerHTML = `${pedidosTopo('antigos')}<div class="notice">${esc(e.message)}</div>`; return; }
  const minDay = isoDay(new Date(Date.now() - meta.maxDays * 86400_000)), today = isoDay(new Date());
  const CH = { mercadolivre: 'Mercado Livre', shopee: 'Shopee', tiktok: 'TikTok Shop', shein: 'Shein', amazon: 'Amazon' };
  const sel = new Set(oldState.contas);
  const resumo = !sel.size ? 'Todas as contas' : sel.size === 1 ? esc([...sel][0].split(':').slice(1).join(':')) : `${sel.size} contas`;
  const lq = new URLSearchParams({ situacao: oldState.situacao, ...(oldState.busca ? { q: oldState.busca } : {}), ...(oldState.contas.length ? { contas: oldState.contas.join(',') } : {}) });
  const guard = oldState.situacao === 'guardadas';
  const list = await api('/api/old-orders?' + lq);
  // etiquetas guardadas do UpSeller (servidor sem essa rota: a aba não aparece)
  const sv = await api('/api/saved-labels?' + new URLSearchParams({ q: oldState.busca, limit: guard ? 200 : 0 })).catch(() => null);
  if (guard && !sv) oldState.situacao = 'todos';
  const rows = guard && sv ? [] : list.rows;
  const ST = { pronto: 'info', expedido: 'ok', cancelado: 'err', fora_escopo: 'warn' };
  const av = oldState.aviso;
  main.innerHTML = `${pedidosTopo('antigos')}
    <p class="muted">Puxe da loja os pedidos de um período (qualquer situação, até ${meta.maxDays} dias para trás): eles ficam salvos aqui, separados das outras abas, que não mudam.
      A etiqueta sai de novo se a loja ainda entregar ou se o Checkout guardou a cópia (etiquetas impressas ficam guardadas 90 dias).</p>
    <div class="card filters row">
      <label class="row" style="gap:6px">De <input type="date" id="ode" value="${esc(oldState.de)}" min="${minDay}" max="${today}"></label>
      <label class="row" style="gap:6px">Até <input type="date" id="oate" value="${esc(oldState.ate)}" min="${minDay}" max="${today}"></label>
      <details class="msel" id="ocs"><summary>${resumo}</summary><div class="msel-pop">
        ${Object.entries(CH).filter(([c]) => meta.accounts.some(a => a.channel === c)).map(([c, l]) => `<div class="msel-g"><div class="msel-h">${l}</div>
          ${meta.accounts.filter(a => a.channel === c).map(a => `<label><input type="checkbox" class="oc" value="${esc(a.key)}" ${sel.has(a.key) ? 'checked' : ''}> ${esc(a.name)}${a.labels ? '' : ' <small class="muted">(sem etiqueta)</small>'}</label>`).join('')}</div>`).join('') || '<p class="muted">Nenhuma conta disponível.</p>'}
        <div class="msel-acts"><button class="btn small" id="oc-clear">Limpar</button><button class="btn small primary" id="oc-ok">Aplicar</button></div></div></details>
      <input type="text" id="onum" value="${esc(oldState.numero)}" placeholder="ou Nº do pedido (puxa só ele)" style="min-width:220px">
      <button class="btn primary" id="obusca">⇩ Puxar da loja</button>
    </div>
    ${av ? `<div class="notice">${av.ok ? `✔ ${av.saved} pedido(s) puxado(s) e salvo(s).` : ''}
      ${av.errors?.length ? `<br>⚠ Algumas contas não responderam: ${esc(av.errors.join(' | '))}` : ''}
      ${av.capped?.length ? `<br>⚠ Puxou no máximo ${av.cap} pedidos por conta em ${esc(av.capped.join(', '))}. Puxe períodos menores para trazer todos.` : ''}</div>` : ''}
    <div class="tabs">${list.situacoes.map(([k, l]) => `<a class="tab ${oldState.situacao === k ? 'on' : ''}" href="#" data-sit="${k}">${esc(l)} <span class="cnt">${list.counts[k] ?? 0}</span></a>`).join('')}${sv ? `<a class="tab ${guard ? 'on' : ''}" href="#" data-sit="guardadas">Etiquetas guardadas <span class="cnt">${sv.total}</span></a>` : ''}</div>
    <div class="row" style="justify-content:space-between;margin:10px 0"><b>${guard && sv ? `${sv.total} etiqueta(s) guardada(s)${sv.total > sv.rows.length ? ` (mostrando as ${sv.rows.length} mais novas; busque pelo número)` : ''}` : `${rows.length} pedido(s) salvo(s)${rows.length >= list.limit ? ` (mostrando os ${list.limit} mais novos)` : ''}`}</b>
      <input type="text" id="ofil" value="${esc(oldState.busca)}" placeholder="Buscar nos salvos: nº, rastreio, SKU, produto, loja" style="flex:1;max-width:460px"></div>
    ${guard && sv ? `<p class="muted">Etiquetas trazidas do UpSeller. Cada uma fica guardada 90 dias e depois é apagada. Sai só a etiqueta, sem consultar a loja.</p>
    <div class="table-wrap"><table class="orders"><thead><tr><th>Compra</th><th>Pedido / loja</th><th>Rastreio</th><th>Guardada até</th><th></th></tr></thead><tbody>
    ${sv.rows.map((x, i) => `<tr><td>${x.orderedAt ? fmtDT(x.orderedAt) : '—'}</td>
      <td><b class="mono">${esc(x.orderNumber)}</b><br><span class="chan ${esc(x.platform)}">${esc(PLATFORM[x.platform] ?? x.platform)}</span> <span class="muted">${esc(x.shop)}</span></td>
      <td class="mono">${esc(x.tracking ?? '—')}</td><td>${fmtDT(new Date(Date.parse(x.savedAt) + 90 * 86400_000).toISOString())}</td>
      <td class="acts">${x.hasFile ? `<button class="btn small" data-sl="${i}">🖨 Imprimir etiqueta</button> <button class="btn small" data-slpdf="${i}" title="Baixar o PDF da etiqueta, sem imprimir">⇩ PDF</button>` : '<span class="muted small">arquivo já apagado</span>'}</td></tr>`).join('')}
    </tbody></table>${sv.rows.length ? '' : '<p class="muted" style="padding:16px">Nenhuma etiqueta guardada com essa busca.</p>'}</div>` : `
    <div class="table-wrap"><table class="orders"><thead><tr><th>Compra</th><th>Pedido / loja</th><th>Produtos</th><th>Situação na loja</th><th></th></tr></thead><tbody>
    ${rows.map((x, i) => `<tr>
      <td>${x.createdAt ? fmtDT(x.createdAt) : '—'}<div class="muted small" title="Última vez que foi puxado da loja">puxado ${fmtDT(x.fetchedAt)}</div></td>
      <td><b class="mono">${esc(x.orderNumber)}</b><br><span class="chan ${esc(x.platform)}">${esc(PLATFORM[x.platform] ?? x.platform)}</span> <span class="muted">${esc(x.shop)}</span>${x.tracking ? `<div class="trk muted mono" title="Rastreio">${esc(x.tracking)}</div>` : ''}${x.volumes > 1 ? `<div class="muted">${x.volumes} volumes</div>` : ''}</td>
      <td>${x.items.map(it => `<div class="pline"><span><b>${it.qty}×</b> ${esc(it.name)}${it.variant ? ` <b class="var">${esc(it.variant)}</b>` : ''}<br><span class="mono muted">${esc(it.sku)}</span></span></div>`).join('') || '<span class="muted">—</span>'}</td>
      <td><span class="tag ${ST[x.status] ?? 'neutral'}">${esc(x.statusText ?? x.status)}</span>${x.fulfillExternal ? ' <span class="tag neutral">Fulfillment</span>' : ''}</td>
      <td class="acts">${x.canLabel ? `<button class="btn small" data-oe="${i}">🖨 Pegar etiqueta</button> <button class="btn small" data-oepdf="${i}" title="Baixar o PDF da etiqueta, sem imprimir">⇩ PDF</button>${x.savedCopy ? '<div class="muted small">cópia salva</div>' : ''}` : `<span class="muted small" style="white-space:normal;max-width:220px;display:inline-block">${esc(x.labelHint ?? '')}</span>`}</td></tr>`).join('')}
    </tbody></table>${rows.length ? '' : '<p class="muted" style="padding:16px">Nenhum pedido salvo aqui ainda. Escolha o período e clique em Puxar da loja.</p>'}</div>`}`;
  const pick = () => { oldState.de = $('#ode').value; oldState.ate = $('#oate').value; oldState.numero = $('#onum').value.trim(); };
  $('#oc-clear').onclick = e => { e.preventDefault(); main.querySelectorAll('.oc').forEach(c => c.checked = false); };
  $('#oc-ok').onclick = e => { e.preventDefault(); pick(); oldState.contas = [...main.querySelectorAll('.oc:checked')].map(c => c.value); oldState.aviso = null; pageAntigos(main); };
  main.querySelectorAll('[data-sit]').forEach(a => a.onclick = e => { e.preventDefault(); pick(); oldState.situacao = a.dataset.sit; pageAntigos(main); });
  const puxar = async () => {
    pick(); const b = $('#obusca');
    if (!oldState.numero && (!oldState.de || !oldState.ate)) return toast('Escolha as datas ou digite o número do pedido.', 'warn');
    b.disabled = true; b.textContent = 'Puxando da loja… (pode levar alguns minutos)';
    try {
      const body = { ...(oldState.numero ? { numero: oldState.numero } : { de: oldState.de, ate: oldState.ate }), contas: oldState.contas.join(',') };
      const r = await api('/api/old-orders/pull', { method: 'POST', body });
      oldState.aviso = { ok: true, saved: r.saved, errors: r.errors, capped: r.capped, cap: r.cap };
      if (oldState.numero) { oldState.busca = oldState.numero; oldState.situacao = 'todos'; }
      pageAntigos(main);
    } catch (e) { toast(e.message, 'err'); b.disabled = false; b.textContent = '⇩ Puxar da loja'; }
  };
  $('#obusca').onclick = puxar;
  $('#onum').onkeydown = e => { if (e.key === 'Enter') puxar(); };
  const fil = $('#ofil');
  fil.oninput = () => { clearTimeout(fil._t); fil._t = setTimeout(() => { pick(); oldState.busca = fil.value.trim(); pageAntigos(main).then(() => { const n = $('#ofil'); n?.focus(); n?.setSelectionRange(n.value.length, n.value.length); }); }, 350); };
  // PDF da etiqueta: mesmas rotas e motivo da impressão, mas só baixa o arquivo
  const baixarPdf = (b, x, url, body) => async () => {
    const q = await ask(`Baixar o PDF da etiqueta do pedido ${x.orderNumber}?`, { label: 'Motivo', okText: 'Baixar PDF' }); if (!q) return;
    b.disabled = true; b.textContent = 'Baixando…';
    try {
      const l = await api(url, { method: 'POST', body: { ...body, reason: `PDF: ${q.text}` } });
      const href = URL.createObjectURL(await labelPdf(l.documentUrl));
      const a = Object.assign(document.createElement('a'), { href, download: `etiqueta-${x.orderNumber}.pdf` });
      document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(href), 60_000);
      toast(`PDF da etiqueta do pedido ${x.orderNumber} baixado.`, 'ok');
    } catch (e) { toast(e.message, 'err'); sound.err(); }
    b.disabled = false; b.textContent = '⇩ PDF';
  };
  main.querySelectorAll('[data-oepdf]').forEach(b => { const x = rows[Number(b.dataset.oepdf)]; b.onclick = baixarPdf(b, x, '/api/old-orders/label', { externalId: x.externalId, labelRef: x.labelRef }); });
  main.querySelectorAll('[data-slpdf]').forEach(b => { const x = sv.rows[Number(b.dataset.slpdf)]; b.onclick = baixarPdf(b, x, `/api/saved-labels/${x.up}/label`, {}); });
  main.querySelectorAll('[data-sl]').forEach(b => b.onclick = async () => {
    const x = sv.rows[Number(b.dataset.sl)];
    const q = await ask(`Imprimir de novo a etiqueta do pedido ${x.orderNumber}?`, { label: 'Motivo', okText: 'Imprimir' }); if (!q) return;
    b.disabled = true; b.textContent = 'Imprimindo…';
    try {
      const l = await api(`/api/saved-labels/${x.up}/label`, { method: 'POST', body: { reason: q.text } });
      await printLabelInFrame(l.documentUrl);
      toast(`Etiqueta do pedido ${x.orderNumber} enviada${state.lastPrinter ? ' para ' + state.lastPrinter : ''} (guardada).`, 'ok'); sound.ok();
    } catch (e) { toast(e.message, 'err'); sound.err(); }
    b.disabled = false; b.textContent = '🖨 Imprimir etiqueta';
  });
  main.querySelectorAll('[data-oe]').forEach(b => b.onclick = async () => {
    const x = rows[Number(b.dataset.oe)];
    const q = await ask(`Pegar de novo a etiqueta do pedido ${x.orderNumber}?`, { label: 'Motivo', okText: 'Pegar e imprimir' }); if (!q) return;
    b.disabled = true; b.textContent = 'Baixando…';
    try {
      const l = await api('/api/old-orders/label', { method: 'POST', body: { externalId: x.externalId, labelRef: x.labelRef, reason: q.text } });
      b.textContent = 'Imprimindo…';
      await printLabelInFrame(l.documentUrl);
      toast(`Etiqueta do pedido ${x.orderNumber} enviada${state.lastPrinter ? ' para ' + state.lastPrinter : ''}${l.source === 'copia_salva' ? ' (cópia salva)' : ''}.`, 'ok'); sound.ok();
    } catch (e) { toast(e.message, 'err'); sound.err(); }
    b.disabled = false; b.textContent = '🖨 Pegar etiqueta';
  });
}

function deadline(iso) {
  if (!iso) return '<span class="muted">—</span>';
  const h = (Date.parse(iso) - Date.now()) / 3.6e6;
  const cls = h < 0 ? 'err' : h < 12 ? 'warn' : 'neutral';
  return `<span class="tag ${cls}">${h < 0 ? 'ATRASADO' : h < 24 ? `em ${Math.max(0, Math.round(h))} h` : fmtDT(iso)}</span>`;
}

// ------------------------------------------------------------------ PRODUTOS
let prodSearch = '';
// SKU com espaço/quebra de linha escondida no começo ou no fim (vem assim do anúncio) — mostra o aviso
const skuCell = sku => sku === sku.trim() ? esc(sku) : esc(sku.trim()) + ' <span class="tag warn" title="O SKU do anúncio tem espaço ou quebra de linha escondida no começo ou no fim. Corrija no marketplace.">⚠ caractere escondido</span>';
// NCM na tabela de produtos: aceita 3305.10.00 ou 33051000. A rota grava NCM, CEST e origem juntos, por isso os dois últimos vão junto (senão seriam apagados).
const ncmDigits = v => String(v ?? '').replace(/\D/g, '');
const prodQ = p => [p.sku, p.short_name, p.name, p.variant, p.ncm || 'sem ncm', p.origem == null ? 'sem origem' : '', ...p.barcodes.map(b => b.code)].filter(Boolean).join(' ').toLowerCase();
async function saveNcm(p, value, origem = p.origem) {
  const ncm = ncmDigits(value);
  if (ncm ? ncm.length !== 8 : String(value).trim()) throw new Error('O NCM precisa ter 8 números (ex.: 33051000).');
  await api(`/api/fiscal/produto/${p.id}`, { method: 'POST', body: { ncm, cest: p.cest ?? '', origem: origem ?? '' } });
  p.ncm = ncm || null; p.origem = origem ?? null;
}
async function pageProdutos(main) {
  const { products, mappings } = await api('/api/products');
  const edit = can('supervisor');
  const unm = await api('/api/catalog/unmapped');
  const TABS = [['semvinculo', 'Sem vínculo', unm.length], ['produtos', 'Produtos e códigos', products.length], ['vinculos', 'Vínculos', mappings.length], ...(edit ? [['importar', 'Importar / cadastrar', null]] : [])];
  let aba = new URLSearchParams(location.search).get('aba');
  if (!TABS.some(t => t[0] === aba)) aba = unm.length ? 'semvinculo' : 'produtos';
  const sec = k => `data-ptab="${k}" class="${aba === k ? '' : 'hidden'}"`;
  main.innerHTML = `<h1>Produtos e vínculos</h1>
    ${edit ? '' : '<div class="notice">Somente leitura: operador não altera catálogo, códigos ou vínculos.</div>'}
    <div class="tabs">${TABS.map(([k, l, n]) => `<a href="?aba=${k}" class="tab ${aba === k ? 'on' : ''}" data-pt="${k}">${l}${n == null ? '' : ` <span class="cnt">${n}</span>`}</a>`).join('')}</div>
    <div class="row psearch" id="psbox" ${aba === 'importar' ? 'hidden' : ''}><input type="search" id="psq" placeholder="Buscar por SKU (também acha código de barras, nome ou SKU do anúncio)" value="${esc(prodSearch)}" autocomplete="off" spellcheck="false"><span class="muted" id="psn"></span></div>
    <section ${sec('semvinculo')}>
    <div class="row" style="justify-content:space-between"><p class="muted" style="margin:0">SKUs de anúncio dos pedidos pendentes que ainda não têm vínculo verificado com o armazém. Esses pedidos ficam bloqueados na conferência.</p>
      ${edit && unm.some(u => u.current?.suggested) ? `<button class="btn ok" id="bvs">✔ Verificar todos os sugeridos (SKU do anúncio = SKU do armazém): ${unm.filter(u => u.current?.suggested).length}</button>` : ''}</div>
    ${unm.length ? `<div class="table-wrap"><table><thead><tr><th>Canal</th><th>SKU do anúncio</th><th>Produto no pedido</th><th>Pedidos</th><th>Situação</th>${edit ? '<th>Vincular a</th>' : ''}</tr></thead><tbody>
      ${unm.map(u => `<tr data-q="${esc([u.commercial_sku, u.name, u.variant, u.current?.product, u.current?.kit, PLATFORM[u.platform]].filter(Boolean).join(' ').toLowerCase())}"><td>${esc(PLATFORM[u.platform] ?? u.platform)}</td><td class="mono">${skuCell(u.commercial_sku)}</td><td>${esc(u.name)}${u.variant ? ` — <b>${esc(u.variant)}</b>` : ''}</td><td>${u.orders}</td>
        <td>${u.current ? `<span class="tag warn">${u.current.suggested ? 'Sugerido' : 'Não verificado'}: ${esc(u.current.product || 'KIT ' + u.current.kit)}</span>` : '<span class="tag err">Sem vínculo</span>'}</td>
        ${edit ? `<td><form class="row" data-map="${esc(u.platform)}|${esc(u.commercial_sku)}"><input type="text" placeholder="SKU físico ou KIT:sku" value="${esc(u.current?.product ?? (u.current?.kit ? 'KIT:' + u.current.kit : ''))}" size="16" required><button class="btn small ok">Verificar vínculo</button></form></td>` : ''}</tr>`).join('')}</tbody></table></div>`
      : '<div class="card idle"><div class="big">✔</div>Todos os SKUs dos pedidos pendentes estão vinculados.</div>'}
    </section>
    <section ${sec('importar')}>
    ${edit ? `<div class="cadgrid">
      <form class="card cadprod" id="pf" autocomplete="off">
        <header><div><h2 id="ptit">Novo produto</h2><p class="muted" id="psub">Digite o SKU. Se ele já existir, os dados aparecem para você editar.</p></div>
          <img id="pfoto" src="/icon.svg" width="64" height="64" alt="Foto do produto"></header>
        <fieldset><legend>Identificação</legend>
          <label class="f">SKU físico<input type="text" id="psku" class="mono" required></label>
          <label class="f">Variante<input type="text" id="pvar" placeholder="Cor, peso ou sabor"></label>
          <label class="f largo">Nome completo<input type="text" id="pnm" required></label>
          <label class="f largo">Nome simplificado<input type="text" id="pshort" maxlength="60" placeholder="Em branco, é gerado a partir do nome" aria-describedby="pshortd"><small class="muted" id="pshortd">Sai na etiqueta e nas telas de separação. Até 60 letras.</small></label>
          <label class="f largo">Endereço da foto (opcional)<input type="text" id="pimg" placeholder="https://" inputmode="url"></label>
        </fieldset>
        <fieldset><legend>Nota fiscal</legend>
          <label class="f">NCM<input type="text" id="pncm" class="mono" placeholder="8 números" maxlength="12" inputmode="numeric"></label>
          <label class="f">Origem<select id="porig"><option value="">Selecione</option>${FISCAL_ORIG.map(([k, l]) => `<option value="${k}">${k} — ${esc(l)}</option>`).join('')}</select></label>
        </fieldset>
        <footer><button type="reset" class="btn">Limpar</button><button class="btn primary" id="psave">Salvar produto</button></footer>
      </form>
      <div class="cadlado">
        <div class="card"><h2>Puxar do UpSeller</h2><p class="muted">Traz todos os SKUs do armazém, com nome, foto e kits, e cria o nome simplificado.</p>
          <button class="btn primary" id="bup">Puxar do UpSeller</button><div id="upr" class="muted" aria-live="polite"></div></div>
        <div class="card"><h2>Importar planilha</h2><p class="muted">Arquivo CSV, separado por ponto e vírgula ou vírgula.</p>
          <label class="f">O que importar<select id="ik"><option value="produtos">Produtos</option><option value="vinculos">Vínculos</option></select></label>
          <p class="muted colunas">Colunas: <span class="mono" id="icol"></span></p>
          <input type="file" id="if" accept=".csv,text/csv" aria-label="Arquivo CSV"><button class="btn" id="ib">Importar</button><div id="ir" class="muted" aria-live="polite"></div></div>
      </div></div>` : ''}
    </section>
    <section ${sec('produtos')}>
    <div class="table-wrap"><table class="catalog"><thead><tr><th></th><th>SKU físico</th><th>Nome simplificado (etiqueta)</th><th>Produto</th><th>Variante</th><th>NCM</th><th>Origem</th><th>Códigos (unid. por leitura)</th>${edit ? '<th>Adicionar código</th>' : ''}</tr></thead><tbody>
    ${products.map(p => `<tr data-q="${esc(prodQ(p))}"><td><img src="${esc(p.image_url || '/icon.svg')}" width="44" height="44" style="border-radius:6px" alt=""></td><td class="mono">${esc(p.sku)}</td><td>${edit ? `<form class="row" data-sn="${p.id}"><input type="text" value="${esc(p.short_name ?? '')}" maxlength="60" size="24" title="Vazio = gerar automático"><button class="btn small">✔</button></form>` : esc(p.short_name ?? '')}</td><td class="muted" style="font-size:.85rem">${esc(p.name)}</td><td><b>${esc(p.variant ?? '')}</b></td>
      <td>${edit ? `<form class="ncm" data-ncm="${p.id}"><input type="text" class="mono${p.ncm ? '' : ' vazio'}" value="${esc(p.ncm ?? '')}" placeholder="sem NCM" inputmode="numeric" maxlength="12" autocomplete="off" aria-label="NCM de ${esc(p.sku)}" title="NCM usado na nota fiscal: 8 números"><button class="btn small" title="Salvar NCM">✔</button></form>` : p.ncm ? `<span class="mono">${esc(p.ncm)}</span>` : '<span class="tag err">SEM NCM</span>'}</td>
      <td>${edit ? `<select class="origem${p.origem == null ? ' vazio' : ''}" data-origem="${p.id}" aria-label="Origem de ${esc(p.sku)}" title="Origem da mercadoria na nota fiscal. Salva ao escolher"><option value="">sem origem</option>${FISCAL_ORIG.map(([k, l]) => `<option value="${k}" ${p.origem === k ? 'selected' : ''}>${k} — ${esc(l)}</option>`).join('')}</select>` : p.origem == null ? '<span class="tag err">SEM ORIGEM</span>' : `<span title="${esc(FISCAL_ORIG[p.origem]?.[1] ?? '')}">${p.origem}</span>`}</td>
      <td>${p.barcodes.map(b => `<span class="tag neutral mono">${esc(b.code)} ×${b.units}</span> ${edit ? `<button class="btn small" data-del="${p.id}|${esc(b.code)}" title="Remover">✖</button>` : ''}`).join(' ') || '<span class="tag err">SEM CÓDIGO</span>'}</td>
      ${edit ? `<td><form class="row" data-bc="${p.id}"><input type="text" placeholder="EAN/DUN" size="15" required><input type="number" min="1" value="1" style="width:70px" title="Unidades por leitura"><button class="btn small">+</button></form></td>` : ''}</tr>`).join('')}</tbody></table></div></section>
    <section ${sec('vinculos')}>
    ${edit ? `<div class="card"><form class="row" id="mf2"><select id="mpf">${Object.entries(PLATFORM).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select>
      <input type="text" id="msku" placeholder="SKU do anúncio" required><input type="text" id="mprod" placeholder="SKU físico (ou vazio)"><input type="text" id="mkit" placeholder="SKU do kit (ou vazio)">
      <label class="row"><input type="checkbox" id="mver"> Verificado</label><button class="btn primary">Salvar vínculo</button></form>
      <p class="muted">Somente vínculos <b>verificados</b> liberam a conferência. Vínculo não verificado bloqueia o pedido.</p></div>` : ''}
    <div class="table-wrap"><table><thead><tr><th>Plataforma</th><th>SKU anúncio</th><th>Destino</th><th>Situação</th></tr></thead><tbody>
    ${mappings.map(m => `<tr data-q="${esc([m.commercial_sku, m.product_sku, m.kit_sku, PLATFORM[m.platform]].filter(Boolean).join(' ').toLowerCase())}"><td>${esc(PLATFORM[m.platform] ?? m.platform)}</td><td class="mono">${esc(m.commercial_sku)}</td><td class="mono">${m.kit_sku ? 'KIT ' + esc(m.kit_sku) : esc(m.product_sku)}</td><td>${m.verified ? '<span class="tag ok">Verificado</span>' : '<span class="tag err">NÃO verificado — bloqueia</span>'}</td></tr>`).join('')}</tbody></table></div></section>`;
  main.querySelectorAll('[data-pt]').forEach(a => a.onclick = e => {
    e.preventDefault(); const k = a.dataset.pt;
    main.querySelectorAll('[data-pt]').forEach(x => x.classList.toggle('on', x === a));
    main.querySelectorAll('[data-ptab]').forEach(x => x.classList.toggle('hidden', x.dataset.ptab !== k));
    history.replaceState(null, '', '/produtos?aba=' + k);
    $('#psbox').hidden = k === 'importar'; filterProducts();
  });
  // busca na aba Produtos e códigos (fica guardada enquanto a tela recarrega depois de salvar)
  const filterProducts = () => {
    const q = $('#psq').value.trim().toLowerCase(); prodSearch = $('#psq').value;
    const terms = q.split(/\s+/).filter(Boolean);
    let n = 0;
    const tab = main.querySelector('[data-ptab]:not(.hidden)');
    const rows = [...main.querySelectorAll('[data-ptab] tr[data-q]')];
    rows.forEach(tr => { const ok = terms.every(t => tr.dataset.q.includes(t)); tr.hidden = !ok; if (ok && tab?.contains(tr)) n++; });
    const total = rows.filter(tr => tab?.contains(tr)).length;
    $('#psn').textContent = q ? `${n} de ${total}` : '';
  };
  $('#psq').oninput = filterProducts;
  $('#psq').onkeydown = e => { if (e.key === 'Escape') { $('#psq').value = ''; filterProducts(); } };
  filterProducts();
  if (aba !== 'importar') $('#psq').focus();
  if (!edit) return;
  main.querySelectorAll('[data-map]').forEach(f => f.onsubmit = async e => {
    e.preventDefault(); const [platform, commercialSku] = f.dataset.map.split('|'); const v = f.querySelector('input').value.trim();
    const isKit = /^kit:/i.test(v);
    try { await api('/api/mappings', { method: 'POST', body: { platform, commercialSku, productSku: isKit ? null : v, kitSku: isKit ? v.slice(4) : null, verified: true } }); toast('Vínculo verificado.', 'ok'); render(); } catch (er) { toast(er.message, 'err'); }
  });
  if ($('#bvs')) $('#bvs').onclick = async () => {
    if (!confirm('Marcar como verificados todos os vínculos sugeridos (SKU do anúncio idêntico ao SKU do armazém)? Kits continuam bloqueados até cadastrar a composição.')) return;
    try { const r = await api('/api/mappings/verify-suggested', { method: 'POST' }); toast(`${r.verified} vínculos verificados.`, 'ok'); render(); } catch (e) { toast(e.message, 'err'); }
  };
  $('#bup').onclick = async () => {
    $('#bup').disabled = true; $('#upr').textContent = 'Buscando SKUs no UpSeller…';
    try { const r = await api('/api/catalog/upseller-import', { method: 'POST' }); $('#upr').innerHTML = `✔ ${r.total} SKUs lidos: ${r.products} produtos novos, ${r.kits} kits novos, ${r.updated} atualizados, ${r.suggested} vínculos sugeridos (SKU idêntico). Kits vêm sem composição (cadastre em Kits) e a API não traz EAN (cadastre os códigos de barras).`; toast('Catálogo do UpSeller importado.', 'ok'); setTimeout(render, 3000); }
    catch (e) { $('#upr').textContent = e.message; toast(e.message, 'err'); $('#bup').disabled = false; }
  };
  main.querySelectorAll('[data-sn]').forEach(f => f.onsubmit = async e => { e.preventDefault(); try { await api(`/api/products/${f.dataset.sn}/short-name`, { method: 'POST', body: { shortName: f.querySelector('input').value } }); toast('Nome simplificado salvo.', 'ok'); render(); } catch (er) { toast(er.message, 'err'); } });
  const prodById = new Map(products.map(p => [String(p.id), p]));
  main.querySelectorAll('[data-ncm]').forEach(f => f.onsubmit = async e => {
    e.preventDefault(); const p = prodById.get(f.dataset.ncm), i = f.querySelector('input'), b = f.querySelector('button');
    if (!i.value.trim() && p.ncm && !confirm(`Apagar o NCM de ${p.sku}? Sem NCM a nota desse produto fica bloqueada.`)) { i.value = p.ncm; return; }
    b.disabled = true;
    try {
      await saveNcm(p, i.value); i.value = p.ncm ?? ''; i.classList.toggle('vazio', !p.ncm); f.closest('tr').dataset.q = prodQ(p);
      if (p.ncm && p.origem == null) toast('NCM salvo. Falta a origem: escolha na coluna ao lado.', 'warn'); else toast(p.ncm ? 'NCM salvo.' : 'NCM apagado.', 'ok');
    } catch (er) { toast(er.message, 'err'); } finally { b.disabled = false; }
  });
  main.querySelectorAll('[data-origem]').forEach(s => s.onchange = async () => {
    const p = prodById.get(s.dataset.origem), antes = p.origem ?? '';
    if (s.value === '' && !confirm(`Apagar a origem de ${p.sku}? Sem origem a nota desse produto fica bloqueada.`)) { s.value = antes; return; }
    s.disabled = true;
    try {
      await saveNcm(p, p.ncm ?? '', s.value === '' ? null : Number(s.value));
      s.classList.toggle('vazio', p.origem == null); s.closest('tr').dataset.q = prodQ(p);
      toast(p.origem == null ? 'Origem apagada.' : p.ncm ? 'Origem salva.' : 'Origem salva. Para a nota, falta o NCM.', p.origem != null && !p.ncm ? 'warn' : 'ok');
    } catch (er) { s.value = antes; toast(er.message, 'err'); } finally { s.disabled = false; }
  });
  $('#ib').onclick = async () => {
    const file = $('#if').files?.[0]; if (!file) return toast('Escolha o arquivo CSV.', 'warn');
    const text = await file.text();
    try { const r = await api('/api/catalog/import', { method: 'POST', body: { kind: $('#ik').value, csv: text } }); $('#ir').innerHTML = `✔ ${r.ok} linha(s) importada(s). ${r.totalErrors ? `<span class="err-text">${r.totalErrors} com erro:</span><br>${r.errors.map(esc).join('<br>')}` : ''}`; toast('Importação concluída.', r.totalErrors ? 'warn' : 'ok'); setTimeout(render, 2500); } catch (er) { toast(er.message, 'err'); }
  };
  const COLUNAS = { produtos: 'sku; nome; variante; ean (vários com |); unidades_por_leitura; imagem', vinculos: 'plataforma; sku_anuncio; sku_fisico ou sku_kit; verificado (sim/não)' };
  ($('#ik').onchange = () => { $('#icol').textContent = COLUNAS[$('#ik').value]; })();
  // Cadastro: SKU que já existe traz os dados atuais. Só troca campo vazio ou que ainda está como foi trazido; o que a pessoa digitou fica.
  const CAMPOS = { '#pnm': 'name', '#pvar': 'variant', '#pshort': 'short_name', '#pncm': 'ncm', '#porig': 'origem', '#pimg': 'image_url' };
  const prodBySku = new Map(products.map(p => [p.sku.toUpperCase(), p]));
  let trazidos = {};
  const foto = () => { const u = $('#pimg').value.trim(); $('#pfoto').src = /^(https?:\/\/|\/)/i.test(u) ? u : '/icon.svg'; };
  $('#pfoto').onerror = () => { if (!$('#pfoto').src.endsWith('/icon.svg')) $('#pfoto').src = '/icon.svg'; };
  const carregar = () => {
    const p = prodBySku.get($('#psku').value.trim().toUpperCase());
    for (const [sel, k] of Object.entries(CAMPOS)) {
      const el = $(sel), novo = String(p?.[k] ?? '');
      if (el.value === '' || el.value === trazidos[sel]) { el.value = novo; trazidos[sel] = novo; }
    }
    $('#ptit').textContent = p ? 'Editar produto' : 'Novo produto';
    $('#psub').textContent = p ? `${p.sku} já está cadastrado. NCM, origem, nome simplificado e foto em branco não apagam o que está salvo.` : 'Digite o SKU. Se ele já existir, os dados aparecem para você editar.';
    foto();
  };
  $('#psku').oninput = carregar; $('#pimg').onchange = foto;
  $('#pf').onreset = () => setTimeout(() => { trazidos = {}; carregar(); $('#psku').focus(); });
  $('#pf').onsubmit = async e => {
    e.preventDefault(); const ncm = $('#pncm').value.trim(), origem = $('#porig').value, curto = $('#pshort').value.trim();
    if (ncm && ncmDigits(ncm).length !== 8) return toast('O NCM precisa ter 8 números (ex.: 33051000).', 'err');
    $('#psave').disabled = true;
    try {
      const r = await api('/api/products', { method: 'POST', body: { sku: $('#psku').value, name: $('#pnm').value, variant: $('#pvar').value, imageUrl: $('#pimg').value } });
      const p = prodById.get(String(r.id)) ?? { id: r.id };
      // Em branco: gera se o produto ainda não tem nome simplificado; se tem, não mexe
      if (curto ? curto !== p.short_name : !p.short_name) await api(`/api/products/${r.id}/short-name`, { method: 'POST', body: { shortName: curto } });
      if (ncm || origem) await saveNcm(p, ncm || (p.ncm ?? ''), origem === '' ? p.origem : Number(origem));
      if (p.ncm && p.origem == null) toast('Produto salvo. Para a nota, falta escolher a origem.', 'warn');
      else if (origem && !p.ncm) toast('Produto salvo. Para a nota, falta o NCM.', 'warn'); else toast('Produto salvo.', 'ok');
      render();
    } catch (er) { toast(er.message, 'err'); $('#psave').disabled = false; }
  };
  main.querySelectorAll('[data-bc]').forEach(f => f.onsubmit = async e => {
    e.preventDefault(); const [c, u] = f.querySelectorAll('input');
    try { const r = await api(`/api/products/${f.dataset.bc}/barcodes`, { method: 'POST', body: { code: c.value, units: Number(u.value) } }); if (r.warning) toast(r.warning, 'warn'); else toast('Código vinculado.', 'ok'); render(); } catch (er) { toast(er.message, 'err'); }
  });
  main.querySelectorAll('[data-del]').forEach(b => b.onclick = async () => { const [pid, code] = b.dataset.del.split('|'); if (!confirm(`Remover o código ${code}?`)) return; await api(`/api/products/${pid}/barcodes/${encodeURIComponent(code)}`, { method: 'DELETE' }); render(); });
  $('#mf2').onsubmit = async e => { e.preventDefault(); try { await api('/api/mappings', { method: 'POST', body: { platform: $('#mpf').value, commercialSku: $('#msku').value, productSku: $('#mprod').value || null, kitSku: $('#mkit').value || null, verified: $('#mver').checked } }); toast('Vínculo salvo.', 'ok'); render(); } catch (er) { toast(er.message, 'err'); } };
}

// ------------------------------------------------------------------ KITS
let kitSearch = '';
async function pageKits(main) {
  const kits = await api('/api/kits'); const edit = can('supervisor');
  const comps = v => v.components.map(c => `<li><b>${c.qty}×</b><span><span class="mono">${esc(c.sku)}</span> <span class="muted">${esc(c.name)} ${esc(c.variant ?? '')}</span></span></li>`).join('');
  const linha = k => { const ativa = k.versions.find(v => v.active); const antigas = k.versions.filter(v => v !== ativa);
    return `<tr data-q="${esc([k.sku, k.name, ...k.versions.flatMap(v => v.components.flatMap(c => [c.sku, c.name]))].filter(Boolean).join(' ').toLowerCase())}">
      <td><b class="mono">${esc(k.sku)}</b><br><span class="muted">${esc(k.name)}</span></td>
      <td>${ativa ? `<ul class="kcomp">${comps(ativa)}</ul>` : '<span class="tag warn">Sem versão ativa</span>'}
        ${antigas.length ? `<details class="kant"><summary>${antigas.length === 1 ? '1 versão antiga' : `${antigas.length} versões antigas`}</summary>${antigas.map(v => `<div><b>v${v.version}</b> · ${fmtDT(v.created_at)} ${v.note ? '· ' + esc(v.note) : ''}<ul class="kcomp">${comps(v)}</ul></div>`).join('')}</details>` : ''}</td>
      <td>${ativa ? `<span class="tag ok">v${ativa.version} ativa</span><div class="muted small">${fmtDT(ativa.created_at)}${ativa.note ? ' · ' + esc(ativa.note) : ''}</div>` : '—'}</td></tr>`; };
  main.innerHTML = `<div class="ptopo"><h1>Kits e composições</h1><div class="row acoes">${edit ? '<button class="btn primary" id="knovo" aria-expanded="false" aria-controls="kbox">＋ Novo kit ou versão</button>' : ''}</div></div>
    ${edit ? `<div class="card" id="kbox" hidden><form id="kf" class="kform">
      <div><label class="f">SKU do kit<input type="text" id="ksku" required></label><label class="f">Nome do kit<input type="text" id="knm" required></label><label class="f">Observação da versão<input type="text" id="knote"></label></div>
      <label class="f">Componentes: um por linha, SKU e quantidade<textarea id="kc" rows="8" placeholder="CAOLOCAO-PCT7 8"></textarea></label>
      <footer><span class="muted">Conte pacotes, não unidades: um kit de 8 pacotes de 7 são 8 leituras, não 56. Salvar um SKU que já existe cria uma nova versão; conferências já iniciadas guardam a composição da época.</span><button type="button" class="btn" id="kfechar">Cancelar</button><button class="btn primary">Salvar</button></footer></form></div>` : '<div class="notice">Somente leitura para operador.</div>'}
    <div class="row psearch"><input type="search" id="ksq" placeholder="Buscar por SKU, nome ou componente" aria-label="Buscar kit" value="${esc(kitSearch)}" autocomplete="off" spellcheck="false"><span class="muted" id="ksn"></span></div>
    <div class="table-wrap"><table class="kits"><thead><tr><th>Kit</th><th>Composição (o que é lido na conferência)</th><th>Versão</th></tr></thead><tbody>${kits.map(linha).join('')}</tbody></table>
      <p class="muted" id="kvazio" style="padding:16px;margin:0" hidden>${kits.length ? 'Nenhum kit com essa busca.' : 'Nenhum kit cadastrado.'}</p></div>`;
  const filterKits = () => {
    kitSearch = $('#ksq').value; const terms = kitSearch.trim().toLowerCase().split(/\s+/).filter(Boolean); let n = 0;
    main.querySelectorAll('tr[data-q]').forEach(c => { const ok = terms.every(t => c.dataset.q.includes(t)); c.hidden = !ok; if (ok) n++; });
    $('#ksn').textContent = terms.length ? `${n} de ${kits.length} kits` : `${kits.length} kits`; $('#kvazio').hidden = n > 0;
  };
  $('#ksq').oninput = filterKits;
  $('#ksq').onkeydown = e => { if (e.key === 'Escape') { $('#ksq').value = ''; filterKits(); } };
  filterKits(); $('#ksq').focus();
  if (!edit) return;
  const abre = on => { $('#kbox').hidden = !on; $('#knovo').setAttribute('aria-expanded', on); if (on) $('#ksku').focus(); };
  $('#knovo').onclick = () => abre($('#kbox').hidden); $('#kfechar').onclick = () => abre(false);
  $('#kf').onsubmit = async e => {
    e.preventDefault();
    const components = $('#kc').value.split('\n').map(l => l.trim()).filter(Boolean).map(l => { const m = l.split(/\s+/); return { sku: m[0], qty: Number(m[1] ?? 1) }; });
    try { const r = await api('/api/kits', { method: 'POST', body: { sku: $('#ksku').value, name: $('#knm').value, components, note: $('#knote').value } }); toast(`Kit salvo (versão ${r.version}).`, 'ok'); render(); } catch (er) { toast(er.message, 'err'); }
  };
}

// ------------------------------------------------------------------ HISTÓRICO
const SESS = { ativa: ['info', 'Ativa'], concluida: ['ok', 'Concluída'], abortada: ['neutral', 'Abortada'], excecao: ['err', 'Exceção'], expirada: ['warn', 'Expirada'] };
async function pageHistorico(main) {
  main.innerHTML = `<h1>Histórico de conferências</h1><div class="row card"><input type="text" id="q" placeholder="Pedido, rastreio ou operador" style="flex:1"><button class="btn" id="bq">Buscar</button>
    ${can('supervisor') ? '<button class="btn" id="ba">Ver trilha de auditoria</button>' : ''}</div><div id="tb" class="table-wrap" style="margin-top:12px"></div>`;
  const load = async () => {
    const rows = await api('/api/history?q=' + encodeURIComponent($('#q').value));
    $('#tb').innerHTML = `<table><thead><tr><th>#</th><th>Início</th><th>Pedido</th><th>Vol.</th><th>Loja</th><th>Operador</th><th>Estação</th><th>Unid.</th><th>Erros</th><th>Duração</th><th>Situação</th><th>Impressão</th></tr></thead><tbody>
    ${rows.map(r => `<tr class="click" data-id="${r.id}"><td>${r.id}</td><td>${fmtDT(r.started_at)}</td><td class="mono">${esc(r.order_number)}</td><td>${r.volume_no}/${r.volume_total}</td><td>${esc(r.shop_name)}</td>
      <td>${esc(r.operator)}</td><td>${esc(r.station ?? '')}</td><td>${r.units ?? ''}</td><td>${r.error_count ? `<span class="tag err">${r.error_count}</span>` : '0'}</td>
      <td>${r.finished_at ? fmtSec((Date.parse(r.finished_at) - Date.parse(r.started_at)) / 1000) : '—'}</td><td>${tag(SESS, r.status)}${r.finish_note ? `<br><span class="muted">${esc(r.finish_note)}</span>` : ''}</td><td>${tag(PRINT, r.print_status)}</td></tr>`).join('')}</tbody></table>`;
    main.querySelectorAll('tr.click').forEach(tr => tr.onclick = async () => {
      const d = await api('/api/history/' + tr.dataset.id);
      modal(`<h3>Conferência #${tr.dataset.id}</h3><b>Leituras</b><table><tr><th>Hora</th><th>Código</th><th>Resultado</th><th>Mensagem</th></tr>
        ${d.scans.map(s => `<tr><td>${fmtT(s.created_at)}</td><td class="mono">${esc(s.code)}</td><td>${s.result === 'ok' ? '<span class="tag ok">ok</span>' : `<span class="tag err">${esc(s.result)}</span>`}</td><td>${esc(s.message)}</td></tr>`).join('')}</table>
        <b>Impressões do volume</b>${d.prints.map(p => `<div style="margin-top:6px">Trabalho #${p.id} ${p.is_reprint ? '<span class="tag warn">REIMPRESSÃO</span> ' + esc(p.reason) : ''} — ${tag(PRINT, p.status)} <a href="/api/print-jobs/${p.id}/label" target="_blank">ver etiqueta</a>
          <ul>${p.attempts.map(a => `<li>Tentativa ${a.n}: ${esc(a.status)} via ${esc(a.driver)} ${a.error ? '— ' + esc(a.error) : ''} (${fmtT(a.at)})</li>`).join('')}</ul></div>`).join('') || '<p class="muted">Nenhuma.</p>'}
        <div class="row" style="justify-content:flex-end"><button class="btn" data-close>Fechar</button></div>`);
    });
  };
  $('#bq').onclick = load; $('#q').onkeydown = e => { if (e.key === 'Enter') load(); };
  if ($('#ba')) $('#ba').onclick = async () => {
    const rows = await api('/api/audit?limit=300');
    $('#tb').innerHTML = `<table><thead><tr><th>Quando</th><th>Usuário</th><th>Estação</th><th>Ação</th><th>Entidade</th><th>Detalhes</th></tr></thead><tbody>${rows.map(a => `<tr><td>${fmtDT(a.at)}</td><td>${esc(a.user_name ?? '—')}</td><td>${esc(a.station_name ?? '')}</td><td class="mono">${esc(a.action)}</td><td>${esc(a.entity ?? '')} ${esc(a.entity_id ?? '')}</td><td class="mono" style="font-size:.8rem">${esc(a.details ?? '')}</td></tr>`).join('')}</tbody></table>`;
  };
  load();
}

// ------------------------------------------------------------------ DASHBOARD
async function pageDashboard(main) {
  const days = Number(new URLSearchParams(location.search).get('dias') ?? 1);
  const d = await api('/api/dashboard?days=' + days);
  const pend = Object.fromEntries(d.pending.map(p => [p.check_status, p.n]));
  main.innerHTML = `<h1>Dashboard</h1><div class="row" style="margin-bottom:12px">Período: ${[1, 7, 30].map(n => `<a data-link class="btn small ${n === days ? 'primary' : ''}" href="/dashboard?dias=${n}">${n === 1 ? 'Últimas 24h' : n + ' dias'}</a>`).join(' ')}</div>
    <div class="kpis">
      ${[['Volumes conferidos', d.totals.volumes], ['Unidades conferidas', d.totals.units], ['1ª conferência sem erro', pct(d.totals.firstPassRate)], ['Tempo mediano', fmtSec(d.totals.medianSec)], ['Tempo p90', fmtSec(d.totals.p90Sec)],
        ['Pendentes', pend.pendente ?? 0], ['Em conferência', pend.em_conferencia ?? 0], ['Exceções abertas', d.openExceptions], ['Reimpressões', d.reprints], ['Falhas de impressão', d.printFailures], ['Falhas de sincronização', d.syncFailures]]
        .map(([k, v]) => `<div class="card kpi"><div class="k">${k}</div><div class="v">${v}</div></div>`).join('')}</div>
    <div class="grid2" style="margin-top:14px"><div><h2>Por operador</h2><table><tr><th>Operador</th><th>Volumes</th><th>Unid.</th><th>Sem erro</th><th>Mediana</th><th>p90</th></tr>
      ${d.operators.map(o => `<tr><td>${esc(o.operator)}</td><td>${o.volumes}</td><td>${o.units}</td><td>${pct(o.firstPassRate)}</td><td>${fmtSec(o.medianSec)}</td><td>${fmtSec(o.p90Sec)}</td></tr>`).join('') || '<tr><td colspan="6" class="muted">Sem dados no período.</td></tr>'}</table></div>
    <div><h2>Erros de leitura por tipo</h2><table><tr><th>Tipo</th><th>Qtde</th></tr>${d.errorsByType.map(e => `<tr><td>${esc(e.result)}</td><td>${e.n}</td></tr>`).join('') || '<tr><td colspan="2" class="muted">Nenhum.</td></tr>'}</table>
      <h2>Erros por SKU/código</h2><table><tr><th>SKU/código</th><th>Tipo</th><th>Qtde</th></tr>${d.errorsBySku.map(e => `<tr><td class="mono">${esc(e.sku)}</td><td>${esc(e.result)}</td><td>${e.n}</td></tr>`).join('') || '<tr><td colspan="3" class="muted">Nenhum.</td></tr>'}</table></div></div>
    <p class="muted">Erros de leitura são indicadores de processo. Não atribuem automaticamente responsabilidade por reclamações: investigue as evidências no Histórico.</p>`;
}

// ------------------------------------------------------------------ SUPERVISÃO
async function pageSupervisao(main) {
  if (!can('supervisor')) { main.innerHTML = '<div class="banner err">Acesso restrito à supervisão.</div>'; return; }
  const s = await api('/api/supervision');
  const health = await api('/api/health');
  main.innerHTML = `<h1>Supervisão</h1>
    <h2>Exceções</h2><div class="table-wrap"><table><tr><th>#</th><th>Quando</th><th>Pedido</th><th>Vol.</th><th>Loja</th><th>Tipo</th><th>Motivo</th><th>Aberta por</th><th>Situação</th><th></th></tr>
    ${s.exceptions.map(e => `<tr><td>${e.id}</td><td>${fmtDT(e.created_at)}</td><td class="mono">${esc(e.order_number)}</td><td>${e.volume_no}/${e.volume_total}</td><td>${esc(e.shop_name)}</td><td>${esc(e.type)}</td><td>${esc(e.reason)}</td><td>${esc(e.requested_by_name ?? 'sistema')}</td>
      <td>${e.status === 'aberta' ? '<span class="tag err">Aberta</span>' : `<span class="tag ok">Resolvida</span><br><span class="muted">${esc(e.resolution)} — ${esc(e.resolved_by_name)}</span>`}</td>
      <td>${e.status === 'aberta' ? `<button class="btn small" data-ex="${e.id}" data-a="reconferir">Liberar p/ reconferir</button> <button class="btn small danger" data-ex="${e.id}" data-a="bloquear">Manter bloqueado</button>` : ''}</td></tr>`).join('') || '<tr><td colspan="10" class="muted">Nenhuma exceção.</td></tr>'}</table></div>
    <p class="muted">Resolver exceção nunca marca o volume como conferido: ele volta para conferência completa ou fica bloqueado.</p>
    <h2>Conferências ativas</h2><table><tr><th>#</th><th>Início</th><th>Última leitura</th><th>Operador</th><th>Estação</th><th>Pedido</th><th>Progresso</th><th></th></tr>
    ${s.active.map(a => `<tr><td>${a.id}</td><td>${fmtT(a.started_at)}</td><td>${fmtT(a.last_activity_at)}</td><td>${esc(a.operator)}</td><td>${esc(a.station ?? '')}</td><td class="mono">${esc(a.order_number)} (${a.volume_no}/${a.volume_total})</td><td>${a.checked}/${a.expected}</td>
      <td><button class="btn small" data-ab="${a.id}">Interromper</button></td></tr>`).join('') || '<tr><td colspan="8" class="muted">Nenhuma.</td></tr>'}</table>
    <h2>Impressões com falha</h2><table><tr><th>Trabalho</th><th>Quando</th><th>Pedido</th><th>Estação</th><th>Erro</th><th></th></tr>
    ${s.failedPrints.map(f => `<tr><td>#${f.id}</td><td>${fmtDT(f.created_at)}</td><td class="mono">${esc(f.order_number)} (${f.volume_no}/${f.volume_total})</td><td>${esc(f.station ?? '')}</td><td>${esc(f.error ?? '')}</td>
      <td><button class="btn small" data-rt="${f.id}">Tentar de novo</button> <a class="btn small" href="/api/print-jobs/${f.id}/label?print=1" target="_blank">Imprimir pelo navegador</a></td></tr>`).join('') || '<tr><td colspan="6" class="muted">Nenhuma.</td></tr>'}</table>
    ${health.provider === 'simulado' ? `<h2>Simulador da fonte (modo simulado)</h2><div class="card"><p class="muted">Use para testar bloqueios. Nada disso toca pedidos reais.</p><div class="row">
      <input type="text" id="sx" placeholder="ID externo (ex.: EXT-1001)"><button class="btn danger" data-sim="cancelar">Cancelar pedido na fonte</button>
      <input type="number" id="sq" placeholder="nova qtd" style="width:110px"><button class="btn warn" data-sim="alterar_qtd">Alterar qtd linha L1</button></div>
      <div class="row" style="margin-top:8px"><button class="btn" data-sim="${health.sourceOnline ? 'offline' : 'online'}">${health.sourceOnline ? 'Derrubar fonte (offline)' : 'Religar fonte'}</button>
      <button class="btn" data-sim="repor_pedidos_demo">Repor pedidos demo</button><button class="btn" data-sim="gerar_carga">Gerar 50 pedidos de carga</button></div></div>` : ''}`;
  main.querySelectorAll('[data-ex]').forEach(b => b.onclick = async () => {
    const r = await ask(b.dataset.a === 'reconferir' ? 'Liberar volume para nova conferência completa' : 'Manter volume bloqueado fora da expedição', { label: 'Justificativa', okText: 'Confirmar' }); if (!r) return;
    try { await api(`/api/exceptions/${b.dataset.ex}/resolve`, { method: 'POST', body: { action: b.dataset.a, justification: r.text } }); toast('Exceção resolvida.', 'ok'); render(); } catch (e) { toast(e.message, 'err'); }
  });
  main.querySelectorAll('[data-ab]').forEach(b => b.onclick = async () => {
    const r = await ask('Interromper conferência (leituras serão descartadas)', { label: 'Justificativa', okText: 'Interromper' }); if (!r) return;
    try { await api(`/api/checkouts/${b.dataset.ab}/abort`, { method: 'POST', body: { reason: r.text } }); render(); } catch (e) { toast(e.message, 'err'); }
  });
  main.querySelectorAll('[data-rt]').forEach(b => b.onclick = async () => { try { const r = await api(`/api/print-jobs/${b.dataset.rt}/retry`, { method: 'POST' }); if (r.status === 'na_fila') { await completePrint(r); r.status = 'enviado'; } toast(r.status === 'enviado' ? 'Reenviado (sem confirmação física).' : 'Falhou de novo: ' + r.error, r.status === 'enviado' ? 'ok' : 'err'); render(); } catch (e) { toast(e.message, 'err'); } });
  main.querySelectorAll('[data-sim]').forEach(b => b.onclick = async () => {
    try { await api('/api/simulator', { method: 'POST', body: { action: b.dataset.sim, externalId: $('#sx')?.value, qty: Number($('#sq')?.value), lineId: 'L1', count: 50 } }); toast('Simulação aplicada.', 'ok'); pollHealth(); render(); } catch (e) { toast(e.message, 'err'); }
  });
}

// ------------------------------------------------------------------ CONFIGURAÇÕES
const DRIVERS = {
  navegador: ['Janela do app', 'Imprime pela janela do Checkout na impressora padrão do Windows (ou na escolhida neste computador, pelo QZ Tray).'],
  agente_local: ['QZ Tray (direto na impressora)', 'Manda direto para a impressora abaixo pelo QZ Tray, sem janela. Se o QZ Tray estiver fechado, a impressão falha e avisa.'],
  simulado: ['Simulado (não imprime)', 'Só grava a etiqueta em arquivo. Use para testar sem gastar etiqueta.'],
  simulado_falha: ['Teste de falha', 'Toda impressão falha de propósito, para treinar a reimpressão.'],
};
const LAYOUTS_ML = [['vertical', 'Em pé: itens em cima, etiqueta embaixo'], ['combinada', 'Lado a lado: etiqueta + conteúdo'], ['separada', '2 páginas: etiqueta em tamanho real + conteúdo'], ['so_oficial', 'Só a etiqueta de transporte']];
const LAYOUTS_SHOPEE = [['combinada', 'Lado a lado: etiqueta + conteúdo'], ['vertical', 'Em pé: itens em cima, etiqueta embaixo'], ['separada', '2 páginas'], ['so_oficial', 'Só a etiqueta de transporte']];
function stationCard(s, admin) {
  const dis = admin ? '' : 'disabled';
  const opt = (list, cur) => list.map(([v, l]) => `<option value="${v}" ${v === cur ? 'selected' : ''}>${esc(l)}</option>`).join('');
  const ml = ['combinada', 'separada', 'so_oficial'].includes(s.label_layout) ? s.label_layout : 'vertical';
  const mine = state.me?.station?.id === s.id;
  return `<form class="stcard card${s.active ? '' : ' off'}" data-st="${s.id}" onsubmit="return false">
    <div class="st-head"><input type="text" name="name" class="st-name" value="${esc(s.name)}" ${dis} aria-label="Nome da estação">
      ${mine ? '<span class="tag info">este computador</span>' : ''}${s.active ? '' : '<span class="tag neutral">desativada</span>'}</div>
    <div class="st-grid">
      <fieldset><legend>Impressão</legend>
        <label class="f">Como imprime<select name="printerDriver" ${dis}>${opt(Object.entries(DRIVERS).map(([k, v]) => [k, v[0]]), s.printer_driver)}</select></label>
        <p class="st-hint muted">${esc(DRIVERS[s.printer_driver]?.[1] ?? '')}</p>
        <label class="f st-printer" ${s.printer_driver === 'agente_local' ? '' : 'hidden'}>Impressora<input type="text" name="printerName" list="qzprinters" value="${esc(s.printer_name ?? '')}" placeholder="vazio = a escolhida no computador ou a padrão" ${dis}></label>
        <label class="f">Etiqueta interna (sem etiqueta oficial)<select name="labelFormat" ${dis}>${opt([['pdf', 'PDF'], ['zpl', 'ZPL (Zebra)']], s.label_format)}</select></label>
      </fieldset>
      <fieldset><legend>Modelo da etiqueta (10 × 15 cm)</legend>
        <label class="f">${'label_layout_tiktok' in s ? 'Mercado Livre, Amazon e Shein' : 'Mercado Livre e Amazon'}<select name="labelLayout" ${dis}>${opt(LAYOUTS_ML, ml)}</select></label>
        <label class="f">Shopee<select name="labelLayoutShopee" ${dis}>${opt(LAYOUTS_SHOPEE, s.label_layout_shopee ?? 'combinada')}</select></label>
        ${'label_layout_tiktok' in s ? `<label class="f">TikTok Shop<select name="labelLayoutTiktok" ${dis}>${opt(LAYOUTS_ML, s.label_layout_tiktok ?? ml)}</select></label>` : ''}
      </fieldset>
    </div>
    <div class="st-foot">
      <label class="st-check"><input type="checkbox" name="autoFinalize" ${s.auto_finalize ? 'checked' : ''} ${dis}> Finalizar sozinho quando tudo for bipado</label>
      <label class="st-check"><input type="checkbox" name="active" ${s.active ? 'checked' : ''} ${dis}> Estação ativa</label>
      ${admin ? '<button class="btn primary small" data-save>Salvar</button>' : ''}
    </div></form>`;
}
async function pageConfig(main) {
  const stations = await api('/api/stations');
  const admin = can('administrador');
  const users = admin ? await api('/api/users') : [];
  const theme = store.get('theme', 'light');
  main.innerHTML = `<h1>Configurações</h1>
    <div class="card"><b>Este computador</b><div class="row" style="margin-top:8px">
      <label class="f">Tema<select id="th"><option value="auto">Automático</option><option value="light">Claro</option><option value="dark">Escuro</option></select></label>
      <label class="f">Volume dos sons<input type="range" id="vv" min="0" max="1" step="0.1" value="${store.get('volume', 0.7)}"></label>
      <button class="btn" id="ts">Testar sons</button><button class="btn" id="tp">Página de teste de impressão</button></div>
      <div class="row" style="margin-top:12px"><label class="f">Impressora padrão deste computador<select id="printer-choice"><option value="">Impressora padrão do Windows</option></select></label><button class="btn" id="printer-refresh">Buscar impressoras</button><button class="btn" id="printer-test">Imprimir teste (QZ)</button><span id="printer-state" class="muted" role="status">Carregando seleção…</span></div>
      <p class="muted">A impressora selecionada é salva neste computador e recebe as etiquetas em 10×15 cm. Requer o <a href="https://qz.io/download/" target="_blank" rel="noopener">QZ Tray instalado e aberto</a> nesta estação.</p>
      ${state.me.enviaImpressoes ? `<p><label class="row" style="gap:8px"><input type="checkbox" id="receber" ${recebeImpressoes() ? 'checked' : ''}> Imprimir aqui o que outros computadores enviarem para ${state.me.station ? `a ${esc(state.me.station.name)}` : 'a bancada'}</label>
      <span class="muted">Se dois computadores usam a mesma bancada, deixe marcado só no que tem a impressora.</span></p>` : ''}
      <p>Endereço do servidor para as estações: ${(state.lanUrls || []).map(u => `<b class="mono">${esc(u)}</b>`).join(' ou ') || '—'}<br>
      <span class="muted">Para configurar outro PC (atalho + QZ Tray para a impressora), abra nele: ${(() => { const u = ((state.lanUrls || [])[0] || 'http://IP:3000') + '/api/estacao/configurar-estacao.cmd'; return `<a class="mono" href="${esc(u)}"><b>${esc(u)}</b></a>`; })()} e rode o arquivo baixado: ele testa as redes e pergunta qual usar (rede local, Tailscale ou Hamachi). Para trocar depois, rode de novo. Ou leve a pasta <span class="mono">estacao</span> e dê dois cliques em "Configurar estacao".</span></p>
      ${admin ? `<p><button class="btn" id="cfgsrv">⚙ Baixar o configurador do servidor</button>
      <span class="muted">Dá para baixar em qualquer estação, mas é para usar no computador do servidor (em outro PC o arquivo avisa e pede confirmação). Ele libera o Firewall para todas as redes, cria o certificado do QZ Tray, liga o início automático e mostra os endereços das estações. Também fica no Menu Iniciar como "Checkout - Configurar servidor".</span></p>` : ''}</div>
    <h2>Estações e impressoras</h2>${admin ? '' : '<div class="notice">Somente o administrador altera estações.</div>'}
    <p class="muted" style="margin-top:-4px">Cada computador entra numa estação no login. Aqui você define como aquela bancada imprime e qual modelo de etiqueta sai. <a href="#" id="prevlbl">Ver exemplo de etiqueta</a></p>
    <datalist id="qzprinters"></datalist>
    <div class="stcards">${stations.map(s => stationCard(s, admin)).join('')}</div>
    ${admin ? '<div class="row" style="margin-top:10px"><input type="text" id="nst" placeholder="Nome da nova estação"><button class="btn" id="bnst">Adicionar estação</button></div>' : ''}
    ${admin ? `<h2>Usuários</h2><div class="table-wrap"><table><tr><th>Usuário</th><th>Nome</th><th>Perfil</th><th>Ativo</th><th>Lojas liberadas</th><th></th></tr>${users.map(u => `<tr><td class="mono">${esc(u.username)}</td><td>${esc(u.name)}</td><td><select class="urole" data-urole="${u.id}" aria-label="Perfil de ${esc(u.username)}" ${u.id === state.me?.userId ? 'disabled title="Você não pode trocar o seu próprio perfil"' : ''}>${['operador', 'supervisor', 'administrador'].map(r => `<option ${r === u.role ? 'selected' : ''}>${r}</option>`).join('')}</select></td><td>${u.active ? 'sim' : 'não'}</td>
      <td>${u.role === 'administrador' ? '<span class="muted">todas (administrador)</span>' : u.shops.length ? '<div class="ushop-tags">' + u.shops.map(x => { const i = x.indexOf(':'); return `<span class="tag neutral">${esc(x.slice(i + 1))} · ${esc(PLATFORM[x.slice(0, i)] ?? x.slice(0, i))}</span>`; }).join('') + '</div>' : '<span class="muted">todas</span>'}</td>
      <td class="acts uacts">${u.role === 'administrador' ? '' : `<button class="btn small" data-ushops="${u.id}">Escolher lojas</button> `}<button class="btn small" data-upw="${u.id}">Trocar senha</button> ${u.id === state.me?.userId ? '' : `<button class="btn small danger" data-udel="${u.id}">Excluir</button>`}</td></tr>`).join('')}</table></div>
      <p class="muted">Login sem nenhuma loja marcada vê todas. Com lojas marcadas, ele só vê, confere, imprime e emite NF-e dos pedidos dessas lojas. O administrador sempre vê todas.</p>
      <form class="row card" id="uf" style="margin-top:8px"><input type="text" id="uu" placeholder="usuário" required><input type="text" id="un" placeholder="nome"><select id="ur"><option>operador</option><option>supervisor</option><option>administrador</option></select>
      <input type="password" id="up" placeholder="senha (vazio = manter)" autocomplete="new-password"><label class="row"><input type="checkbox" id="ua" checked> ativo</label><button class="btn primary">Salvar usuário</button></form>` : ''}`;
  $('#th').value = theme;
  const printerSelect = $('#printer-choice');
  const savedPrinter = localStorage.getItem(PRINTER_KEY) || '';
  if (savedPrinter) printerSelect.add(new Option(savedPrinter, savedPrinter));
  printerSelect.value = savedPrinter;
  $('#printer-state').textContent = savedPrinter ? `Selecionada: ${savedPrinter}` : 'Usando a impressora padrão definida no Windows.';
  printerSelect.onchange = () => {
    if (printerSelect.value) localStorage.setItem(PRINTER_KEY, printerSelect.value); else localStorage.removeItem(PRINTER_KEY);
    $('#printer-state').textContent = printerSelect.value ? `Selecionada: ${printerSelect.value}` : 'Usando a impressora padrão definida no Windows.';
  };
  if ($('#receber')) $('#receber').onchange = e => { store.set('receberImpressoes', e.target.checked); toast(e.target.checked ? 'Este computador imprime o que outros enviarem para esta bancada.' : 'Este computador não recebe mais impressões de outros.', 'ok'); };
  $('#printer-test').onclick = async () => {
    const btn = $('#printer-test'), status = $('#printer-state'); btn.disabled = true; status.textContent = 'Mandando etiqueta de teste…';
    try { const used = await qzTestPrint(); status.textContent = `Teste enviado para "${used}". Se não saiu papel, veja a fila dessa impressora no Windows.`; }
    catch (e) { status.textContent = `Teste falhou: ${e.message || e}`; }
    finally { btn.disabled = false; }
  };
  $('#printer-refresh').onclick = async () => {
    const btn = $('#printer-refresh'), status = $('#printer-state'); btn.disabled = true; status.textContent = 'Conectando ao serviço de impressão…';
    try {
      await qzConnect();
      const [printers, defaultPrinter] = await Promise.all([qz.printers.find(), qz.printers.getDefault()]);
      const current = localStorage.getItem(PRINTER_KEY) || '';
      printerSelect.replaceChildren(new Option(`Padrão do Windows${defaultPrinter ? ` — ${defaultPrinter}` : ''}`, ''));
      for (const name of printers) printerSelect.add(new Option(name, name));
      $('#qzprinters').replaceChildren(...printers.map(n => new Option(n, n)));
      printerSelect.value = printers.includes(current) ? current : '';
      if (current && !printers.includes(current)) localStorage.removeItem(PRINTER_KEY);
      status.textContent = `${printers.length} impressora(s) encontrada(s). Escolha uma na lista.`;
    } catch (e) { status.textContent = `QZ Tray indisponível: ${e.message || e}`; }
    finally { btn.disabled = false; }
  };
  $('#th').onchange = e => { store.set('theme', e.target.value); applyTheme(); };
  $('#vv').oninput = e => store.set('volume', Number(e.target.value));
  $('#cfgsrv')?.addEventListener('click', async () => {
    // baixa pelo fetch para mostrar o motivo quando falha (servidor sem reiniciar, aberto numa estação…)
    try {
      const r = await fetch('/api/servidor/configurar-servidor.cmd', { credentials: 'same-origin' });
      if (!r.ok) {
        const j = await r.json().catch(() => ({}));
        return toast(j.error === 'ROTA' ? 'O servidor ainda está com a versão antiga: reinicie o Checkout e tente de novo.' : (j.message || `Erro ${r.status}`), 'err');
      }
      const a = document.createElement('a'); a.href = URL.createObjectURL(await r.blob()); a.download = 'Configurar-servidor.cmd';
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      toast('Baixado. Abra o Configurar-servidor.cmd (Downloads) com dois cliques.', 'ok');
    } catch (e) { toast(e.message, 'err'); }
  });
  $('#ts').onclick = () => { sound.ok(); setTimeout(sound.err, 400); setTimeout(sound.done, 1200); };
  if ($('#prevlbl')) $('#prevlbl').onclick = async e => { e.preventDefault(); const h = await api('/api/history'); const id = h.find(x => x.print_status && x.print_status !== 'nenhum'); toast(id ? 'Abrindo a última etiqueta do histórico…' : 'Imprima uma etiqueta pela página de Pedidos para ver o modelo.', 'info'); if (id) { const d = await api('/api/history/' + id.id); const j = d.prints.at(-1); if (j) window.open(`/api/print-jobs/${j.id}/label`, '_blank'); } };
  $('#tp').onclick = () => { const w = window.open('', '_blank'); if (w) { w.document.write('<title>Teste</title><div style="border:2px solid #000;width:90mm;height:140mm;font:20px Arial;padding:10px">TESTE DE IMPRESSÃO<br>Checkout<br>' + new Date().toLocaleString('pt-BR') + '</div>'); w.print(); } };
  if (!admin) return;
  main.querySelectorAll('.stcard [name=printerDriver]').forEach(sel => sel.onchange = () => { const c = sel.closest('.stcard'); c.querySelector('.st-hint').textContent = DRIVERS[sel.value]?.[1] ?? ''; c.querySelector('.st-printer').hidden = sel.value !== 'agente_local'; });
  main.querySelectorAll('[data-save]').forEach(b => b.onclick = async () => {
    const tr = b.closest('[data-st]'); const g = n => tr.querySelector(`[name=${n}]`);
    try { await api('/api/stations', { method: 'POST', body: { id: Number(tr.dataset.st), name: g('name').value, printerDriver: g('printerDriver').value, printerName: g('printerName').value, labelFormat: g('labelFormat').value, labelSize: '100x150', labelOrientation: 'retrato', labelLayout: g('labelLayout').value, labelLayoutShopee: g('labelLayoutShopee').value, labelLayoutTiktok: g('labelLayoutTiktok')?.value, autoFinalize: g('autoFinalize').checked, active: g('active').checked } }); toast('Estação salva. Operadores dessa estação devem entrar de novo para aplicar.', 'ok'); } catch (e) { toast(e.message, 'err'); }
  });
  $('#bnst').onclick = async () => { try { await api('/api/stations', { method: 'POST', body: { name: $('#nst').value } }); render(); } catch (e) { toast(e.message, 'err'); } };
  main.querySelectorAll('[data-ushops]').forEach(b => b.onclick = async () => {
    const u = users.find(x => String(x.id) === b.dataset.ushops);
    const { shops } = await api('/api/orders/counts');
    const sel = new Set(u.shops); const grupos = [...new Set(shops.map(x => x.platform))];
    const r = await modal(`<h3>Lojas liberadas para ${esc(u.name)}</h3><p class="muted">Nenhuma marcada = vê todas as lojas.</p>
      <div class="ushops">${grupos.map(g => `<div class="msel-g"><b>${esc(PLATFORM[g] ?? g)}</b>${shops.filter(x => x.platform === g).map(x => { const v = `${x.platform}:${x.name}`; return `<label><input type="checkbox" value="${esc(v)}" ${sel.has(v) ? 'checked' : ''}> ${esc(x.name)}</label>`; }).join('')}</div>`).join('')}</div>
      <div class="row" style="margin-top:14px;justify-content:flex-end"><button type="button" class="btn" data-close>Cancelar</button><button class="btn primary" id="us-ok">Salvar lojas</button></div>`,
      { onOpen: (root, close) => { $('#us-ok', root).onclick = () => close([...[...root.querySelectorAll('.ushops input:checked')].map(x => x.value), ...u.shops.filter(v => !shops.some(x => `${x.platform}:${x.name}` === v))]); } });
    if (!r) return;
    try { await api('/api/users', { method: 'POST', body: { username: u.username, name: u.name, role: u.role, active: !!u.active, shops: r } }); toast(r.length ? `${u.name}: ${r.length} loja(s) liberada(s).` : `${u.name}: vê todas as lojas.`, 'ok'); render(); } catch (e) { toast(e.message, 'err'); }
  });
  main.querySelectorAll('[data-urole]').forEach(sel => sel.onchange = async () => {
    const u = users.find(x => String(x.id) === sel.dataset.urole), novo = sel.value;
    const ok = await modal(`<h3>Trocar o perfil de ${esc(u.name)}?</h3>
      <p>De <b>${esc(u.role)}</b> para <b>${esc(novo)}</b>. Vale na hora, inclusive nas estações onde ${esc(u.name)} já está logado.</p>
      <div class="row" style="margin-top:14px;justify-content:flex-end"><button type="button" class="btn" data-close>Cancelar</button><button class="btn primary" id="role-ok">Trocar perfil</button></div>`,
      { onOpen: (root, close) => { $('#role-ok', root).onclick = () => close(true); } });
    if (!ok) { sel.value = u.role; return; }
    try { await api('/api/users', { method: 'POST', body: { username: u.username, name: u.name, role: novo, active: !!u.active } }); toast(`${u.name} agora é ${novo}.`, 'ok'); render(); }
    catch (e) { sel.value = u.role; toast(e.message, 'err'); }
  });
  main.querySelectorAll('[data-upw]').forEach(b => b.onclick = async () => {
    const u = users.find(x => String(x.id) === b.dataset.upw);
    const pw = await modal(`<h3>Trocar senha de ${esc(u.name)}</h3><form id="pwf">
      <label class="f">Nova senha<input type="password" id="pw1" autocomplete="new-password" required minlength="6"></label>
      <label class="f">Repita a nova senha<input type="password" id="pw2" autocomplete="new-password" required minlength="6"></label>
      <p class="muted" id="pwmsg">Mínimo de 6 caracteres. ${esc(u.name)} terá que entrar de novo nas outras estações.</p>
      <div class="row" style="margin-top:14px;justify-content:flex-end"><button type="button" class="btn" data-close>Cancelar</button><button class="btn primary">Salvar senha</button></div></form>`,
      { onOpen: (root, close) => { $('#pw1', root).focus(); $('#pwf', root).onsubmit = e => { e.preventDefault(); const a = $('#pw1', root).value, c = $('#pw2', root).value;
        if (a.length < 6) { $('#pwmsg', root).textContent = 'A senha precisa ter pelo menos 6 caracteres.'; return; }
        if (a !== c) { $('#pwmsg', root).textContent = 'As duas senhas não são iguais.'; return; }
        close(a); }; } });
    if (!pw) return;
    try { await api(`/api/users/${u.id}/password`, { method: 'POST', body: { password: pw } }); toast(`Senha de ${u.name} alterada.`, 'ok'); } catch (e) { toast(e.message, 'err'); }
  });
  main.querySelectorAll('[data-udel]').forEach(b => b.onclick = async () => {
    const u = users.find(x => String(x.id) === b.dataset.udel);
    const ok = await modal(`<h3>Excluir o login ${esc(u.username)}?</h3>
      <p>${esc(u.name)} não vai mais conseguir entrar e o login some desta lista. As conferências que essa pessoa já fez continuam no histórico com o nome dela.</p>
      <div class="row" style="margin-top:14px;justify-content:flex-end"><button type="button" class="btn" data-close>Cancelar</button><button class="btn danger" id="del-ok">Excluir login</button></div>`,
      { onOpen: (root, close) => { $('#del-ok', root).onclick = () => close(true); } });
    if (!ok) return;
    try { await api(`/api/users/${u.id}`, { method: 'DELETE' }); toast(`Login ${u.username} excluído.`, 'ok'); render(); } catch (e) { toast(e.message, 'err'); }
  });
  $('#uf').onsubmit = async e => { e.preventDefault(); try { await api('/api/users', { method: 'POST', body: { username: $('#uu').value, name: $('#un').value, role: $('#ur').value, password: $('#up').value || undefined, active: $('#ua').checked } }); toast('Usuário salvo.', 'ok'); render(); } catch (er) { toast(er.message, 'err'); } };
}

function applyTheme() {
  if (!store.get('themeV2', false)) { if (store.get('theme', 'light') === 'auto') store.set('theme', 'light'); store.set('themeV2', true); } // padrão passou a ser o modo claro
  const t = store.get('theme', 'light'); if (t === 'auto') document.documentElement.removeAttribute('data-theme'); else document.documentElement.setAttribute('data-theme', t); }

async function pageConexoes(main) {
  if (!can('administrador')) { main.innerHTML = '<div class="banner err">Acesso restrito ao administrador.</div>'; return; }
  const c = await api('/api/connections');
  const CH = { mercadolivre: 'Mercado Livre', shopee: 'Shopee', amazon: 'Amazon', tiktok: 'TikTok Shop', shein: 'Shein' };
  main.innerHTML = `<h1>Conexões com marketplaces</h1>
    <div class="grid2">
      <div class="card"><b>Modo do sistema</b><p>${c.mode === 'marketplaces' ? '<span class="tag ok">PEDIDOS REAIS</span> lendo Mercado Livre, Shopee e Amazon (somente leitura; etiqueta oficial só onde estiver ligada).' : '<span class="tag info">DEMONSTRAÇÃO</span> dados fictícios para treinar a equipe.'}</p>
        <p class="muted">Cada modo tem banco, usuários e histórico próprios.</p>
        <button class="btn ${c.mode === 'marketplaces' ? '' : 'primary'}" id="bm">${c.mode === 'marketplaces' ? 'Voltar para demonstração' : 'Usar pedidos reais'}</button></div>
      <div class="card"><b>Responsável pelos tokens (Mercado Livre, Shopee e TikTok)</b>
        <p>${c.owner ? '<span class="tag ok">Checkout responsável</span> O Checkout renova os tokens. Os conectores externos dependem deste sistema ligado.' : '<span class="tag warn">Ainda não configurado</span> Os conectores externos renovam os tokens. Ative a responsabilidade aqui antes de conectar novas contas.'}</p>
        ${c.connectors.map(t => `<div>${CH[t.channel]}: ${t.found ? (t.usesCheckout ? '<span class="tag ok">usa o Checkout</span>' : '<span class="tag neutral">renova sozinho</span>') : '<span class="tag neutral">conector não encontrado</span>'} <span class="muted mono">${esc(t.dir)}</span></div>`).join('')}
        ${c.tiktokConnector ? `<div>TikTok Shop: ${!c.tiktokConnector.found ? '<span class="tag neutral">conector não encontrado</span>' : c.tiktokOwned && c.tiktokConnector.usesCheckout ? '<span class="tag ok">usa o Checkout</span>' : '<span class="tag neutral">renova sozinho</span>'} <span class="muted mono">${esc(c.tiktokConnector.dir)}</span></div>` : ''}
        <div class="row" style="margin-top:10px">${c.owner ? '<button class="btn" id="bu">Devolver tokens aos conectores</button>' : '<button class="btn primary" id="bo">Assumir os tokens agora</button>'}
          ${c.tiktokConnector?.found ? (c.tiktokOwned ? '<button class="btn" id="tiktok-release2">Devolver token TikTok ao conector</button>' : (c.owner ? '<button class="btn primary" id="tiktok-assume2">Assumir tokens TikTok</button>' : '')) : ''}</div>
        <p class="muted" style="font-size:.85rem">Faz backup automático dos arquivos dos conectores antes de alterar. Outro aplicativo do Mercado Livre usado pelo escritório não é afetado.</p></div>
    </div>
    <h2>Contas</h2><div class="table-wrap"><table><thead><tr><th>Canal</th><th>Conta</th><th>Token válido até</th><th>Sincronizar pedidos</th><th>Etiqueta oficial</th><th>Último erro</th><th></th></tr></thead><tbody>
      ${c.accounts.filter(a => !a.disconnectedAt).map(a => `<tr><td><span class="chan ${a.channel === 'mercadolivre' ? 'mercado' : a.channel}">${CH[a.channel]}</span></td><td><b>${esc(a.name)}</b><br><span class="muted mono">${esc(a.externalId)}</span></td>
        <td>${a.channel === 'amazon' || (a.channel === 'tiktok' && !c.tiktokOwned) ? '<span class="muted">pelo conector (sem conflito)</span>' : a.channel === 'shein' ? 'Não expira' : a.tokenValidUntil ? fmtDT(a.tokenValidUntil) : '—'}</td>
        <td>${a.channel === 'tiktok' && !c.tiktokOwned ? '<span class="muted">ainda não</span>' : `<label class="row"><input type="checkbox" data-sync="${a.id}" ${a.syncEnabled ? 'checked' : ''}> ${a.syncEnabled ? 'sim' : 'não'}</label>`}</td>
        <td>${a.channel === 'amazon' || (a.channel === 'tiktok' && !c.tiktokOwned) ? '<span class="muted">ainda não</span>' : `<label class="row"><input type="checkbox" data-lbl="${a.id}" ${a.labelsEnabled ? 'checked' : ''}> ${a.labelsEnabled ? '<span class="tag warn">LIGADA</span>' : 'desligada (interna simulada)'}</label>`}</td>
        <td class="err-text" style="font-size:.85rem">${esc(a.lastError ?? '')}</td><td><button class="btn small" data-test="${a.id}">Testar</button></td></tr>`).join('') || '<tr><td colspan="7" class="muted">Nenhuma conta. Clique em "Assumir os tokens agora" para importar as contas dos conectores.</td></tr>'}
      <tr><td><span class="chan tiktok">TikTok Shop</span></td><td colspan="5" class="muted">${esc(c.tiktok)}</td><td class="row">${c.tiktokOwned ? '<button class="btn small primary" id="tiktok-connect">Conectar conta TikTok</button> <button class="btn small" id="tiktok-release">Devolver ao conector</button>' : '<button class="btn small primary" id="tiktok-assume">Assumir tokens TikTok</button>'}</td></tr></tbody></table></div>
    <div class="notice" style="margin-top:12px"><b>Etiqueta oficial:</b> ao baixar a etiqueta, o Mercado Livre marca o envio como "impresso". Na Shopee, se o pedido ainda não foi organizado, o Checkout <b>organiza o envio como coleta</b> (endereço de coleta da loja, horário recomendado) antes de baixar a etiqueta. No TikTok Shop é igual: o Checkout <b>organiza a coleta</b> (primeiro horário disponível; sem coleta, entrega no ponto) e baixa a etiqueta 10x15. Na Shein, baixar a etiqueta passa o pedido para <b>Aguardando coleta</b>, e ela só sai depois que a NF-e chega à Shein e o CT-e é emitido. <b>Durante o piloto, não ligue etiqueta oficial numa loja que o UpSeller ainda está imprimindo</b>, para não processar o mesmo pedido nos dois sistemas.</div>
    ${blingCard(c.bling)}
    <h2>Última sincronização</h2><p>${c.lastSync ? `${fmtDT(c.lastSync.started_at)} — ${esc(c.lastSync.status)} · ${c.lastSync.imported} novos · ${c.lastSync.updated} atualizados ${c.lastSync.partial_errors ? `<br><span class="err-text">${esc(c.lastSync.partial_errors)}</span>` : ''}${c.lastSync.error ? `<br><span class="err-text">${esc(c.lastSync.error)}</span>` : ''}` : '—'}</p>
    <h2>Pedidos de token (últimos)</h2><table><tr><th>Quando</th><th>Canal/conta</th><th>Quem pediu</th><th>Ação</th><th>Resultado</th></tr>
      ${c.log.map(l => `<tr><td>${fmtDT(l.at)}</td><td>${esc(l.channel ?? '')} ${esc(l.account ?? '')}</td><td>${esc(l.client)}</td><td>${esc(l.action)}</td><td>${l.ok ? '<span class="tag ok">ok</span>' : `<span class="tag err">erro</span> ${esc(l.error ?? '')}`}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">—</td></tr>'}</table>`;
  $('#bm').onclick = async () => {
    const to = c.mode === 'marketplaces' ? 'demo' : 'marketplaces';
    if (!confirm(to === 'marketplaces' ? 'Trocar para PEDIDOS REAIS? (somente leitura; cada modo tem seus próprios usuários — entre de novo)' : 'Voltar para DEMONSTRAÇÃO?')) return;
    try { await api('/api/mode', { method: 'POST', body: { mode: to } }); toast('Modo trocado. Entre de novo.', 'ok'); state.me = null; setTimeout(() => go('/login'), 1200); } catch (e) { toast(e.message, 'err'); }
  };
  if ($('#bo')) $('#bo').onclick = async () => {
    const r = await ask('Assumir os tokens do Mercado Livre e da Shopee? Os conectores externos passarão a depender deste sistema ligado.', { label: 'Digite ASSUMIR TOKENS', okText: 'Assumir' }); if (!r) return;
    try { const x = await api('/api/connections/owner', { method: 'POST', body: { confirm: r.text } }); modal(`<h3>Feito</h3><ul>${x.report.map(l => `<li>${esc(l)}</li>`).join('')}</ul><div class="row" style="justify-content:flex-end"><button class="btn primary" data-close>OK</button></div>`); render(); } catch (e) { toast(e.message, 'err'); }
  };
  if ($('#bu')) $('#bu').onclick = async () => {
    const r = await ask('Devolver os tokens aos conectores externos? Eles voltarão a renovar sozinhos e o Checkout deixará de ler Mercado Livre e Shopee.', { label: 'Digite DEVOLVER TOKENS', okText: 'Devolver' }); if (!r) return;
    try { const x = await api('/api/connections/owner/undo', { method: 'POST', body: { confirm: r.text } }); modal(`<h3>Feito</h3><ul>${x.report.map(l => `<li>${esc(l)}</li>`).join('')}</ul><div class="row" style="justify-content:flex-end"><button class="btn primary" data-close>OK</button></div>`); render(); } catch (e) { toast(e.message, 'err'); }
  };
  main.querySelectorAll('[data-sync]').forEach(cb => cb.onchange = async () => { try { await api(`/api/connections/accounts/${cb.dataset.sync}`, { method: 'POST', body: { syncEnabled: cb.checked } }); render(); } catch (e) { toast(e.message, 'err'); render(); } });
  main.querySelectorAll('[data-lbl]').forEach(cb => cb.onchange = async () => {
    let confirmText;
    if (cb.checked) { const r = await ask('Ligar ETIQUETA OFICIAL nesta conta? O marketplace registra a impressão.', { label: 'Digite LIGAR ETIQUETAS', okText: 'Ligar' }); if (!r) { cb.checked = false; return; } confirmText = r.text; }
    try { await api(`/api/connections/accounts/${cb.dataset.lbl}`, { method: 'POST', body: { labelsEnabled: cb.checked, confirm: confirmText } }); render(); } catch (e) { toast(e.message, 'err'); render(); }
  });
  bindTikTok(); bindBling(main, c.bling);
  main.querySelectorAll('[data-test]').forEach(b => b.onclick = async () => { try { const r = await api(`/api/connections/test/${b.dataset.test}`, { method: 'POST' }); toast(r.validUntil ? `Token OK até ${fmtDT(r.validUntil)}` : r.info, 'ok'); render(); } catch (e) { toast(e.message, 'err'); } });
}

// ------------------------------------------------------------------ NOTAS FISCAIS (NF-e SEFAZ direto)
const AMB = a => a === 1 ? '<span class="tag err">PRODUÇÃO</span>' : '<span class="tag info">Homologação (teste)</span>';
/** Etapa Organizando envios: em que ponto o pedido está. */
const ORG_TAG = r => {
  if (!r.organizando) return '';
  const [st, ...d] = String(r.nota_entrega ?? '').split('|'); const motivo = t => t ? `<span class="muted small" style="max-width:220px;white-space:normal">${esc(t.slice(0, 200))}</span>` : '';
  if (st === 'erro') return '<span class="tag err">Nota não aceita</span>' + motivo(d.join('|'));
  if (!st) return '<span class="tag err">Nota não enviada ao marketplace</span>';
  if (st !== 'enviado') return '<span class="tag warn">Nota indo para o marketplace</span>';
  return r.organizar_erro ? '<span class="tag err">Envio não organizado</span>' + motivo(r.organizar_erro) : '<span class="tag warn">Organizando envio</span>';
};
const NFE_TAG = d => !d ? '' : d.status === 'autorizada' ? `<span class="tag ok" title="${esc(d.chave ?? '')}">NF-e ${d.numero}${d.ambiente === 2 ? ' (teste)' : ''}</span>`
  : d.status === 'processando' ? '<span class="tag warn">NF-e processando</span>' : d.status === 'cancelada' ? '<span class="tag neutral">NF-e cancelada</span>'
  : `<span class="tag err" title="${esc(d.motivo ?? '')}">NF-e ${d.status}</span>`;
const fileB64 = f => new Promise((ok, no) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(',')[1]); r.onerror = no; r.readAsDataURL(f); });
const brl = n => Number(n ?? 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

const NFE_ENVIO = { pendente: 'Envio pendente', enviando: 'Enviando', enviado: 'Envio confirmado', processando: 'Aguardando confirmação', erro: 'Falha no envio' };
function fiscalEnvioToast(envio) {
  const mensagem = NFE_ENVIO[envio.status] ?? 'Envio ao marketplace';
  toast(mensagem + (envio.detail ? ' · ' + envio.detail : ''), envio.status === 'enviado' ? 'ok' : envio.status === 'erro' ? 'err' : 'warn');
}

/** Emissão em massa (Pedidos → 🧾 Emitir NF-e): confere cada pedido marcado, mostra a lista e só emite depois do OK.
 *  Usa as mesmas rotas da nota avulsa e considera o percentual configurado para cada loja. */
async function nfeEmMassa(pedidos) {
  let parar = false, emitindo = false, mudou = false;
  await modal(`<h3>Emitir NF-e em massa</h3><p id="nm-st" aria-live="polite"></p>
    <div class="table-wrap nm-lista"><table><thead><tr><th>Pedido</th><th>Venda</th><th>Nota</th><th>Situação</th></tr></thead><tbody>
      ${pedidos.map(r => `<tr data-nm="${r.order_id}"><td><b class="mono">${esc(r.order_number)}</b><br><span class="muted">${esc(PLATFORM[r.platform] ?? r.platform)} ${esc(r.shop_name)}</span></td><td>—</td><td>—</td><td class="muted">Na fila</td></tr>`).join('')}
    </tbody></table></div>
    <div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn" id="nm-x">Cancelar</button><button class="btn danger" id="nm-ok" disabled>Conferindo…</button></div>`, { onOpen: (root, close) => {
    const st = $('#nm-st', root), ok = $('#nm-ok', root), x = $('#nm-x', root);
    const linha = (r, texto, tipo, p) => { const td = root.querySelector(`[data-nm="${r.order_id}"]`)?.children; if (!td) return;
      if (p) { td[1].textContent = p.manual ? '—' : brl(p.pago); td[2].textContent = brl(p.vNF); }
      td[3].className = ''; td[3].innerHTML = tipo ? `<span class="tag ${tipo}">${esc(texto[0])}</span>${texto[1] ? `<div class="small muted">${esc(texto[1])}</div>` : ''}` : esc(texto[0]); };
    const fechado = () => !document.body.contains(ok);
    x.onclick = () => { if (emitindo) { parar = true; x.disabled = true; x.textContent = 'Parando…'; } else close(null); };
    const prontos = []; let feitos = 0;
    const conferir = async r => {
      if (['autorizada', 'processando'].includes(r.nfe?.status) && r.nfe.ambiente !== 2) return linha(r, [`Já tem a NF-e ${r.nfe.numero}`], 'neutral');
      linha(r, ['Conferindo…']);
      try {
        const p = await api(`/api/orders/${r.order_id}/nfe/preview`);
        if (!p.ok) return linha(r, ['Bloqueada', p.problems.join(' ')], 'err', p);
        if (!p.podeTransmitir) return linha(r, ['Bloqueada', 'Só no modo Pedidos reais.'], 'err', p);
        prontos.push([r, p]); linha(r, ['Pronta', p.ambiente === 1 ? '' : 'Nota de teste (homologação)'], 'ok', p);
      } catch (e) { linha(r, ['Não conferida', e.message], 'err'); }
    };
    const fila = [...pedidos];
    // 2 por vez: cada prévia consulta a loja e o Bling, que limitam consultas por segundo
    const puxar = async () => { while (fila.length && !fechado()) { await conferir(fila.shift()); if (!fechado()) st.textContent = `Conferindo ${++feitos} de ${pedidos.length}…`; } };
    st.textContent = `Conferindo ${pedidos.length} pedido(s)…`;
    Promise.all([puxar(), puxar()]).then(() => {
      if (fechado()) return;
      const fora = pedidos.length - prontos.length, soma = prontos.reduce((s, [, p]) => s + p.vNF, 0);
      st.innerHTML = prontos.length ? `<b>${prontos.length} nota(s) prontas</b>, somando ${brl(soma)}.${fora ? ` ${fora} pedido(s) ficam de fora; o motivo está na lista.` : ''}` : 'Nenhum destes pedidos pode ser emitido agora. O motivo está na lista.';
      ok.textContent = prontos.length ? `Emitir ${prontos.length} nota(s)` : 'Emitir'; ok.disabled = !prontos.length;
    });
    ok.onclick = async () => {
      emitindo = true; ok.disabled = true; x.textContent = 'Parar'; let certas = 0, erros = 0, seguidos = 0, n = 0;
      for (const [r, p] of prontos) {
        if (parar || seguidos >= 3 || fechado()) break;
        st.textContent = `Emitindo ${++n} de ${prontos.length}…`; linha(r, ['Emitindo…']); mudou = true;
        try {
          const res = await api(`/api/orders/${r.order_id}/nfe`, { method: 'POST', body: { ambiente: p.ambiente, revision: p.revision, totalCentavos: Math.round(p.vNF * 100), enviarMarketplace: p.ambiente === 1 && !!p.marketplace } });
          const d = res.doc, envio = res.envio ? `${NFE_ENVIO[res.envio.status] ?? ''}${res.envio.detail ? ': ' + res.envio.detail : ''}` : '';
          if (d.status === 'autorizada') { certas++; seguidos = 0; linha(r, [`NF-e ${d.numero} autorizada`, envio], res.envio?.status === 'erro' ? 'warn' : 'ok'); }
          else { erros++; seguidos++; linha(r, [`NF-e ${d.numero}: ${d.status}`, d.motivo ?? ''], d.status === 'processando' ? 'warn' : 'err'); }
        } catch (e) { erros++; seguidos++; linha(r, ['Falhou', e.message], 'err'); }
      }
      emitindo = false; if (fechado()) return render();
      const resta = prontos.length - n;
      st.innerHTML = `<b>${certas} nota(s) autorizada(s)</b>${erros ? `, ${erros} com problema` : ''}${resta ? `, ${resta} não emitida(s)` : ''}.${seguidos >= 3 && resta ? ' Parei depois de 3 falhas seguidas.' : ''}`;
      ok.remove(); x.disabled = false; x.textContent = 'Fechar';
    };
  } });
  parar = true; // fechou com Esc no meio: termina a nota em andamento e para
  if (mudou && !emitindo) render();
}

async function nfeModal(orderId, doc) {
  if (doc && ['autorizada', 'processando'].includes(doc.status)) {
    const envio = doc.marketplace;
    const podeEnviar = envio && ['pendente', 'erro'].includes(envio.status);
    const podeConsultar = envio && ['enviando', 'processando', 'erro'].includes(envio.status);
    const v = await modal(`<h3>NF-e ${doc.numero} — série ${doc.serie}</h3>
      <p>${AMB(doc.ambiente)} ${NFE_TAG(doc)}</p>
      <p class="mono" style="word-break:break-all">${esc(doc.chave ?? '')}</p>
      ${doc.protocolo ? `<p>Protocolo <b class="mono">${esc(doc.protocolo)}</b> · ${brl(doc.valor)}</p>` : ''}
      ${doc.motivo ? `<p class="muted">${esc(doc.motivo)}</p>` : ''}
      ${envio ? `<div class="notice"><b>${esc(PLATFORM[envio.platform])} · ${esc(NFE_ENVIO[envio.status])}</b>${envio.detail ? `<p>${esc(envio.detail)}</p>` : ''}</div>` : ''}
      <div class="row" style="justify-content:flex-end;margin-top:14px">
        <button class="btn" data-close>Fechar</button>
        ${doc.status === 'processando' ? '<button class="btn primary" id="nc">Consultar na SEFAZ</button>' : ''}
        ${doc.status === 'autorizada' ? '<a class="btn" href="/api/nfe/' + doc.id + '/xml">Baixar XML</a><a class="btn primary" target="_blank" href="/api/nfe/' + doc.id + '/danfe">Abrir DANFE</a>' : ''}
        ${podeEnviar ? '<button class="btn primary" id="nfe-enviar">Enviar ao marketplace</button>' : ''}
        ${podeConsultar ? '<button class="btn" id="nfe-consultar-envio">Consultar envio</button>' : ''}
        ${doc.status === 'autorizada' && can('administrador') ? '<button class="btn danger" id="nx">Cancelar nota</button>' : ''}
      </div>`, { onOpen: (root, close) => {
        if ($('#nc', root)) $('#nc', root).onclick = () => close('consultar');
        if ($('#nx', root)) $('#nx', root).onclick = () => close('cancelar');
        if ($('#nfe-enviar', root)) $('#nfe-enviar', root).onclick = () => close('enviar-marketplace');
        if ($('#nfe-consultar-envio', root)) $('#nfe-consultar-envio', root).onclick = () => close('consultar-marketplace');
      } });
    try {
      if (v === 'consultar') { const d = await api(`/api/nfe/${doc.id}/consultar`, { method: 'POST' }); if (d.envio) fiscalEnvioToast(d.envio); else toast(`NF-e ${d.numero}: ${d.status}${d.motivo ? ' — ' + d.motivo : ''}`, d.status === 'autorizada' ? 'ok' : 'warn'); render(); }
      if (v === 'enviar-marketplace' || v === 'consultar-marketplace') {
        const envio = await api(`/api/nfe/${doc.id}/marketplace`, { method: 'POST', body: { consultar: v === 'consultar-marketplace' } });
        fiscalEnvioToast(envio);
        render();
      }
      if (v === 'cancelar') {
        const r = await ask(`Cancelar a NF-e ${doc.numero}?`, { label: 'Justificativa (mínimo 15 caracteres)', okText: 'Cancelar nota' });
        if (r?.text) { await api(`/api/nfe/${doc.id}/cancelar`, { method: 'POST', body: { justificativa: r.text } }); toast('NF-e cancelada.', 'ok'); render(); }
      }
    } catch (e) { toast(e.message, 'err'); }
    return;
  }
  let p;
  try { p = await api(`/api/orders/${orderId}/nfe/preview`); } catch (e) { return toast(e.message, 'err'); }
  const go = await modal(`<h3>Emitir NF-e</h3>
    <p>${AMB(p.ambiente)} <b>${esc(p.emitente)}</b> <span class="muted mono">${esc(p.cnpj)}</span>${p.destino ? ` → ${esc(p.destino)}` : ''}</p>
    ${doc && doc.status !== 'autorizada' ? `<div class="notice">Última tentativa: ${esc(doc.status)} ${doc.cstat ? '(' + esc(doc.cstat) + ')' : ''} — ${esc(doc.motivo ?? '')}</div>` : ''}
    <div class="table-wrap"><table><thead><tr><th>Item</th><th>NCM</th><th>Qtd</th><th>Unitário</th><th>Total</th></tr></thead><tbody>
      ${p.itens.map(i => `<tr><td>${esc(i.name)}<br><span class="muted mono">${esc(i.sku ?? i.commercialSku)}${i.kit ? ` · do kit ${esc(i.kit)}` : ''}</span></td><td class="mono">${esc(i.ncm ?? '—')}</td><td>${i.qty}</td><td>${brl(i.unitPrice)}</td><td>${brl(i.qty * i.unitPrice)}</td></tr>`).join('')}
    </tbody></table></div>
    <p>${p.percentualBps == null ? '' : `Percentual aplicado ${Number(p.percentualBps / 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}% · `}Frete ${brl(p.frete)} · Desconto ${brl(p.desconto)} · <b>Valor da nota ${brl(p.vNF)}</b> <span class="muted">${p.manual ? '' : `(pago no marketplace: ${brl(p.pago)})`}</span></p>
    ${p.problems.length ? `<div class="banner err" style="font-size:1rem;align-items:flex-start"><span class="ic">✖</span><div><b>Nota bloqueada:</b><ul style="margin:6px 0 0;padding-left:18px">${p.problems.map(x => `<li>${esc(x)}</li>`).join('')}</ul></div></div>` : ''}
    ${p.warnings.length ? `<div class="notice">${p.warnings.map(esc).join('<br>')}</div>` : ''}
    ${p.podeTransmitir ? '' : '<p class="muted">A transmissão para a SEFAZ está disponível no modo Pedidos reais.</p>'}
    <div class="row" style="justify-content:flex-end;margin-top:14px"><button class="btn" data-close>Fechar</button>
      <button class="btn ${p.ambiente === 1 ? 'danger' : 'primary'}" id="ne" ${p.ok && p.podeTransmitir ? '' : 'disabled'}>Emitir NF-e ${p.ambiente === 1 ? 'em PRODUÇÃO' : 'de teste'}</button>
      ${p.marketplace ? `<button class="btn primary" id="ne-marketplace" ${p.ok && p.podeTransmitir ? '' : 'disabled'}>Emitir em produção e enviar à ${esc(PLATFORM[p.marketplace])}</button>` : ''}
    </div>`, { onOpen: (root, close) => {
      $('#ne', root).onclick = () => close('emitir');
      const enviar = $('#ne-marketplace', root);
      if (enviar) enviar.onclick = () => close('emitir-e-enviar');
    } });
  if (!go) return;
  try {
    const r = await api(`/api/orders/${orderId}/nfe`, { method: 'POST', body: { ambiente: p.ambiente, revision: p.revision, totalCentavos: Math.round(p.vNF * 100), enviarMarketplace: go === 'emitir-e-enviar' } });
    const d = r.doc;
    if (r.envio) fiscalEnvioToast(r.envio);
    else toast(d.status === 'autorizada' ? `NF-e ${d.numero} autorizada.` : `NF-e ${d.numero}: ${d.status} — ${d.motivo ?? ''}`, d.status === 'autorizada' ? 'ok' : 'warn');
    render();
  } catch (e) { toast(e.message, 'err'); render(); }
}

// TikTok Shop: o Checkout é o dono do token (como ML/Shopee). Botões em Conexões e Lojas conectadas.
function bindTikTok() {
  if ($('#tiktok-assume')) $('#tiktok-assume').onclick = async () => {
    const r = await ask('Assumir os tokens do TikTok Shop? O conector C:\\tiktok-mcp passará a pedir o token a este sistema, e os pedidos do TikTok passam a sincronizar.', { label: 'Digite ASSUMIR TIKTOK', okText: 'Assumir' }); if (!r) return;
    try { const x = await api('/api/connections/tiktok/assumir', { method: 'POST', body: { confirm: r.text } }); toast(`TikTok assumido: ${x.imported.length} conta(s).`, 'ok'); render(); } catch (e) { toast(e.message, 'err'); }
  };
  if ($('#tiktok-release')) $('#tiktok-release').onclick = async () => {
    const r = await ask('Devolver os tokens do TikTok ao conector? Os pedidos do TikTok param de sincronizar aqui.', { label: 'Digite DEVOLVER TIKTOK', okText: 'Devolver' }); if (!r) return;
    try { await api('/api/connections/tiktok/devolver', { method: 'POST', body: { confirm: r.text } }); toast('Tokens do TikTok devolvidos ao conector.', 'ok'); render(); } catch (e) { toast(e.message, 'err'); }
  };
  if ($('#tiktok-connect')) $('#tiktok-connect').onclick = () => connectTikTok();
  // mesmos botões no cartão "Responsável pelos tokens"
  if ($('#tiktok-assume2') && $('#tiktok-assume')) $('#tiktok-assume2').onclick = () => $('#tiktok-assume').click();
  if ($('#tiktok-release2') && $('#tiktok-release')) $('#tiktok-release2').onclick = () => $('#tiktok-release').click();
}
// Cada loja pode ter o próprio app do Partner Center. Passo 1: nome + chaves → link; passo 2: código.
async function connectTikTok(conta) {
  const fixa = typeof conta?.name === 'string' ? conta : null; // veio do botão "App / reconectar" de uma loja
  const p1 = await modal(`<h3>${fixa ? `App da loja ${esc(fixa.name)}` : 'Conectar loja TikTok Shop'}</h3><form id="tf" autocomplete="off">
    <label class="f">Nome da loja (ex.: gama)<input type="text" id="tn" required pattern="[A-Za-z0-9][A-Za-z0-9_\\-]{1,39}" value="${esc(fixa?.name ?? '')}" ${fixa ? 'readonly' : ''}></label><br>
    <label class="f">Qual app (chave de API) usar<select id="ta"><option value="proprio">App próprio desta loja</option><option value="principal" ${fixa && !fixa.ownApp ? 'selected' : ''}>App principal (o que já estava configurado)</option></select></label>
    <div id="tp"><br>
      ${fixa?.ownApp ? `<p class="muted">Esta loja já tem app próprio (${esc(fixa.appKey)}). Deixe em branco para só autorizar de novo com ele.</p>` : ''}
      <label class="f">App key<input type="text" id="tk" autocomplete="off" spellcheck="false"></label><br>
      <label class="f">App secret<input type="password" id="ts2" autocomplete="new-password"></label><br>
      <label class="f">Link de autorização ou service_id<input type="text" id="tl" autocomplete="off" placeholder="https://services.tiktokshop.com/open/authorize?service_id=…"></label>
      <p class="muted">Tudo fica no Partner Center, dentro do app da loja. O Redirect URL do app precisa ser o mesmo dos outros: <span class="mono">https://callback-tiktok.SUA-CONTA.workers.dev/tiktok/callback</span></p></div>
    <div class="row" style="margin-top:14px;justify-content:flex-end"><button type="button" class="btn" data-close>Cancelar</button><button class="btn primary">Continuar</button></div></form>`,
    { onOpen: (root, close) => {
      const show = () => { const on = $('#ta', root).value === 'proprio'; $('#tp', root).style.display = on ? '' : 'none'; for (const i of ['#tk', '#ts2', '#tl']) $(i, root).required = on && !fixa?.ownApp; };
      $('#ta', root).onchange = show; show(); $(fixa ? '#ta' : '#tn', root).focus();
      $('#tf', root).onsubmit = async e => {
        e.preventDefault();
        // só fecha se o servidor aceitar as chaves: um erro de digitação não faz perder o que foi preenchido
        try { close(await api('/api/connections/tiktok/link', { method: 'POST', body: { nome: $('#tn', root).value.trim().toLowerCase(), app: $('#ta', root).value, app_key: $('#tk', root).value, app_secret: $('#ts2', root).value, link: $('#tl', root).value } })); }
        catch (er) { toast(er.message, 'err'); }
      };
    } });
  if (!p1?.link) return;
  const x = await modal(`<h3>Autorizar a loja ${esc(p1.nome)}</h3><form id="tf">
    <p>1. <a href="${esc(p1.link)}" target="_blank" rel="noopener">Abra o link de autorização</a> e entre com a conta <b>desta loja</b>. Se o navegador já estiver com outra loja aberta, use uma janela anônima.</p>
    <p>2. Ao final, a página mostra um código (vale poucos minutos). Copie e cole abaixo.</p>
    <label class="f">Código de autorização<input type="text" id="tc" required minlength="10" autocomplete="off"></label>
    <div class="row" style="margin-top:14px;justify-content:flex-end"><button type="button" class="btn" data-close>Cancelar</button><button class="btn primary" id="tgo">Conectar</button></div></form>`,
    { onOpen: (root, close) => { $('#tc', root).focus(); $('#tf', root).onsubmit = async e => {
      e.preventDefault(); $('#tgo', root).disabled = true;
      try { close(await api('/api/connections/tiktok/codigo', { method: 'POST', body: { nome: p1.nome, code: $('#tc', root).value.trim() } })); }
      catch (er) { toast(er.message, 'err'); $('#tgo', root).disabled = false; }
    }; } });
  if (!x?.conta) return;
  modal(`<h3>Loja ${esc(x.conta)} conectada</h3><p>${x.appProprio ? 'Usando o app próprio desta loja.' : 'Usando o app principal.'} A etiqueta oficial começa desligada: ligue em Lojas conectadas.</p>${x.shops.length ? `<ul>${x.shops.map(s => `<li>${esc(s.name)} (${esc(s.region)})</li>`).join('')}</ul>` : ''}${x.aviso ? `<div class="notice" style="overflow-wrap:anywhere;margin-bottom:14px">${esc(x.aviso)}</div>` : ''}<div class="row" style="justify-content:flex-end"><button class="btn primary" data-close>OK</button></div>`);
  render();
}

// Bling: dá o comprador da nota (Shopee, TikTok e Mercado Livre). Contas conectadas + qual conta cada loja usa.
function blingCard(b) {
  if (!b) return '<h2>Bling</h2><div class="notice">Reinicie o servidor do Checkout para aparecer a conexão do Bling.</div>';
  const vence = t => !t ? '—' : new Date(t) < new Date() ? '<span class="tag err">venceu: reconecte</span>' : `${fmtDT(t)}`;
  return `<div class="row" style="justify-content:space-between;align-items:center"><h2>Bling (dados do comprador na nota)</h2><button class="btn primary" id="bling-connect">Conectar conta Bling</button></div>
    ${b.erro ? `<div class="banner err">${esc(b.erro)}</div>` : ''}
    <div class="table-wrap"><table><thead><tr><th>Canal</th><th>Conta</th><th>Empresa</th><th>Acesso até (renova com o uso)</th><th></th></tr></thead><tbody>
      ${b.contas.map(a => `<tr><td><span class="chan bling">Bling</span></td><td><b>${esc(a.nome)}</b></td><td>${esc(a.empresa ?? '—')}<br><span class="muted mono">${esc(a.cnpj ?? '')}</span></td><td>${vence(a.acessoAte)}</td>
        <td class="row"><button class="btn small" data-bling-test="${esc(a.nome)}">Testar</button><button class="btn small" data-bling-again="${esc(a.nome)}">Reconectar</button></td></tr>`).join('') || '<tr><td colspan="5" class="muted">Nenhuma conta do Bling conectada.</td></tr>'}</tbody></table></div>
    <div class="table-wrap" style="margin-top:12px"><table><thead><tr><th>Loja no Checkout</th><th>Bling que ela usa</th></tr></thead><tbody>
      ${b.lojas.map(l => `<tr><td><span class="chan ${esc(l.platform)}">${{ shopee: 'Shopee', tiktok: 'TikTok Shop', mercado: 'Mercado Livre' }[l.platform] ?? esc(l.platform)}</span> <b>${esc(l.name)}</b></td><td><select data-bling-shop="${l.id}" aria-label="Bling da loja ${esc(l.name)}"><option value="">Não usar o Bling</option>${[...new Set([...b.contas.map(a => a.nome), ...(l.conta ? [l.conta] : [])])].map(n => `<option value="${esc(n)}" ${n === l.conta ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></td></tr>`).join('') || '<tr><td colspan="2" class="muted">Nenhuma loja da Shopee, do TikTok ou do Mercado Livre.</td></tr>'}</tbody></table></div>
    <p class="muted" style="font-size:.85rem">Se o Bling não tiver o pedido, valem os dados do marketplace. O Bling pode completar dados mascarados do comprador com qualquer percentual.</p>`;
}
function bindBling(main, b) {
  if (!b) return;
  $('#bling-connect').onclick = () => connectBling();
  main.querySelectorAll('[data-bling-again]').forEach(x => x.onclick = () => connectBling(x.dataset.blingAgain));
  main.querySelectorAll('[data-bling-test]').forEach(x => x.onclick = async () => { x.disabled = true; try { toast((await api('/api/connections/bling/testar', { method: 'POST', body: { nome: x.dataset.blingTest } })).info, 'ok'); } catch (e) { toast(e.message, 'err'); } x.disabled = false; });
  main.querySelectorAll('[data-bling-shop]').forEach(s => s.onchange = async () => {
    s.disabled = true; if (s.value) toast('Conferindo os pedidos desta loja no Bling…');
    try { const r = await api('/api/connections/bling/loja', { method: 'POST', body: { shopId: Number(s.dataset.blingShop), conta: s.value } }); toast(r.conta ? `Loja ${r.loja} ligada ao Bling ${r.conta} (${r.conferidos} pedido(s) conferido(s)).` : `Loja ${r.loja} não usa mais o Bling.`, 'ok'); }
    catch (e) { toast(e.message, 'err'); }
    render();
  });
}
async function connectBling(conta) {
  const p1 = await modal(`<h3>${conta ? `Reconectar o Bling ${esc(conta)}` : 'Conectar conta Bling'}</h3><form id="bf" autocomplete="off">
    <label class="f">Nome curto da conta (ex.: delta)<input type="text" id="bn" required pattern="[A-Za-z0-9][A-Za-z0-9_\\-]{1,39}" value="${esc(conta ?? '')}" ${conta ? 'readonly' : ''}></label><br>
    ${conta ? '<p class="muted">Deixe as chaves em branco para usar o mesmo app.</p>' : ''}
    <label class="f">Client ID<input type="text" id="bi" autocomplete="off" spellcheck="false" ${conta ? '' : 'required'}></label><br>
    <label class="f">Client Secret<input type="password" id="bs" autocomplete="new-password" ${conta ? '' : 'required'}></label>
    <p class="muted">No Bling <b>desta empresa</b>: Central de Extensões → Área do Integrador → Criar aplicativo (tipo API, uso Privado). Link de redirecionamento: <span class="mono" style="overflow-wrap:anywhere">https://callback-bling.SUA-CONTA.workers.dev/bling/callback</span><br>Escopos: Pedidos de venda, Contatos, Notas fiscais e Dados básicos da empresa.</p>
    <div class="row" style="margin-top:14px;justify-content:flex-end"><button type="button" class="btn" data-close>Cancelar</button><button class="btn primary">Continuar</button></div></form>`,
    { onOpen: (root, close) => {
      $(conta ? '#bi' : '#bn', root).focus();
      $('#bf', root).onsubmit = async e => {
        e.preventDefault();
        try { close(await api('/api/connections/bling/link', { method: 'POST', body: { nome: $('#bn', root).value.trim().toLowerCase(), client_id: $('#bi', root).value, client_secret: $('#bs', root).value } })); }
        catch (er) { toast(er.message, 'err'); }
      };
    } });
  if (!p1?.link) return;
  const x = await modal(`<h3>Autorizar o Bling ${esc(p1.nome)}</h3><form id="bf" autocomplete="off">
    <p>1. <a href="${esc(p1.link)}" target="_blank" rel="noopener">Abra o link de autorização</a> com o Bling <b>desta empresa</b>. Se o navegador estiver em outra empresa, use uma janela anônima.</p>
    <p>2. Na página que abrir, clique em <b>Copiar código</b> (não em "Concluir neste computador") e cole aqui <b>na hora</b>: o código vence rápido.</p>
    <label class="f">Código de autorização<input type="text" id="bc" required minlength="10" autocomplete="off" spellcheck="false"></label>
    <div class="row" style="margin-top:14px;justify-content:flex-end"><button type="button" class="btn" data-close>Cancelar</button><button class="btn primary" id="bgo">Conectar</button></div></form>`,
    { onOpen: (root, close) => { $('#bc', root).focus(); $('#bf', root).onsubmit = async e => {
      e.preventDefault(); $('#bgo', root).disabled = true;
      try { close(await api('/api/connections/bling/codigo', { method: 'POST', body: { nome: p1.nome, code: $('#bc', root).value.trim() } })); }
      catch (er) { toast(er.message, 'err'); $('#bgo', root).disabled = false; }
    }; } });
  if (!x?.conta) return;
  toast(`${x.empresa} conectada. Agora escolha quais lojas usam o Bling "${x.conta}".`, 'ok'); render();
}

// Shein: um app por loja (ou repetir o de outra). Passo 1: nome + chaves → link; passo 2: a loja autoriza e a Shein volta sozinha.
async function connectShein(c, conta) {
  const outras = c.accounts.filter(a => a.channel === 'shein' && a.appKey && a.id !== conta?.id);
  const p1 = await modal(`<h3>${conta ? `App da loja ${esc(conta.name)}` : 'Conectar loja Shein'}</h3><form id="sf" autocomplete="off">
    <label class="f">Nome da loja (ex.: alfa)<input type="text" id="sn" required pattern="[A-Za-z0-9][A-Za-z0-9_\\-]{1,39}" value="${esc(conta?.name ?? '')}" ${conta ? 'readonly' : ''}></label><br>
    ${conta ? `<p class="muted">App atual: ${esc(conta.appKey)}. Deixe as chaves em branco para só autorizar de novo com ele.</p>` : ''}
    ${outras.length ? `<label class="f">App (chave de API)<select id="sm"><option value="">Digitar as chaves${conta ? ' ou usar o app atual' : ''}</option>${outras.map(a => `<option value="${esc(a.name)}">Mesmo app da loja ${esc(a.name)}</option>`).join('')}</select></label><br>` : ''}
    <div id="sk"><label class="f">App ID<input type="text" id="si" autocomplete="off" spellcheck="false" ${conta ? '' : 'required'}></label><br>
    <label class="f">App secret<input type="password" id="ss" autocomplete="new-password" ${conta ? '' : 'required'}></label></div>
    <p class="muted">As chaves ficam em <a href="https://open.sheincorp.com" target="_blank" rel="noopener">open.sheincorp.com</a>, dentro do seu app. Lá também é preciso cadastrar o IP público deste servidor na lista de IPs permitidos e liberar as APIs de pedidos.</p>
    <div class="row" style="margin-top:14px;justify-content:flex-end"><button type="button" class="btn" data-close>Cancelar</button><button class="btn primary">Continuar</button></div></form>`,
    { onOpen: (root, close) => {
      const sm = $('#sm', root);
      if (sm) sm.onchange = () => { $('#sk', root).style.display = sm.value ? 'none' : ''; for (const i of ['#si', '#ss']) { $(i, root).required = !sm.value && !conta; if (sm.value) $(i, root).value = ''; } };
      $(conta ? '#si' : '#sn', root).focus();
      $('#sf', root).onsubmit = async e => {
        e.preventDefault();
        try { close(await api('/api/connections/shein/link', { method: 'POST', body: { nome: $('#sn', root).value.trim().toLowerCase(), appid: $('#si', root).value, app_secret: $('#ss', root).value, mesmo_app: sm?.value ?? '' } })); }
        catch (er) { toast(er.message, 'err'); }
      };
    } });
  if (!p1?.link) return;
  const x = await modal(`<h3>Autorizar a loja ${esc(p1.nome)}</h3><form id="sf">
    <p>1. <a href="${esc(p1.link)}" target="_blank" rel="noopener">Abra o link de autorização</a> e entre com a <b>conta principal</b> desta loja (subconta não autoriza).</p>
    <p>2. Ao final, a Shein volta para o Checkout e aparece <b>Conta conectada</b>. Feche aquela aba e clique em Já conectou.</p>
    <label class="f">Se a página de volta não abrir, cole aqui o endereço dela<input type="text" id="sc" autocomplete="off"></label>
    <div class="row" style="margin-top:14px;justify-content:flex-end"><button type="button" class="btn" data-close>Cancelar</button><button type="button" class="btn" id="sok">Já conectou</button><button class="btn primary" id="sgo">Conectar com o endereço</button></div></form>`,
    { onOpen: (root, close) => {
      $('#sok', root).onclick = () => close({ pronto: true });
      $('#sf', root).onsubmit = async e => {
        e.preventDefault(); if (!$('#sc', root).value.trim()) { toast('Cole o endereço da página de volta.', 'err'); return; }
        $('#sgo', root).disabled = true;
        try { close(await api('/api/connections/shein/codigo', { method: 'POST', body: { nome: p1.nome, code: $('#sc', root).value.trim() } })); }
        catch (er) { toast(er.message, 'err'); $('#sgo', root).disabled = false; }
      };
    } });
  if (x?.conta) toast(x.aviso ?? `Loja ${x.conta} conectada. A etiqueta oficial começa desligada.`, x.aviso ? 'err' : 'ok');
  if (x) render();
}

async function pageLojas(main) {
  if (!can('administrador')) { main.innerHTML = '<div class="banner err">Acesso restrito ao administrador.</div>'; return; }
  const c = await api('/api/connections');
  const channels = [['todas', 'Todas'], ['mercadolivre', 'Mercado Livre'], ['shopee', 'Shopee'], ['amazon', 'Amazon'], ['tiktok', 'TikTok Shop'], ['shein', 'Shein']];
  const selected = new URLSearchParams(location.search).get('canal') || 'todas';
  const ativas = c.accounts.filter(a => !a.disconnectedAt);
  const desconectadas = c.accounts.filter(a => a.disconnectedAt);
  const rows = selected === 'todas' ? ativas : ativas.filter(a => a.channel === selected);
  const count = key => key === 'todas' ? ativas.length : ativas.filter(a => a.channel === key).length;
  const names = { mercadolivre: 'Mercado Livre', shopee: 'Shopee', amazon: 'Amazon', tiktok: 'TikTok Shop', shein: 'Shein' };
  main.innerHTML = `<div class="row" style="justify-content:space-between;align-items:flex-start"><div><h1>Lojas conectadas</h1><p class="muted">Gerencie quais lojas sincronizam pedidos e usam etiquetas oficiais.</p></div><div class="row"><button class="btn" id="tiktok-connect">Conectar TikTok</button><button class="btn" id="shein-connect">Conectar Shein</button><button class="btn" id="oauth-config">Configurar OAuth</button><button class="btn primary" id="oauth-connect">＋ Conectar conta</button><a class="btn" data-link href="/conexoes">Configurações</a></div></div>
    <div class="kpis">${channels.slice(1).map(([key,label]) => `<div class="card kpi"><span class="k">${label}</span><span class="v">${count(key)}</span></div>`).join('')}</div>
    <nav class="tabs" aria-label="Filtrar lojas">${channels.map(([key,label]) => `<a class="tab ${selected === key ? 'on' : ''}" data-link href="/lojas?canal=${key}">${label} <span class="cnt">${count(key)}</span></a>`).join('')}</nav>
    <div class="card"><div class="table-wrap"><table><thead><tr><th>Marketplace</th><th>Loja conectada</th><th>Pedidos</th><th>Etiqueta oficial</th><th>Token válido até</th><th>Conexão</th><th></th></tr></thead><tbody>
      ${rows.map(a => `<tr><td><span class="chan ${a.channel === 'mercadolivre' ? 'mercado' : a.channel}">${esc(names[a.channel] ?? a.channel)}</span></td>
        <td><b>${esc(a.name)}</b><br><span class="muted mono">${esc(a.externalId)}</span>${a.channel === 'tiktok' && a.appKey ? `<br><span class="muted">${a.ownApp ? 'App próprio' : 'App principal'}: <span class="mono">${esc(a.appKey)}</span></span>` : ''}${a.channel === 'shein' ? `<br><span class="muted">App: <span class="mono">${esc(a.appKey)}</span></span>` : ''}</td>
        <td>${a.channel === 'tiktok' && !a.tokenValidUntil ? '<span class="muted">Ainda não</span>' : `<label class="row"><input type="checkbox" data-shop-sync="${a.id}" ${a.syncEnabled ? 'checked' : ''}> ${a.syncEnabled ? 'Sincronizando' : 'Pausada'}</label>`}</td>
        <td>${a.channel === 'amazon' || (a.channel === 'tiktok' && !a.tokenValidUntil) ? '<span class="muted">Indisponível</span>' : `<label class="row"><input type="checkbox" data-shop-label="${a.id}" ${a.labelsEnabled ? 'checked' : ''}> ${a.labelsEnabled ? '<span class="tag warn">Ligada</span>' : 'Desligada'}</label>`}</td>
        <td>${a.channel === 'amazon' || (a.channel === 'tiktok' && !a.tokenValidUntil) ? '<span class="muted">Pelo conector</span>' : a.channel === 'shein' ? 'Não expira' : fmtDT(a.tokenValidUntil)}</td>
        <td>${a.lastError ? `<span class="tag err" title="${esc(a.lastError)}">Com erro</span><div class="err-text" style="max-width:240px">${esc(a.lastError)}</div>` : '<span class="tag ok">Conectada</span>'}</td>
        <td class="row"><button class="btn small" data-shop-test="${a.id}">Testar</button>${a.channel === 'tiktok' && c.tiktokOwned ? `<button class="btn small" data-tt-app="${a.id}">App / reconectar</button>` : ''}${a.channel === 'shein' ? `<button class="btn small" data-sh-app="${a.id}">App / reconectar</button>` : ''}<button class="btn small" data-shop-off="${a.id}" data-shop-name="${esc(names[a.channel] ?? a.channel)} ${esc(a.name)}">Desconectar</button></td></tr>`).join('') || `<tr><td colspan="7" class="muted">${selected === 'todas' ? 'Nenhuma loja conectada. Abra Configurações das conexões para importar as contas.' : `Nenhuma conta conectada ao ${esc(channels.find(x => x[0] === selected)?.[1] ?? selected)}.`}</td></tr>`}
    </tbody></table></div></div>
    ${desconectadas.length ? `<details class="card" style="margin-top:14px"><summary><b>Lojas desconectadas</b> <span class="cnt">${desconectadas.length}</span> <span class="muted">— não sincronizam; o token continua com os conectores do Claude</span></summary>
      <div class="table-wrap"><table><tbody>${desconectadas.map(a => `<tr><td><span class="chan ${a.channel === 'mercadolivre' ? 'mercado' : a.channel}">${esc(names[a.channel] ?? a.channel)}</span></td><td><b>${esc(a.name)}</b><br><span class="muted mono">${esc(a.externalId)}</span></td><td class="muted">desde ${fmtDT(a.disconnectedAt)}</td><td><button class="btn small primary" data-shop-on="${a.id}">Reconectar</button></td></tr>`).join('')}</tbody></table></div></details>` : ''}`;
  bindTikTok();
  $('#shein-connect').onclick = () => connectShein(c);
  main.querySelectorAll('[data-sh-app]').forEach(b => b.onclick = () => connectShein(c, c.accounts.find(a => a.id === Number(b.dataset.shApp))));
  main.querySelectorAll('[data-tt-app]').forEach(b => b.onclick = () => connectTikTok(c.accounts.find(a => a.id === Number(b.dataset.ttApp))));
  main.querySelectorAll('[data-shop-off]').forEach(b => b.onclick = async () => {
    const ok = await modal(`<h3>Desconectar ${esc(b.dataset.shopName)}?</h3><p>A loja sai de Lojas conectadas e para de sincronizar pedidos (a etiqueta oficial também desliga). O token não é apagado: os conectores do Claude continuam funcionando. Dá para reconectar depois.</p><div class="row" style="justify-content:flex-end"><button class="btn" data-close>Cancelar</button><button class="btn primary" id="sim">Desconectar</button></div>`, { onOpen: (root, close) => { $('#sim', root).onclick = () => close(true); } });
    if (!ok) return;
    try { await api(`/api/connections/accounts/${b.dataset.shopOff}/desconectar`, { method: 'POST', body: {} }); toast('Loja desconectada.', 'ok'); render(); } catch (e) { toast(e.message, 'err'); }
  });
  main.querySelectorAll('[data-shop-on]').forEach(b => b.onclick = async () => {
    try { await api(`/api/connections/accounts/${b.dataset.shopOn}/desconectar`, { method: 'POST', body: { reconectar: true } }); toast('Loja reconectada: volta a sincronizar.', 'ok'); render(); } catch (e) { toast(e.message, 'err'); }
  });
  $('#oauth-config').onclick = async () => {
    try {
      const { channels: configs } = await api('/api/connections/oauth-config');
      const configModal = async channel => {
        const current = configs.find(x => x.channel === channel);
        if (!current) return;
        await modal(`<h2>Aplicativo OAuth · ${channel === 'mercadolivre' ? 'Mercado Livre' : 'Shopee'}</h2>
          <p class="muted">Cadastre estas credenciais no Checkout e informe o mesmo endereço de retorno no painel de desenvolvedor do marketplace.</p>
          <form id="oauth-form" class="grid2">
            ${channel === 'mercadolivre' ? `<label class="f">App ID<input name="client_id" required value="${esc(current.clientId)}" autocomplete="off"></label><label class="f">Chave secreta<input name="client_secret" type="password" placeholder="${current.configured ? 'Já cadastrada; vazio mantém a atual' : 'Chave secreta do aplicativo'}" autocomplete="new-password"></label>` : `<label class="f">Partner ID<input name="partner_id" inputmode="numeric" required value="${esc(current.partnerId)}"></label><label class="f">Partner Key<input name="partner_key" type="password" placeholder="${current.configured ? 'Já cadastrada; vazio mantém a atual' : 'Chave do parceiro'}" autocomplete="new-password"></label><label class="f">Ambiente<select name="host"><option value="https://partner.shopeemobile.com" ${current.host === 'https://partner.shopeemobile.com' ? 'selected' : ''}>Produção</option><option value="https://partner.test-stable.shopeemobile.com" ${current.host.includes('test-stable') ? 'selected' : ''}>Teste (stable)</option><option value="https://partner.uat.shopeemobile.com" ${current.host.includes('.uat.') ? 'selected' : ''}>Teste (UAT)</option></select></label>`}
            <label class="f" style="grid-column:1/-1">Endereço de retorno (URL de callback)<input name="redirect_uri" required value="${esc(current.redirectUri)}" spellcheck="false"><small class="muted">Cadastre exatamente este endereço no app do marketplace. Precisa estar acessível pela internet via HTTPS.</small></label>
            <div class="row" style="grid-column:1/-1;justify-content:flex-end"><button type="button" class="btn" data-close>Cancelar</button><button class="btn primary">Salvar credenciais</button></div>
          </form>`, { onOpen: (root, close) => {
            $('#oauth-form', root).onsubmit = async e => { e.preventDefault(); const form = new FormData(e.currentTarget); const body = Object.fromEntries(form.entries());
              try { await api(`/api/connections/oauth-config/${channel}`, { method: 'POST', body }); toast('Configuração OAuth salva com segurança.', 'ok'); close(true); }
              catch (err) { toast(err.message, 'err'); }
            };
          } });
      };
      await modal(`<h2>Configurar aplicativos</h2><p>Escolha o marketplace para cadastrar as chaves do aplicativo.</p>
        <div class="grid2"><button class="btn" id="oauth-ml">Mercado Livre ${configs.find(x => x.channel === 'mercadolivre')?.configured ? '· configurado' : ''}</button><button class="btn" id="oauth-shopee">Shopee ${configs.find(x => x.channel === 'shopee')?.configured ? '· configurado' : ''}</button></div>
        <p class="notice" style="margin-top:14px">TikTok Shop: cada loja tem o próprio app; cadastre no botão Conectar TikTok. Shein: botão Conectar Shein. Amazon ainda usa o conector.</p><div class="row" style="justify-content:flex-end"><button class="btn" data-close>Fechar</button></div>`, { onOpen: root => {
          $('#oauth-ml', root).onclick = () => { root.querySelector('[data-close]')?.click(); configModal('mercadolivre'); };
          $('#oauth-shopee', root).onclick = () => { root.querySelector('[data-close]')?.click(); configModal('shopee'); };
        } });
    } catch (e) { toast(e.message, 'err'); }
  };
  $('#oauth-connect').onclick = () => modal(`<h2>Conectar loja</h2><form id="oauth-start"><label class="f">Marketplace<select name="channel"><option value="mercadolivre">Mercado Livre</option><option value="shopee">Shopee</option></select></label><label class="f">Nome para identificar a loja<input name="nome" required minlength="2" maxlength="80" placeholder="Ex.: Minha Loja"></label><p class="muted">Você será direcionado ao marketplace para autorizar o acesso. O Checkout guardará os tokens para sincronizar e renovar a conexão.</p><div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>Cancelar</button><button class="btn primary">Continuar para autorização</button></div></form>`, { onOpen: root => {
    $('#oauth-start', root).onsubmit = async e => { e.preventDefault(); const f = new FormData(e.currentTarget); const channel = f.get('channel');
      try { const result = await api(`/api/connections/oauth/${channel}/start`, { method: 'POST', body: { nome: f.get('nome') } }); location.assign(result.authorizationUrl); }
      catch (err) { toast(err.message, 'err'); }
    };
  } });
  main.querySelectorAll('[data-shop-sync]').forEach(cb => cb.onchange = async () => {
    try { await api(`/api/connections/accounts/${cb.dataset.shopSync}`, { method: 'POST', body: { syncEnabled: cb.checked } }); toast(cb.checked ? 'Sincronização ativada.' : 'Sincronização pausada.', 'ok'); render(); }
    catch (e) { toast(e.message, 'err'); render(); }
  });
  main.querySelectorAll('[data-shop-label]').forEach(cb => cb.onchange = async () => {
    let confirmText;
    if (cb.checked) { const r = await ask('Ativar etiqueta oficial para esta loja? O marketplace registra a impressão.', { label: 'Digite LIGAR ETIQUETAS', okText: 'Ativar' }); if (!r) { cb.checked = false; return; } confirmText = r.text; }
    try { await api(`/api/connections/accounts/${cb.dataset.shopLabel}`, { method: 'POST', body: { labelsEnabled: cb.checked, confirm: confirmText } }); toast('Configuração de etiqueta salva.', 'ok'); render(); }
    catch (e) { toast(e.message, 'err'); render(); }
  });
  main.querySelectorAll('[data-shop-test]').forEach(b => b.onclick = async () => {
    try { const r = await api(`/api/connections/test/${b.dataset.shopTest}`, { method: 'POST' }); toast(r.validUntil ? `Conexão válida até ${fmtDT(r.validUntil)}` : r.info, 'ok'); render(); }
    catch (e) { toast(e.message, 'err'); render(); }
  });
}

// ------------------------------------------------------------------ resposta automática fora do expediente (só administrador)
const AR_KINDS = [
  ['ml_pergunta', 'Perguntas dos anúncios (Mercado Livre)', 'A resposta fica pública no anúncio e a pergunta passa a "respondida" — o ML aceita uma única resposta.'],
  ['ml_posvenda', 'Mensagens pós-venda (Mercado Livre)', 'Conversa com mediação ou reclamação aberta é pulada. O ML marca a conversa como lida ao responder.'],
  ['shopee_chat', 'Chat da Shopee', 'Comprador com devolução ou disputa em andamento é pulado. Depois de responder, a conversa volta a ficar não lida.'],
];
const AR_DAYS = ['Domingo', 'Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado'];
const AR_STATUS = { enviado: ['ok', 'Respondida'], simulado: ['info', 'Teste (não enviada)'], pulado: ['neutral', 'Pulada'], falhou: ['err', 'Falhou'], enviando: ['warn', 'Enviando'] };
const brDate = iso => iso.split('-').reverse().join('/');
const isoDate = br => { const m = br.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/); return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : br.trim(); };

async function pageRespostas(main) {
  if (!can('administrador')) { main.innerHTML = '<div class="banner err">Acesso restrito ao administrador.</div>'; return; }
  const v = await api('/api/autoreply');
  const c = v.config;
  const chanName = { mercadolivre: 'Mercado Livre', shopee: 'Shopee' };
  const st = v.status;
  const statusLine = !c.enabled ? '<span class="tag neutral">Desligada</span> Nada é respondido.'
    : (c.mode === 'real' ? '<span class="tag ok">Ligada · respondendo de verdade</span>' : '<span class="tag info">Ligada · modo teste</span> Só registra o que responderia, sem enviar.');
  const nowLine = v.offHours ? `Agora: <b>fora do expediente</b> desde ${fmtDT(v.windowStart)}${v.nextOpen ? `, volta ${fmtDT(v.nextOpen)}` : ''}.` : 'Agora: <b>no expediente</b> — nada é respondido automaticamente.';
  main.innerHTML = `<h1>Respostas automáticas</h1>
    <p class="muted">Fora do horário de expediente o Checkout responde os compradores com a mensagem abaixo — uma vez por conversa em cada período. Só funciona com o servidor ligado.</p>
    <div class="card ar-status"><div>${statusLine}</div><div class="muted">${nowLine}</div>
      ${st ? `<div class="muted small">Última verificação ${fmtDT(st.at)}${st.offHours && c.enabled ? ` · ${st.checked} mensagens vistas, ${st.replied} respondidas, ${st.simulated} em teste, ${st.skipped} puladas` : ''}</div>` : ''}
      ${st?.errors?.length ? `<div class="err-text">${st.errors.map(esc).join('<br>')}</div>` : ''}
      <div class="row ar-ctl">
        <label class="row"><input type="checkbox" id="ar-on" ${c.enabled ? 'checked' : ''}> Ligada</label>
        <label class="row"><input type="radio" name="ar-mode" value="teste" ${c.mode !== 'real' ? 'checked' : ''}> Modo teste (não envia)</label>
        <label class="row"><input type="radio" name="ar-mode" value="real" ${c.mode === 'real' ? 'checked' : ''}> Responder de verdade</label>
        <button class="btn" id="ar-run">Verificar agora</button>
      </div></div>
    <form id="ar-form" class="ar-grid" onsubmit="return false">
      <fieldset class="card"><legend>Mensagem</legend>
        <textarea id="ar-text" rows="4" maxlength="${v.maxText}">${esc(c.text)}</textarea>
        <div class="muted small"><span id="ar-count">${c.text.length}</span>/${v.maxText} caracteres (limite do pós-venda do Mercado Livre).</div></fieldset>
      <fieldset class="card"><legend>O que responder</legend>
        ${AR_KINDS.map(([k, label, hint]) => `<label class="st-check ar-kind"><input type="checkbox" name="kind" value="${k}" ${c.kinds[k] ? 'checked' : ''}> <span><b>${label}</b><br><span class="muted small">${hint}</span></span></label>`).join('')}
      </fieldset>
      <fieldset class="card"><legend>Horário de expediente</legend>
        <p class="muted small">Fora destes horários (e o dia inteiro nos feriados) a resposta automática vale. Horário de Brasília.</p>
        <table class="ar-week">${AR_DAYS.map((d, i) => { const w = c.week[i]; return `<tr data-day="${i}"><td><label class="row"><input type="checkbox" class="ar-open" ${w ? 'checked' : ''}> ${d}</label></td>
          <td><input type="time" class="ar-from" value="${w?.from ?? '07:00'}" ${w ? '' : 'disabled'}></td><td>às</td><td><input type="time" class="ar-to" value="${w?.to ?? '17:00'}" ${w ? '' : 'disabled'}></td></tr>`; }).join('')}</table>
        <label class="f" style="margin-top:10px">Feriados (um por linha, dd/mm/aaaa)<textarea id="ar-hol" rows="5">${c.holidays.map(brDate).join('\n')}</textarea></label></fieldset>
      <fieldset class="card"><legend>Lojas</legend>
        ${['mercadolivre', 'shopee'].map(ch => `<div class="ar-shops"><b>${chanName[ch]}</b>${v.accounts.filter(a => a.channel === ch).map(a => `<label class="row"><input type="checkbox" name="acc" value="${esc(a.key)}" ${c.accounts.includes(a.key) ? 'checked' : ''}> ${esc(a.name)}</label>`).join('')}</div>`).join('')}
      </fieldset>
      <div class="row" style="grid-column:1/-1;justify-content:flex-end"><button class="btn primary" id="ar-save">Salvar</button></div>
    </form>
    <h2 style="margin-top:22px">Respondidas automaticamente</h2>
    <p class="muted small">Guarda só o apelido/ID do comprador no marketplace e um trecho da mensagem; o registro some depois de ${v.keepDays} dias.</p>
    <div class="card"><div class="table-wrap"><table><thead><tr><th>Data</th><th>Loja</th><th>Onde</th><th>Comprador</th><th>Mensagem do comprador</th><th>Situação</th></tr></thead><tbody>
      ${v.log.map(l => { const [cls, txt] = AR_STATUS[l.status] ?? ['neutral', l.status]; return `<tr><td>${fmtDT(l.created_at)}<br><span class="muted small">recebida ${fmtDT(l.message_at)}</span></td>
        <td>${esc(l.account)}<br><span class="muted small">${chanName[l.channel] ?? esc(l.channel)}</span></td>
        <td>${esc((AR_KINDS.find(k => k[0] === l.kind) ?? [null, l.kind])[1])}</td><td>${esc(l.buyer ?? '—')}</td><td>${esc(l.excerpt ?? '')}</td>
        <td><span class="tag ${cls}">${txt}</span>${l.detail ? `<div class="muted small">${esc(l.detail)}</div>` : ''}</td></tr>`; }).join('') || '<tr><td colspan="6" class="muted">Nada respondido ainda.</td></tr>'}
    </tbody></table></div></div>`;

  $('#ar-text').oninput = e => { $('#ar-count').textContent = e.target.value.length; };
  main.querySelectorAll('.ar-open').forEach(cb => cb.onchange = () => { cb.closest('tr').querySelectorAll('input[type=time]').forEach(i => i.disabled = !cb.checked); });
  const collect = () => ({
    text: $('#ar-text').value,
    kinds: Object.fromEntries(AR_KINDS.map(([k]) => [k, !!main.querySelector(`[name=kind][value=${k}]`)?.checked])),
    week: [...main.querySelectorAll('.ar-week tr')].map(tr => tr.querySelector('.ar-open').checked ? { from: tr.querySelector('.ar-from').value, to: tr.querySelector('.ar-to').value } : null),
    holidays: $('#ar-hol').value.split(/\n+/).map(isoDate).filter(Boolean),
    accounts: [...main.querySelectorAll('[name=acc]:checked')].map(x => x.value),
  });
  const save = async (extra = {}, msg = 'Respostas automáticas salvas.') => {
    try { await api('/api/autoreply/config', { method: 'POST', body: { ...collect(), ...extra } }); toast(msg, 'ok'); render(); }
    catch (e) { toast(e.message, 'err'); render(); }
  };
  $('#ar-save').onclick = () => save();
  $('#ar-on').onchange = e => save({ enabled: e.target.checked }, e.target.checked ? 'Ligada em modo teste: só registra, não envia.' : 'Resposta automática desligada.');
  main.querySelectorAll('[name=ar-mode]').forEach(r => r.onchange = async () => {
    if (r.value === 'real') {
      const ok = await ask('Responder de verdade? Os compradores vão receber a mensagem fora do expediente.', { label: 'Digite RESPONDER', okText: 'Responder de verdade' });
      if (!ok || String(ok.text ?? '').trim().toUpperCase() !== 'RESPONDER') { toast('Continua em modo teste.', 'info'); render(); return; }
    }
    save({ mode: r.value, ...(r.value === 'real' ? { enabled: true } : {}) }, r.value === 'real' ? 'Respondendo de verdade a partir de agora.' : 'Modo teste: só registra.');
  });
  $('#ar-run').onclick = async () => {
    try {
      const r = await api('/api/autoreply/run', { method: 'POST' });
      toast(r.offHours ? `${r.checked} vistas · ${r.replied} respondidas · ${r.simulated} em teste · ${r.skipped} puladas${r.errors.length ? ' · ' + r.errors.length + ' erro(s)' : ''}` : 'Agora é expediente: nada a responder.', r.errors.length ? 'err' : 'ok');
      render();
    } catch (e) { toast(e.message, 'err'); }
  };
}

const PAGES = { '/respostas': pageRespostas, '/lojas': pageLojas, '/fiscal': pageFiscal, '/conexoes': pageConexoes, '/checkout': pageCheckout, '/pedidos': pagePedidos, '/pedidos-antigos': pageAntigos, '/produtos': pageProdutos, '/kits': pageKits, '/historico': pageHistorico, '/dashboard': pageDashboard, '/supervisao': pageSupervisao, '/configuracoes': pageConfig };
applyTheme();
boot();
