-- Classes de impostos: conjunto reaproveitável de regra fiscal (definido pelo contador) usado pelas contas NF-e.
CREATE TABLE tax_classes (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE,
  crt_alvo INTEGER,            -- regime a que se destina (1 Simples, 3 Normal); só informativo/validação
  nat_op TEXT, cfop_dentro INTEGER, cfop_fora INTEGER, csosn INTEGER, cst_icms TEXT,
  cst_pis TEXT, cst_cofins TEXT, mod_frete INTEGER, t_pag TEXT, inf_cpl TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
ALTER TABLE nfe_emitters ADD COLUMN tax_class_id INTEGER REFERENCES tax_classes(id);
-- Valor da NF-e = produtos + frete do comprador (se marcado) − desconto. Não existe percentual nem dedução de comissão.
ALTER TABLE shop_fiscal ADD COLUMN inclui_frete INTEGER NOT NULL DEFAULT 1;
