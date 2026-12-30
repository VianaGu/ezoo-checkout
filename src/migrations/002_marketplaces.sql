-- Etiqueta oficial do marketplace x etiqueta interna; arquivo gerado (apagado apos o prazo de retencao)
ALTER TABLE print_jobs ADD COLUMN label_source TEXT NOT NULL DEFAULT 'interna';
ALTER TABLE print_jobs ADD COLUMN label_file TEXT;
-- Erros parciais por conta na sincronizacao
ALTER TABLE sync_runs ADD COLUMN partial_errors TEXT;
-- Vinculo sugerido automaticamente (SKU do anuncio igual ao SKU fisico) ainda precisa de verificacao
ALTER TABLE sku_mappings ADD COLUMN suggested INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS ix_order_lines_sku ON order_lines(commercial_sku);
