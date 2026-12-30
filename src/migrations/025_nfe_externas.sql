-- Índice das notas emitidas em outro sistema (planilha de notas do UpSeller). Serve só para saber o pedido da loja e se a venda
-- já foi devolvida ou cancelada por lá; não é nota do Checkout e não permite emitir nada. Sem dado de cliente (nome, CPF, endereço).
CREATE TABLE IF NOT EXISTS nfe_externas (
  chave       TEXT PRIMARY KEY,
  cnpj        TEXT NOT NULL,
  serie       INTEGER NOT NULL,
  numero      INTEGER NOT NULL,
  tipo        TEXT NOT NULL CHECK (tipo IN ('venda','devolucao')),
  cancelada   INTEGER NOT NULL DEFAULT 0,
  pedido      TEXT NOT NULL,
  pedido_up   TEXT,
  loja        TEXT,
  valor_cent  INTEGER NOT NULL,
  emitida_em  TEXT,
  updated_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_nfe_externas_pedido ON nfe_externas(cnpj, pedido);
CREATE INDEX IF NOT EXISTS ix_nfe_externas_up ON nfe_externas(pedido_up);
