-- Nome simplificado (etiqueta/telas) e origem do cadastro
ALTER TABLE products ADD COLUMN short_name TEXT;
ALTER TABLE products ADD COLUMN short_name_manual INTEGER NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN source TEXT;
ALTER TABLE kits ADD COLUMN short_name TEXT;
ALTER TABLE kits ADD COLUMN short_name_manual INTEGER NOT NULL DEFAULT 0;
ALTER TABLE kits ADD COLUMN source TEXT;
-- Modelo de etiqueta próprio para a Shopee (padrão: lado a lado)
ALTER TABLE stations ADD COLUMN label_layout_shopee TEXT NOT NULL DEFAULT 'combinada';
