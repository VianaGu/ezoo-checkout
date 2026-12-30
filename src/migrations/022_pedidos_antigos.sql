-- Aba "Pedidos antigos": pedidos puxados da loja (qualquer situação) ficam salvos aqui, SEPARADOS de orders,
-- para não aparecerem nas outras abas, contadores, NF-e nem na sincronização. Sem nome/endereço do comprador.
CREATE TABLE IF NOT EXISTS old_orders (
  external_id   TEXT PRIMARY KEY,
  account_key   TEXT NOT NULL,          -- canal:conta (ex.: shopee:beta)
  platform      TEXT NOT NULL,
  shop          TEXT NOT NULL,
  order_number  TEXT NOT NULL,
  created_at    TEXT,                   -- data da compra
  status        TEXT NOT NULL,          -- pronto | expedido | cancelado | fora_escopo
  status_text   TEXT,
  source_status TEXT,
  data          TEXT NOT NULL,          -- JSON da linha (itens, rastreio, pacote)
  fetched_at    TEXT NOT NULL           -- última vez que foi puxado da loja
);
CREATE INDEX IF NOT EXISTS idx_old_orders_created ON old_orders(created_at);
CREATE INDEX IF NOT EXISTS idx_old_orders_number ON old_orders(order_number);
