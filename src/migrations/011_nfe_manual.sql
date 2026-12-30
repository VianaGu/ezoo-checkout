CREATE TABLE nfe_manual_orders (
  order_id INTEGER PRIMARY KEY REFERENCES orders(id),
  emitter_id INTEGER NOT NULL REFERENCES nfe_emitters(id),
  request_id TEXT NOT NULL UNIQUE,
  payload TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER NOT NULL REFERENCES users(id)
);
