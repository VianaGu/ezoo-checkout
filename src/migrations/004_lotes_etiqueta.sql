-- Lotes de impressão: várias etiquetas num único documento (contador n/N, código do lote, data/hora)
CREATE TABLE print_batches (
  id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, total INTEGER NOT NULL, station_id INTEGER, created_by INTEGER,
  status TEXT NOT NULL DEFAULT 'na_fila', created_at TEXT NOT NULL, printed_at TEXT);
ALTER TABLE print_jobs ADD COLUMN batch_id INTEGER REFERENCES print_batches(id);
ALTER TABLE print_jobs ADD COLUMN batch_seq INTEGER;
-- Modelo da etiqueta por estação: 'combinada' (oficial + painel de itens, padrão) ou 'separada' (oficial inteira + página de itens)
ALTER TABLE stations ADD COLUMN label_layout TEXT NOT NULL DEFAULT 'combinada';
