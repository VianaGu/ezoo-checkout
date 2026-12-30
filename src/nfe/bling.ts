// Dados do COMPRADOR pelo Bling (fonte padrão nas lojas ligadas em bling_lojas); o que a Shopee/TikTok entregou fica de reserva.
// Só leitura. Itens, frete e valores continuam vindo do marketplace. O comprador não é gravado nem registrado em log.
// O token é o do conector (C:\bling-mcp\contas.json), lido e renovado no próprio lugar: nunca copiar para esta pasta (OneDrive).
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { HttpError, httpJson } from '../channels/http.ts';
import { ufFromName, type Buyer, type FiscalSource } from './fonte.ts';
import type { DB } from '../db.ts';
import { AppError } from '../domain/errors.ts';
import { UF_CODE, validaCNPJ, validaCPF } from './montar.ts';

const API = 'https://api.bling.com.br/Api/v3';
/** Conta do Bling (nome em contas.json) e loja (canal de venda) nela que atendem uma loja do Checkout: tabela bling_lojas, editada em Conexões. */
export type LigacaoBling = { conta: string; loja: number };
/** Plataformas que podem usar o Bling. No Mercado Livre o nº do Checkout (pedido ou pacote) é o mesmo do Bling (conferido em 36 pedidos, 24/12/2026). */
export const PLATAFORMAS_BLING = ['shopee', 'tiktok', 'mercado'];
export function ligacaoDaLoja(db: DB, shopId: number): LigacaoBling | null {
  const r = db.prepare('SELECT b.conta, b.loja_id FROM bling_lojas b JOIN shops s ON s.id = b.shop_id WHERE b.shop_id = ? AND s.platform IN (SELECT value FROM json_each(?))').get(shopId, JSON.stringify(PLATAFORMAS_BLING)) as any;
  return r ? { conta: r.conta, loja: Number(r.loja_id) } : null;
}
const digits = (s: unknown) => String(s ?? '').replace(/\D/g, '');
const arquivo = () => join(process.env.BLING_DIR || 'C:/bling-mcp', 'contas.json');

/** Comprador pronto para a nota: nada com asterisco, documento válido e endereço inteiro. */
export function compradorCompleto(b: Buyer | null): b is Buyer {
  if (!b || [b.name, b.doc, b.street, b.number, b.complement, b.district, b.city, b.uf, b.cep].some(v => String(v ?? '').includes('*'))) return false;
  return (b.docType === 'CPF' ? validaCPF(b.doc) : validaCNPJ(b.doc)) && [b.name, b.street, b.district, b.city].every(v => !!v?.trim())
    && !!UF_CODE[b.uf] && digits(b.cep).length === 8;
}

// ------------------------------------------------------------------ token (arquivo dividido com o conector do Claude)
const lerContas = () => JSON.parse(readFileSync(arquivo(), 'utf8').replace(/^\uFEFF/, ''));
function gravarContas(contas: any) {
  const tmp = arquivo() + '.checkout.tmp';
  writeFileSync(tmp, JSON.stringify(contas, null, 2)); renameSync(tmp, arquivo());
}
async function pedirToken(app: { client_id: string; client_secret: string }, dados: Record<string, string>): Promise<any> {
  const d = await httpJson(`${API}/oauth/token`, {
    method: 'POST', retries: 0, timeoutMs: 15_000,
    headers: { Authorization: 'Basic ' + Buffer.from(`${app.client_id}:${app.client_secret}`).toString('base64'), 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'enable-jwt': '1' },
    body: new URLSearchParams(dados).toString(),
  });
  if (!d?.access_token) throw new Error('resposta sem token');
  return d;
}
function comToken(conta: any, d: any) {
  const agora = Math.floor(Date.now() / 1000);
  const nova = { ...conta, access_token: d.access_token, expira_em: agora + (Number(d.expires_in) || 21600) - 300 };
  if (d.refresh_token && d.refresh_token !== nova.refresh_token) { nova.refresh_token = d.refresh_token; nova.refresh_obtido_em = agora; }
  return nova;
}
const renovando = new Map<string, Promise<string>>();

async function renovar(nome: string, usado: string): Promise<string> {
  const conta = lerContas()[nome];
  if (conta.access_token !== usado) return conta.access_token; // o conector já renovou
  try {
    const d = await pedirToken(conta, { grant_type: 'refresh_token', refresh_token: conta.refresh_token });
    const contas = lerContas();
    contas[nome] = comToken(contas[nome], d);
    gravarContas(contas);
    return contas[nome].access_token;
  } catch (err) {
    const atual = lerContas()[nome].access_token;
    if (atual !== usado) return atual;
    throw err;
  }
}

async function token(nome: string, recusado?: string): Promise<string> {
  const c = lerContas()[nome];
  if (!c) throw new Error(`conta ${nome} não conectada`);
  if (c.access_token !== recusado && Date.now() / 1000 < Number(c.expira_em ?? 0)) return c.access_token;
  let r = renovando.get(nome);
  if (!r) renovando.set(nome, r = renovar(nome, c.access_token).finally(() => { renovando.delete(nome); }));
  return r;
}

async function get(nome: string, path: string): Promise<any> {
  const chamar = (t: string) => httpJson(API + path, { timeoutMs: 10_000, retries: 1, headers: { Authorization: `Bearer ${t}`, 'enable-jwt': '1', Accept: 'application/json' } });
  const t = await token(nome);
  try { return await chamar(t); }
  catch (err) { if (!(err instanceof HttpError && err.status === 401)) throw err; return chamar(await token(nome, t)); }
}

// ------------------------------------------------------------------ pedido
async function pedidoNoBling(conta: string, lojaId: number, numero: string): Promise<any | null> {
  const lista = (await get(conta, `/pedidos/vendas?${new URLSearchParams({ 'numerosLojas[]': numero, limite: '10' })}`))?.data ?? [];
  // Confere número e loja: se o filtro for ignorado, viriam pedidos de outros compradores
  const iguais = lista.filter((p: any) => String(p.numeroLoja) === numero && Number(p.loja?.id) === lojaId);
  if (iguais.length !== 1) return null;
  const pedido = (await get(conta, `/pedidos/vendas/${iguais[0].id}`))?.data;
  return pedido && String(pedido.numeroLoja) === numero && Number(pedido.loja?.id) === lojaId ? pedido : null;
}

/** Nota ligada ao pedido no Bling que impede emitir outra, ou null. Apagada (404), cancelada ou rejeitada não impede; as demais são de outro emissor. */
async function notaNoBling(conta: string, id: unknown): Promise<string | null> {
  if (!Number(id)) return null;
  let n: any;
  try { n = (await get(conta, `/nfe/${id}`))?.data; } catch (err) { if (err instanceof HttpError && err.status === 404) return null; throw err; }
  const s = Number(n?.situacao);
  if (s === 2 || s === 4) return null;
  return `NF-e${n?.numero ? ` ${n.numero} série ${n.serie}` : ''} ${s === 1 ? 'ainda não enviada (rascunho; apague lá se for emitir por aqui)' : 'já emitida'} no Bling`;
}

function compradorDoPedido(p: any): Buyer {
  const doc = digits(p.contato?.numeroDocumento); const e = p.transporte?.etiqueta ?? {};
  // Nome e documento sempre do contato: o nome da etiqueta é de quem recebe, que pode ser outra pessoa
  return {
    docType: doc.length === 14 ? 'CNPJ' : 'CPF', doc, name: String(p.contato?.nome ?? '').trim(),
    street: String(e.endereco ?? '').trim(), number: String(e.numero ?? '').trim() || 'S/N', complement: String(e.complemento ?? '').trim().slice(0, 60) || undefined,
    district: String(e.bairro ?? '').trim(), city: String(e.municipio ?? '').trim(), uf: ufFromName(String(e.uf ?? '')), cep: digits(e.cep),
  };
}

/** Comprador pelo Bling por padrão; se o Bling não entregar, vale o do marketplace. Nunca lança erro: sem nenhum dos dois, a nota fica bloqueada. */
export async function completarComprador(source: FiscalSource, noBling: LigacaoBling | null, percentualBps: number | null): Promise<{ source: FiscalSource; aviso?: string }> {
  const doComprador = source.buyerProblems ?? [];
  if (!noBling || (source.existingInvoice && !doComprador.length) || source.problems.some(p => !doComprador.includes(p)) || !existsSync(arquivo())) return { source };
  // O Mercado Livre não mascara: sem problema apontado, o comprador dele vale e montar.ts confere os campos, como antes do Bling
  const doMarketplace = !source.problems.length && (source.platform === 'mercado' || compradorCompleto(source.buyer)) ? source.buyer : null;
  const semBling = (motivo: string) => doMarketplace
    ? { source, aviso: `Dados do comprador vindos do marketplace. ${motivo}` }
    : { source: { ...source, problems: [...source.problems, motivo] } };
  try {
    const pedido = await pedidoNoBling(noBling.conta, noBling.loja, source.orderRef);
    if (!pedido) return semBling('Pedido não encontrado no Bling.');
    // Sem conseguir conferir a nota, não emite: evita duas notas da mesma venda
    let existingInvoice = source.existingInvoice; let naoConferida: string[] = [];
    if (!existingInvoice) try { existingInvoice = await notaNoBling(noBling.conta, pedido.notaFiscal?.id); }
    catch { naoConferida = ['Não consegui conferir no Bling se este pedido já tem nota. Tente de novo.']; }
    source = { ...source, existingInvoice, problems: [...source.problems, ...naoConferida] };
    const buyer = compradorDoPedido(pedido);
    if (!compradorCompleto(buyer)) return semBling('O Bling não tem os dados completos do comprador.');
    const difere = doMarketplace && digits(doMarketplace.doc) !== buyer.doc ? ' Atenção: o CPF/CNPJ do Bling é diferente do informado pelo marketplace.' : '';
    // O pedido do Bling não traz a inscrição estadual: mantém a do marketplace quando é o mesmo CNPJ (muda o indIEDest da nota)
    if (source.buyer?.ie && digits(source.buyer.doc) === buyer.doc) buyer.ie = source.buyer.ie;
    return { source: { ...source, buyer, problems: source.problems.filter(p => !doComprador.includes(p)) }, aviso: `Dados do comprador vindos do Bling.${difere}` };
  } catch (err) {
    return semBling(`Não consegui consultar o Bling${err instanceof HttpError ? ` (HTTP ${err.status})` : ''}.`);
  }
}

// ------------------------------------------------------------------ tela Conexões (administrador)
/** Contas e lojas para a tela. Nunca devolve chave, segredo nem token. */
export function blingView(db: DB) {
  let contas: any = {}; let erro: string | null = null;
  if (existsSync(arquivo())) try { contas = lerContas(); } catch { erro = 'Não consegui ler o arquivo de contas do Bling.'; }
  return {
    dir: process.env.BLING_DIR || 'C:/bling-mcp', found: existsSync(process.env.BLING_DIR || 'C:/bling-mcp'), erro,
    contas: Object.entries<any>(contas).map(([nome, c]) => ({ nome, empresa: c.empresa?.nome ?? null, cnpj: c.empresa?.cnpj ?? null,
      acessoAte: c.refresh_obtido_em ? new Date((Number(c.refresh_obtido_em) + 30 * 86400) * 1000).toISOString() : null })),
    lojas: db.prepare(`SELECT s.id, s.platform, s.name, b.conta FROM shops s LEFT JOIN bling_lojas b ON b.shop_id = s.id
      WHERE s.source = 'marketplaces' AND s.platform IN (SELECT value FROM json_each(?)) ORDER BY s.platform, s.name`).all(JSON.stringify(PLATAFORMAS_BLING)) as any[],
  };
}

const erroBling = (e: any) => `Bling: ${e instanceof HttpError ? `HTTP ${e.status}${e.status === 403 ? ' (falta marcar o escopo no app)' : ''}` : 'sem resposta'}.`;
/** Autorizações começadas na tela, só em memória: as chaves só vão para o arquivo depois que o Bling aceita o código. */
const pendentes = new Map<string, { client_id: string; client_secret: string; state: string; ate: number }>();

export function linkBling(nome: string, clientId: string, clientSecret: string): string {
  if (!existsSync(process.env.BLING_DIR || 'C:/bling-mcp')) throw new AppError('BLING', 'A pasta do conector do Bling não existe neste servidor.', 400);
  let id = clientId.trim(); let segredo = clientSecret.trim();
  if (!id && !segredo) {
    const atual = existsSync(arquivo()) ? lerContas()[nome] : null;
    if (!atual) throw new AppError('APP', 'Preencha o Client ID e o Client Secret do app desta empresa.', 400);
    id = atual.client_id; segredo = atual.client_secret;
  }
  if (![id, segredo].every(v => /^[\x21-\x7e]{10,200}$/.test(v))) throw new AppError('APP', 'Client ID ou Client Secret incompleto. Copie de novo do app no Bling.', 400);
  const state = randomBytes(16).toString('hex');
  pendentes.set(nome, { client_id: id, client_secret: segredo, state, ate: Date.now() + 15 * 60_000 });
  return `https://www.bling.com.br/Api/v3/oauth/authorize?${new URLSearchParams({ response_type: 'code', client_id: id, state })}`;
}

export async function conectarBling(nome: string, colado: string) {
  const p = pendentes.get(nome);
  if (!p || p.ate < Date.now()) { pendentes.delete(nome); throw new AppError('BLING', 'A autorização venceu. Comece de novo em Conectar conta Bling.', 400); }
  let code = colado.trim();
  if (/^https?:/i.test(code)) {
    let q; try { q = new URL(code).searchParams; } catch { throw new AppError('CODIGO', 'Endereço inválido.', 400); }
    if (q.get('state') !== p.state) throw new AppError('CODIGO', 'Este endereço é de outra autorização. Use o link gerado agora.', 400);
    code = q.get('code') ?? '';
  }
  if (!/^[A-Za-z0-9._~\-=+/]{10,2048}$/.test(code)) throw new AppError('CODIGO', 'Código inválido. Copie o código inteiro da página.', 400);
  let d; try { d = await pedirToken(p, { grant_type: 'authorization_code', code }); }
  catch (e) { throw new AppError('BLING', `O Bling não aceitou o código (ele vence rápido) ou as chaves. Abra o link e autorize de novo. ${erroBling(e)}`, 400); }
  let emp: any;
  try { emp = (await httpJson(`${API}/empresas/me/dados-basicos`, { timeoutMs: 10_000, retries: 1, headers: { Authorization: `Bearer ${d.access_token}`, 'enable-jwt': '1', Accept: 'application/json' } }))?.data; }
  catch (e) { throw new AppError('BLING', `Não consegui confirmar qual empresa autorizou, então nada foi salvo. Marque o escopo Dados básicos da empresa. ${erroBling(e)}`, 400); }
  const cnpj = digits(emp?.cnpj);
  if (!cnpj) throw new AppError('BLING', 'O Bling não informou o CNPJ da empresa, então nada foi salvo.', 400);
  const contas = existsSync(arquivo()) ? lerContas() : {};
  // Navegador logado na empresa errada trocaria o Bling das lojas sem ninguém perceber
  const antes = digits(contas[nome]?.empresa?.cnpj);
  if (antes && antes !== cnpj) throw new AppError('BLING', `Você autorizou ${emp.nome}, mas a conta "${nome}" é de ${contas[nome].empresa.nome}. Nada foi salvo. Use uma janela anônima e entre no Bling certo.`, 409);
  const outra = Object.keys(contas).find(k => k !== nome && digits(contas[k].empresa?.cnpj) === cnpj);
  if (outra) throw new AppError('BLING', `${emp.nome} já está conectada como "${outra}". Nada foi salvo.`, 409);
  const quando = new Date(); const dois = (n: number) => String(n).padStart(2, '0');
  contas[nome] = comToken({ client_id: p.client_id, client_secret: p.client_secret, empresa: { id: emp.id, nome: emp.nome, cnpj: emp.cnpj, email: emp.email },
    autorizado_em: `${quando.getFullYear()}-${dois(quando.getMonth() + 1)}-${dois(quando.getDate())} ${dois(quando.getHours())}:${dois(quando.getMinutes())}` }, d);
  gravarContas(contas); pendentes.delete(nome);
  return { conta: nome, empresa: emp.nome as string, cnpj: emp.cnpj as string };
}

export async function testarBling(nome: string) {
  if (!existsSync(arquivo()) || !lerContas()[nome]) throw new AppError('NAO_ENCONTRADO', 'Conta do Bling não encontrada.', 404);
  try { await get(nome, '/pedidos/vendas?limite=1'); } catch (e) { throw new AppError('BLING', erroBling(e), 502); }
  return { info: `Bling ${nome} respondeu e deixa ler os pedidos.` };
}

/** Liga a loja a uma conta. A loja dentro do Bling é descoberta pelos próprios pedidos: mesmo número nos dois lados. */
export async function ligarLoja(db: DB, shopId: number, conta: string) {
  const loja = db.prepare("SELECT id, platform, name FROM shops WHERE id = ? AND source = 'marketplaces'").get(shopId) as any;
  if (!loja || !PLATAFORMAS_BLING.includes(loja.platform)) throw new AppError('LOJA', 'Só lojas da Shopee, do TikTok e do Mercado Livre usam o Bling.', 400);
  if (!conta) { db.prepare('DELETE FROM bling_lojas WHERE shop_id = ?').run(shopId); return { loja: loja.name, conta: null, conferidos: 0 }; }
  if (!existsSync(arquivo()) || !lerContas()[conta]) throw new AppError('NAO_ENCONTRADO', 'Conta do Bling não encontrada.', 404);
  const numeros = (db.prepare("SELECT order_number AS n FROM orders WHERE shop_id = ? AND source = 'marketplaces' ORDER BY id DESC LIMIT 15").all(shopId) as any[]).map(r => String(r.n));
  if (!numeros.length) throw new AppError('BLING', 'Esta loja ainda não tem pedidos no Checkout para conferir com o Bling.', 400);
  const achadas = new Set<number>(); let conferidos = 0;
  try {
    for (const n of numeros) {
      const iguais = ((await get(conta, `/pedidos/vendas?${new URLSearchParams({ 'numerosLojas[]': n, limite: '10' })}`))?.data ?? []).filter((x: any) => String(x.numeroLoja) === n && Number(x.loja?.id) > 0);
      for (const x of iguais) achadas.add(Number(x.loja.id));
      if (iguais.length && ++conferidos >= 3) break;
      await new Promise(r => setTimeout(r, 350)); // o Bling aceita 3 consultas por segundo
    }
  } catch (e) { throw new AppError('BLING', erroBling(e), 502); }
  if (!achadas.size) throw new AppError('BLING', `Nenhum dos últimos ${numeros.length} pedidos desta loja está no Bling "${conta}". Confira se é a conta certa. Nada foi alterado.`, 400);
  if (achadas.size > 1) throw new AppError('BLING', 'Os pedidos desta loja aparecem em mais de uma loja no Bling. Nada foi alterado.', 400);
  db.prepare('INSERT INTO bling_lojas(shop_id, conta, loja_id) VALUES (?,?,?) ON CONFLICT(shop_id) DO UPDATE SET conta = excluded.conta, loja_id = excluded.loja_id').run(shopId, conta, [...achadas][0]);
  return { loja: loja.name, conta, conferidos };
}
