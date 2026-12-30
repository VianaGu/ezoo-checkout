-- Organizar o envio (marcar a coleta) sozinho depois que o marketplace aceita a nota. Desligado por padrão, por loja (29/12/2026)
ALTER TABLE shop_fiscal ADD COLUMN organizar_automatico INTEGER NOT NULL DEFAULT 0;
ALTER TABLE shop_fiscal ADD COLUMN organizar_automatico_desde TEXT;
CREATE TABLE envio_organizacao (
  package_id INTEGER PRIMARY KEY REFERENCES packages(id),
  status TEXT NOT NULL CHECK (status IN ('organizando','organizado','erro')),
  attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, updated_at TEXT NOT NULL);
