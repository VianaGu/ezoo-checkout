// Nome simplificado de produto para etiqueta e telas: tira palavras de marketing e repetições,
// mantém o que identifica o item (tipo, material, tamanho/peso/volume, cor, quantidade de unidades).
const STOP = new Set(['de', 'da', 'do', 'das', 'dos', 'e', 'ou', 'para', 'pra', 'com', 'em', 'a', 'o', 'as', 'os', 'p/', 'c/', 'no', 'na', 'ao', 'à', 'um', 'uma', '-', '+', '|', '/']);
const NOISE = new Set(['cães', 'caes', 'cachorro', 'cachorros', 'gato', 'gatos', 'cão', 'cao', 'pet', 'pets', 'shop', 'premium', 'original', 'resistente',
  'promoção', 'promocao', 'oferta', 'novo', 'nova', 'top', 'qualidade', 'envio', 'imediato', 'rápido', 'rapido', 'grátis', 'gratis', 'frete', 'melhor', 'super',
  'lindo', 'linda', 'barato', 'atacado', 'kit', 'perfume', 'perfumado', 'luxo', 'importado', 'profissional', 'higiene', 'animal', 'animais', 'porte', 'raça', 'raca', 'queima', 'estoque', 'liquidação', 'liquidacao', 'promo', 'unissex']);
const KEEP = /^(\d+([.,]\d+)?(kg|g|ml|l|cm|mm|un|unid|unidades|pcs|x)|\d+x\d+(cm|mm)?|\d+em\d+|pp|p|m|g|gg|xg|xs|s|l|xl)$/i;
const COLORS = /^(azul|rosa|preto|preta|branco|branca|verde|vermelho|vermelha|amarelo|amarela|cinza|roxo|roxa|lilás|lilas|laranja|bege|marrom|dourado|prata|transparente|colorido|sortido|sortida)$/i;

const cap = (w: string) => (w.length <= 3 && w === w.toUpperCase()) || /\d/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();

export function simplifyName(title: string, opts: { maxLen?: number; maxWords?: number } = {}): string {
  const maxLen = opts.maxLen ?? 34, maxWords = opts.maxWords ?? 5;
  const clean = String(title ?? '')
    .replace(/\b(cor|cores|tamanho|tam|tipo|modelo|sabor|fragr[âa]ncia|aroma|peso|volume|voltagem|estampa|varia[çc][ãa]o|op[çc][ãa]o)\s*:\s*/gi, ' ')  // "Cor:Azul" -> "Azul"
    .replace(/n[úu]mero\s*(\d+)/gi, 'N$1')
    .replace(/(\d+(?:[.,]\d+)?)\s*(litros|litro|lts|lt)\b/gi, '$1l')
    .replace(/(\d),(\d)/g, '$1.$2')                                     // 1,5L -> 1.5L (mantém o decimal)
    .replace(/(\d+(?:\.\d+)?)\s*(cm|mm)?\s*x\s*(?=\d)/gi, '$1x')       // 100 x 60 cm x 3 cm -> 100x60x3 cm
    .replace(/[()[\]{}"“”'´`,;:!?*#]/g, ' ')
    .replace(/(\d+(?:[.,]\d+)?)\s+(kg|g|ml|l|cm|mm|un|unid|unidades|pcs)\b/gi, '$1$2')   // "8 kg" -> "8kg"
    .replace(/(\d+)\s+em\s+(\d+)/gi, '$1em$2');                                         // "5 em 1" -> "5em1"
  const words = clean.split(/\s+/).filter(Boolean);
  const isKit = /^kit$/i.test(words[0] ?? '');
  // "Kit 4 ..." -> mantém a quantidade do kit junto
  if (isKit && /^\d+$/.test(words[1] ?? '')) { words.splice(0, 2, `Kit ${words[1]}x`); }
  const out: string[] = []; const seen = new Set<string>();
  // 2) detalhes que diferenciam (peso/volume/tamanho/cor/quantidade), na ordem em que aparecem
  const details: string[] = [];
  for (const w of words) if ((KEEP.test(w) || COLORS.test(w)) && !details.includes(w.toLowerCase())) details.push(w.toLowerCase());
  // 1) palavras principais (o "o que é"), sem conectivos e marketing
  for (const w of words) {
    const lw = w.toLowerCase();
    if (STOP.has(lw) || (NOISE.has(lw) && !/^kit \d+x$/i.test(lw)) || seen.has(lw) || KEEP.test(w) || COLORS.test(w) || /^\d+$/.test(w)) continue;
    if (/^kit \d+x$/i.test(w)) { seen.add(lw); out.push(w); continue; }
    seen.add(lw); out.push(cap(w));
    if (out.length >= (isKit ? maxWords - 2 : maxWords - 1)) break;
  }
  const prefix = isKit && !/^Kit \d+x/.test(out[0] ?? '') ? 'Kit ' : '';
  // garante espaço para o primeiro detalhe (peso/tamanho/cor): tira palavras do fim do nome principal se precisar
  if (details.length) while (out.length > 2 && `${prefix}${out.join(' ')} ${details[0]}`.length > maxLen) out.pop();
  let name = prefix + out.join(' ');
  const fmtD = (d: string) => /^\d+em\d+$/.test(d) ? d : /^\d/.test(d) ? d.replace(/x/g, 'x') : d.length <= 3 ? d.toUpperCase() : cap(d);
  for (const d of details) { const next = `${name} ${fmtD(d)}`; if (next.length > maxLen) break; name = next; }
  name = name.trim();
  if (name.length > maxLen) name = name.slice(0, maxLen - 1).trimEnd() + '…';
  return name || String(title ?? '').slice(0, maxLen);
}

/** Nome "genérico" = só variação/medida (ex.: "Morango 5l"), sem dizer o que é o produto. */
export function isGenericName(n: string | null | undefined) {
  const words = String(n ?? '').split(/\s+/).filter(w => /[a-zà-ú]{3,}/i.test(w) && !/^\d/.test(w));
  return words.length < 2;
}
