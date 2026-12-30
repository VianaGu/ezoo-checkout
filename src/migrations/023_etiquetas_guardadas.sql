-- Modelo de etiqueta próprio do TikTok por estação. NULL = igual ao do Mercado Livre (como era antes).
ALTER TABLE stations ADD COLUMN label_layout_tiktok TEXT;
-- Etiquetas guardadas do UpSeller (só a etiqueta; PDF em data/etiquetas, apagado depois de LABEL_RETENTION_DAYS).
-- Sem nome, endereço nem valores: só o necessário para achar a etiqueta.
CREATE TABLE IF NOT EXISTS saved_labels (
  up_number    TEXT PRIMARY KEY,        -- Nº de Pedido do UpSeller (UP...)
  order_number TEXT NOT NULL,           -- nº do pedido na plataforma
  platform     TEXT NOT NULL,
  shop         TEXT NOT NULL,           -- nome no Checkout quando reconhecida; senão o nome do UpSeller
  ordered_at   TEXT,
  tracking     TEXT,
  saved_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_saved_labels_ordered ON saved_labels(ordered_at);
CREATE INDEX IF NOT EXISTS idx_saved_labels_number ON saved_labels(order_number);
