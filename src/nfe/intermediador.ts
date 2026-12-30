// Intermediador da NF-e (grupo infIntermed): CNPJ do marketplace + identificação da loja nele.
// O CNPJ é fixo por plataforma (conferido na base pública da Receita em 09/12/2026);
// a identificação (idCadIntTran) vem da API da própria conta.
import type { DB } from '../db.ts';
import { audit, now } from '../db.ts';
import type { MarketplacesProvider } from '../providers/marketplaces.ts';

export const INTERMEDIADOR_CNPJ: Record<string, string> = {
  mercado: '03007331000141', // MERCADO LIVRE BRASIL LTDA
  shopee: '35635824000112',  // SHPS TECNOLOGIA E SERVICOS LTDA.
  amazon: '15436940000103',  // AMAZON SERVICOS DE VAREJO DO BRASIL LTDA.
};

/** Identificação da loja no marketplace, lida da API da conta (apelido no ML, nome da loja na Shopee). */
export async function idDaLojaNaApi(prov: MarketplacesProvider | null, platform: string, shopName: string): Promise<string | null> {
  if (!prov) return null;
  if (platform === 'mercado') {
    const acc = prov.broker.account('mercadolivre', shopName); if (!acc) return null;
    const me = await prov.ml.get(acc, '/users/me');
    return String(me?.nickname ?? '').trim() || (me?.id ? String(me.id) : null);
  }
  if (platform === 'shopee') {
    const acc = prov.broker.account('shopee', shopName); if (!acc) return null;
    const info = await prov.sp.call(acc, 'GET', 'shop/get_shop_info');
    return String(info?.shop_name ?? '').trim() || (acc.external_id ? String(acc.external_id) : null);
  }
  // TikTok: identificação = nome da loja no TikTok Shop (o mesmo do Checkout). O CNPJ do intermediador fica em Lojas associadas.
  if (platform === 'tiktok') return shopName || null;
  return null;
}

/** Sugestão para a tela: CNPJ fixo + identificação pela API. Erro da API não impede o CNPJ. */
export async function sugestaoIntermediador(prov: MarketplacesProvider | null, platform: string, shopName: string) {
  let id: string | null = null; let erro: string | null = null;
  try { id = await idDaLojaNaApi(prov, platform, shopName); } catch (e: any) { erro = e?.message ?? String(e); }
  if (!prov && !id) erro = 'Disponível só no modo Pedidos reais.';
  return { cnpj: INTERMEDIADOR_CNPJ[platform] ?? null, id: id ? id.slice(0, 60) : null, erro };
}

/** Na prévia/emissão: completa o que faltar e grava na loja, para não consultar de novo. */
export async function completarIntermediador(db: DB, prov: MarketplacesProvider | null, o: any) {
  if (o.source === 'manual_fiscal') return;
  const antes = { cnpj: o.intermed_cnpj, id: o.intermed_id };
  if (!o.intermed_cnpj && INTERMEDIADOR_CNPJ[o.platform]) o.intermed_cnpj = INTERMEDIADOR_CNPJ[o.platform];
  if (!o.intermed_id) { try { o.intermed_id = (await idDaLojaNaApi(prov, o.platform, o.shop_name))?.slice(0, 60) ?? null; } catch { /* a prévia mostra o problema */ } }
  if (o.intermed_cnpj !== antes.cnpj || o.intermed_id !== antes.id) {
    db.prepare('UPDATE shop_fiscal SET intermed_cnpj = coalesce(intermed_cnpj, ?), intermed_id = coalesce(intermed_id, ?) WHERE shop_id = ?')
      .run(o.intermed_cnpj ?? null, o.intermed_id ?? null, o.shop_id);
    audit(db, { userId: null, action: 'nfe.intermediador_api', entity: 'shop', entityId: o.shop_id, details: { cnpj: o.intermed_cnpj, id: o.intermed_id, em: now() } });
  }
}
