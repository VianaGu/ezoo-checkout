-- Esquema inicial (SQLite). Horarios sempre em UTC ISO-8601.
CREATE TABLE warehouses (id INTEGER PRIMARY KEY, name TEXT NOT NULL, external_id TEXT);
CREATE TABLE stations (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, warehouse_id INTEGER REFERENCES warehouses(id),
  printer_driver TEXT NOT NULL DEFAULT 'simulado', printer_name TEXT, label_format TEXT NOT NULL DEFAULT 'pdf',
  label_size TEXT NOT NULL DEFAULT '100x150', label_orientation TEXT NOT NULL DEFAULT 'retrato',
  auto_finalize INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE users (
  id INTEGER PRIMARY KEY, username TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('operador','supervisor','administrador')),
  pass_hash TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
CREATE TABLE auth_sessions (
  token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id), station_id INTEGER REFERENCES stations(id),
  warehouse_id INTEGER REFERENCES warehouses(id), created_at TEXT NOT NULL, expires_at TEXT NOT NULL);
CREATE TABLE shops (id INTEGER PRIMARY KEY, source TEXT NOT NULL, platform TEXT NOT NULL, external_id TEXT NOT NULL, name TEXT NOT NULL,
  UNIQUE(source, external_id));

-- Catalogo interno
CREATE TABLE products (
  id INTEGER PRIMARY KEY, sku TEXT NOT NULL UNIQUE, name TEXT NOT NULL, variant TEXT, image_url TEXT,
  unit_label TEXT NOT NULL DEFAULT 'un', active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
CREATE TABLE product_barcodes (
  code TEXT NOT NULL, product_id INTEGER NOT NULL REFERENCES products(id), kind TEXT NOT NULL DEFAULT 'EAN',
  units INTEGER NOT NULL DEFAULT 1 CHECK (units >= 1), PRIMARY KEY (code, product_id));
CREATE INDEX ix_barcode_code ON product_barcodes(code);
CREATE TABLE kits (id INTEGER PRIMARY KEY, sku TEXT NOT NULL UNIQUE, name TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE kit_versions (
  id INTEGER PRIMARY KEY, kit_id INTEGER NOT NULL REFERENCES kits(id), version INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, created_by INTEGER REFERENCES users(id), note TEXT,
  UNIQUE(kit_id, version));
CREATE UNIQUE INDEX ux_kit_active_version ON kit_versions(kit_id) WHERE active = 1;
CREATE TABLE kit_components (
  kit_version_id INTEGER NOT NULL REFERENCES kit_versions(id), product_id INTEGER NOT NULL REFERENCES products(id),
  qty INTEGER NOT NULL CHECK (qty >= 1), PRIMARY KEY (kit_version_id, product_id));
-- SKU comercial (marketplace) -> produto fisico OU kit. So vinculos verificados liberam conferencia.
CREATE TABLE sku_mappings (
  id INTEGER PRIMARY KEY, platform TEXT NOT NULL, commercial_sku TEXT NOT NULL,
  product_id INTEGER REFERENCES products(id), kit_id INTEGER REFERENCES kits(id),
  verified INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
  CHECK ((product_id IS NULL) <> (kit_id IS NULL)), UNIQUE(platform, commercial_sku));

-- Pedidos importados (sem nome/endereco de comprador: LGPD)
CREATE TABLE orders (
  id INTEGER PRIMARY KEY, source TEXT NOT NULL, shop_id INTEGER NOT NULL REFERENCES shops(id), external_id TEXT NOT NULL,
  order_number TEXT NOT NULL, platform TEXT NOT NULL, status TEXT NOT NULL, source_status TEXT,
  fulfill_external INTEGER NOT NULL DEFAULT 0, deadline_at TEXT, content_hash TEXT NOT NULL, synced_at TEXT NOT NULL,
  UNIQUE(source, shop_id, external_id));
CREATE INDEX ix_orders_number ON orders(order_number);
CREATE TABLE order_lines (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), external_line_id TEXT NOT NULL,
  commercial_sku TEXT NOT NULL, name TEXT NOT NULL, variant TEXT, image_url TEXT, qty INTEGER NOT NULL,
  UNIQUE(order_id, external_line_id));
CREATE TABLE packages (
  id INTEGER PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id), volume_no INTEGER NOT NULL, volume_total INTEGER NOT NULL,
  tracking_code TEXT, label_ref TEXT,
  check_status TEXT NOT NULL DEFAULT 'pendente' CHECK (check_status IN ('pendente','em_conferencia','conferido','excecao')),
  print_status TEXT NOT NULL DEFAULT 'nenhum' CHECK (print_status IN ('nenhum','na_fila','enviado','falhou')),
  ship_status TEXT NOT NULL DEFAULT 'nao_expedido', UNIQUE(order_id, volume_no));
CREATE INDEX ix_packages_tracking ON packages(tracking_code);
CREATE TABLE package_lines (package_id INTEGER NOT NULL REFERENCES packages(id), order_line_id INTEGER NOT NULL REFERENCES order_lines(id),
  qty INTEGER NOT NULL, PRIMARY KEY (package_id, order_line_id));

-- Conferencia
CREATE TABLE checkout_sessions (
  id INTEGER PRIMARY KEY, package_id INTEGER NOT NULL REFERENCES packages(id), user_id INTEGER NOT NULL REFERENCES users(id),
  station_id INTEGER REFERENCES stations(id),
  status TEXT NOT NULL CHECK (status IN ('ativa','concluida','abortada','excecao','expirada')),
  started_at TEXT NOT NULL, last_activity_at TEXT NOT NULL, finished_at TEXT, order_hash TEXT NOT NULL,
  error_count INTEGER NOT NULL DEFAULT 0, finish_note TEXT);
-- Sessao exclusiva por pacote ativo: garantida pelo banco
CREATE UNIQUE INDEX ux_one_active_session ON checkout_sessions(package_id) WHERE status = 'ativa';
CREATE TABLE checkout_lines (
  id INTEGER PRIMARY KEY, session_id INTEGER NOT NULL REFERENCES checkout_sessions(id), product_id INTEGER NOT NULL REFERENCES products(id),
  expected INTEGER NOT NULL, checked INTEGER NOT NULL DEFAULT 0 CHECK (checked <= expected), origin TEXT NOT NULL,
  UNIQUE(session_id, product_id));
CREATE TABLE scan_events (
  id INTEGER PRIMARY KEY, session_id INTEGER REFERENCES checkout_sessions(id), client_event_id TEXT NOT NULL UNIQUE,
  code TEXT NOT NULL, result TEXT NOT NULL, product_id INTEGER, units INTEGER NOT NULL DEFAULT 0, message TEXT,
  user_id INTEGER, station_id INTEGER, created_at TEXT NOT NULL);
CREATE INDEX ix_scan_session ON scan_events(session_id);
CREATE TABLE checkout_exceptions (
  id INTEGER PRIMARY KEY, session_id INTEGER REFERENCES checkout_sessions(id), package_id INTEGER NOT NULL REFERENCES packages(id),
  type TEXT NOT NULL, reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'aberta' CHECK (status IN ('aberta','resolvida')),
  requested_by INTEGER REFERENCES users(id), resolved_by INTEGER REFERENCES users(id), resolution TEXT,
  created_at TEXT NOT NULL, resolved_at TEXT);

-- Impressao
CREATE TABLE print_jobs (
  id INTEGER PRIMARY KEY, package_id INTEGER NOT NULL REFERENCES packages(id), session_id INTEGER REFERENCES checkout_sessions(id),
  is_reprint INTEGER NOT NULL DEFAULT 0, reason TEXT, format TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('na_fila','enviado','falhou')), confirmation TEXT NOT NULL DEFAULT 'sem_confirmacao_fisica',
  station_id INTEGER, created_by INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
-- Um unico trabalho "original" por conferencia (duplo clique/retry nao duplica)
CREATE UNIQUE INDEX ux_print_job_per_session ON print_jobs(session_id) WHERE is_reprint = 0;
CREATE TABLE print_attempts (
  id INTEGER PRIMARY KEY, job_id INTEGER NOT NULL REFERENCES print_jobs(id), attempt_no INTEGER NOT NULL,
  status TEXT NOT NULL, driver TEXT NOT NULL, error TEXT, user_id INTEGER, created_at TEXT NOT NULL, UNIQUE(job_id, attempt_no));

-- Auditoria e integracao
CREATE TABLE audit_events (
  id INTEGER PRIMARY KEY, at TEXT NOT NULL, user_id INTEGER, station_id INTEGER, action TEXT NOT NULL,
  entity TEXT, entity_id TEXT, details TEXT);
CREATE INDEX ix_audit_at ON audit_events(at);
CREATE TABLE sync_runs (
  id INTEGER PRIMARY KEY, provider TEXT NOT NULL, started_at TEXT NOT NULL, finished_at TEXT, status TEXT NOT NULL,
  imported INTEGER NOT NULL DEFAULT 0, updated INTEGER NOT NULL DEFAULT 0, error TEXT);
CREATE TABLE integration_outbox (
  id INTEGER PRIMARY KEY, kind TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE, payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'desabilitado', attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT, created_at TEXT NOT NULL);

-- Fonte simulada (MockOrderProvider): faz o papel do marketplace/UpSeller no modo simulado
CREATE TABLE mock_source_orders (external_id TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
