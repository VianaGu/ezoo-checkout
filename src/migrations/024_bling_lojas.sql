-- Qual conta do Bling (nome em C:\bling-mcp\contas.json) e qual loja dentro dela dá o comprador da nota de cada loja do Checkout.
-- Sem token nem dado de cliente. Sem linha = a loja não usa o Bling.
CREATE TABLE IF NOT EXISTS bling_lojas (
  shop_id INTEGER PRIMARY KEY REFERENCES shops(id),
  conta   TEXT NOT NULL,
  loja_id INTEGER NOT NULL
);
-- Ligações que estavam fixas no código
INSERT OR IGNORE INTO bling_lojas(shop_id, conta, loja_id)
  SELECT s.id, v.conta, v.loja FROM shops s JOIN (
    SELECT 'shopee' AS platform, 'alfa' AS name, 'alfa' AS conta, 900000001 AS loja
    UNION ALL SELECT 'shopee', 'omega pet', 'alfa', 900000002
    UNION ALL SELECT 'tiktok', 'omega pet', 'alfa', 900000003
    UNION ALL SELECT 'tiktok', 'alfa pet', 'alfa', 900000004
    UNION ALL SELECT 'shopee', 'beta', 'beta', 900000005
  ) v ON v.platform = s.platform AND v.name = lower(trim(s.name)) WHERE s.source = 'marketplaces';
