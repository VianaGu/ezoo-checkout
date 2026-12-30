-- Impressões que o computador do servidor manda para uma estação (28/12/2026)
CREATE TABLE print_pushes (
  id INTEGER PRIMARY KEY, batch_id INTEGER NOT NULL REFERENCES print_batches(id), station_id INTEGER NOT NULL REFERENCES stations(id),
  status TEXT NOT NULL DEFAULT 'aguardando' CHECK (status IN ('aguardando','imprimindo','impressa','falhou')),
  total INTEGER NOT NULL, error TEXT, created_by INTEGER, created_at TEXT NOT NULL, claimed_at TEXT, finished_at TEXT);
CREATE INDEX ix_print_pushes_fila ON print_pushes(status, station_id);
