CREATE TABLE nfe_marketplace_delivery (
  document_id INTEGER PRIMARY KEY REFERENCES nfe_documents(id),
  status TEXT NOT NULL CHECK (status IN ('pendente','enviando','enviado','processando','erro')),
  attempts INTEGER NOT NULL DEFAULT 0,
  remote_ref TEXT,
  detail TEXT,
  updated_at TEXT NOT NULL
);
