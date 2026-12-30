ALTER TABLE shop_fiscal ADD COLUMN emissao_automatica INTEGER NOT NULL DEFAULT 0;
ALTER TABLE shop_fiscal ADD COLUMN emissao_automatica_desde TEXT;

-- A data de entrada local permite iniciar a automação sem faturar retroativamente
-- pedidos que já estavam aguardando quando o administrador ligou a opção.
ALTER TABLE orders ADD COLUMN first_seen_at TEXT;

CREATE TABLE nfe_auto_queue (
  order_id INTEGER PRIMARY KEY REFERENCES orders(id),
  status TEXT NOT NULL CHECK (status IN ('pendente','processando','emitida','bloqueada')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX ix_nfe_auto_queue_work ON nfe_auto_queue(status, updated_at);
