-- NF-e (modelo 55) emitida direto na SEFAZ. Começa SEMPRE em homologação (ambiente 2).
-- Produção só depois de liberada explicitamente, emitente por emitente.
CREATE TABLE nfe_emitters (
  id INTEGER PRIMARY KEY,
  cnpj TEXT NOT NULL UNIQUE, razao TEXT NOT NULL, fantasia TEXT, ie TEXT NOT NULL,
  crt INTEGER NOT NULL CHECK (crt IN (1,2,3,4)),
  uf TEXT NOT NULL, cmun INTEGER NOT NULL, xmun TEXT NOT NULL,
  lgr TEXT NOT NULL, nro TEXT NOT NULL, cpl TEXT, bairro TEXT NOT NULL, cep TEXT NOT NULL, fone TEXT,
  serie INTEGER NOT NULL DEFAULT 1,
  next_number_homolog INTEGER NOT NULL DEFAULT 1, next_number_prod INTEGER NOT NULL DEFAULT 1,
  ambiente INTEGER NOT NULL DEFAULT 2 CHECK (ambiente IN (1,2)),
  producao_liberada_por INTEGER REFERENCES users(id), producao_liberada_em TEXT,
  -- regra fiscal padrão (definida pelo contador). Vazio = nota bloqueada.
  nat_op TEXT, cfop_dentro INTEGER, cfop_fora INTEGER, csosn INTEGER, cst_icms TEXT,
  cst_pis TEXT, cst_cofins TEXT, mod_frete INTEGER, t_pag TEXT,
  inf_cpl TEXT,
  cert_file TEXT, cert_validade TEXT,
  active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);

-- Qual CNPJ emite a nota de cada loja + dados do intermediador (marketplace)
CREATE TABLE shop_fiscal (
  shop_id INTEGER PRIMARY KEY REFERENCES shops(id),
  emitter_id INTEGER REFERENCES nfe_emitters(id),
  intermed_cnpj TEXT, intermed_id TEXT,
  emissao_ativa INTEGER NOT NULL DEFAULT 0);

-- Dados fiscais do produto/kit (NCM etc.). Sem NCM a nota é bloqueada.
ALTER TABLE products ADD COLUMN ncm TEXT;
ALTER TABLE products ADD COLUMN cest TEXT;
ALTER TABLE products ADD COLUMN origem INTEGER;
ALTER TABLE products ADD COLUMN gtin TEXT;
ALTER TABLE kits ADD COLUMN ncm TEXT;
ALTER TABLE kits ADD COLUMN cest TEXT;
ALTER TABLE kits ADD COLUMN origem INTEGER;

CREATE TABLE nfe_documents (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id),
  emitter_id INTEGER NOT NULL REFERENCES nfe_emitters(id),
  ambiente INTEGER NOT NULL, serie INTEGER NOT NULL, numero INTEGER NOT NULL,
  chave TEXT, c_nf TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('processando','autorizada','rejeitada','cancelada','denegada','erro')),
  cstat TEXT, motivo TEXT, protocolo TEXT, valor_total REAL, xml_file TEXT,
  tentativas INTEGER NOT NULL DEFAULT 1,
  created_by INTEGER REFERENCES users(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE (emitter_id, ambiente, serie, numero));
-- No máximo uma nota viva (processando/autorizada) por pedido e ambiente
CREATE UNIQUE INDEX ux_nfe_order_viva ON nfe_documents(order_id, ambiente) WHERE status IN ('processando','autorizada');
CREATE INDEX ix_nfe_order ON nfe_documents(order_id);
