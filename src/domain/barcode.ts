// Código de barras Code 128 (B ou C) em SVG, sem dependências. Usado nas etiquetas para bipar na conferência.
const PATTERNS = ['212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213', '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132', '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211', '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313', '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331', '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111', '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214', '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111', '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141', '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141', '114131', '311141', '411131', '211412', '211214', '211232', '2331112'];

/** Valores Code 128 (inclui start, checksum e stop). */
export function code128Values(text: string): number[] {
  const t = String(text);
  const useC = /^\d+$/.test(t) && t.length >= 4 && t.length % 2 === 0;
  const vals: number[] = [];
  if (useC) { vals.push(105); for (let i = 0; i < t.length; i += 2) vals.push(Number(t.slice(i, i + 2))); }
  else {
    vals.push(104);
    for (const ch of t) { const c = ch.charCodeAt(0); if (c < 32 || c > 126) throw new Error(`Caractere não suportado no código de barras: ${ch}`); vals.push(c - 32); }
  }
  let sum = vals[0];
  for (let i = 1; i < vals.length; i++) sum += vals[i] * i;
  vals.push(sum % 103, 106);
  return vals;
}

/** SVG com módulos inteiros (fica nítido na térmica). widthMm/heightMm definem o tamanho impresso. */
export function code128Svg(text: string, opts: { widthMm?: number; heightMm?: number } = {}) {
  const vals = code128Values(text);
  const widths = vals.map(v => PATTERNS[v]).join('').split('').map(Number);
  const total = widths.reduce((a, b) => a + b, 0) + 20; // zona de silêncio 10 módulos de cada lado
  let x = 10, rects = '';
  widths.forEach((w, i) => { if (i % 2 === 0) rects += `<rect x="${x}" y="0" width="${w}" height="100"/>`; x += w; });
  const w = opts.widthMm ?? 60, h = opts.heightMm ?? 12;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} 100" preserveAspectRatio="none" style="width:${w}mm;height:${h}mm;display:block" shape-rendering="crispEdges">${rects}</svg>`;
}
