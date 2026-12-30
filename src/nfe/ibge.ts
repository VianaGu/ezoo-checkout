// Código IBGE do município (cMun), exigido no endereço da NF-e.
// Lista oficial do IBGE por UF, baixada uma vez e guardada em cache na pasta de dados (só nomes de cidades, nada do comprador).
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

export const norm = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-zA-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();

const mem = new Map<string, Map<string, { code: number; name: string }>>();

export async function municipios(dataDir: string, uf: string, fetcher: (url: string) => Promise<any> = defaultFetch) {
  const key = uf.toUpperCase();
  if (mem.has(key)) return mem.get(key)!;
  const dir = join(dataDir, 'nfe'); mkdirSync(dir, { recursive: true });
  const file = join(dir, `ibge-${key}.json`);
  let list: { id: number; nome: string }[];
  if (existsSync(file)) list = JSON.parse(readFileSync(file, 'utf8'));
  else {
    list = (await fetcher(`https://servicodados.ibge.gov.br/api/v1/localidades/estados/${key}/municipios`)).map((m: any) => ({ id: Number(m.id), nome: String(m.nome) }));
    if (!list.length) throw new Error(`IBGE não retornou municípios para ${key}.`);
    writeFileSync(file, JSON.stringify(list));
  }
  const m = new Map(list.map(x => [norm(x.nome), { code: x.id, name: x.nome }]));
  mem.set(key, m);
  return m;
}

async function defaultFetch(url: string) {
  const r = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!r.ok) throw new Error(`IBGE HTTP ${r.status}`);
  return r.json();
}

/** Código IBGE pelo nome da cidade + UF. null se não achar (a nota fica bloqueada com aviso). */
export async function cityCode(dataDir: string, uf: string, city: string, fetcher?: (url: string) => Promise<any>) {
  const m = await municipios(dataDir, uf, fetcher);
  // "Campo Formoso (Presidente Dutra)": cidade antes do parêntese, distrito dentro
  const tries = [city, city.split('(')[0], city.match(/\(([^)]+)\)/)?.[1] ?? '', city.split(/\s+-\s+/)[0]];
  for (const t of tries) { const hit = t && m.get(norm(t)); if (hit) return hit; }
  return null;
}
