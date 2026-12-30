-- NF-e de devolução (entrada, finNFe 4) que referencia uma nota de venda autorizada.
ALTER TABLE nfe_documents ADD COLUMN finalidade TEXT NOT NULL DEFAULT 'venda' CHECK (finalidade IN ('venda','devolucao'));
ALTER TABLE nfe_documents ADD COLUMN ref_document_id INTEGER REFERENCES nfe_documents(id);
ALTER TABLE nfe_documents ADD COLUMN ref_chave TEXT;
-- Uma nota de venda viva por pedido/ambiente; a devolução não ocupa esse lugar.
DROP INDEX ux_nfe_order_viva;
CREATE UNIQUE INDEX ux_nfe_order_viva ON nfe_documents(order_id, ambiente) WHERE status IN ('processando','autorizada') AND finalidade = 'venda';
-- Uma devolução viva por nota de venda (evita devolver duas vezes no clique duplo).
CREATE UNIQUE INDEX ux_nfe_devolucao_viva ON nfe_documents(ref_document_id) WHERE status IN ('processando','autorizada') AND finalidade = 'devolucao';
-- Regra fiscal da devolução (vem do contador; vazio bloqueia a emissão).
ALTER TABLE nfe_emitters ADD COLUMN dev_nat_op TEXT;
ALTER TABLE nfe_emitters ADD COLUMN dev_cfop_dentro INTEGER;
ALTER TABLE nfe_emitters ADD COLUMN dev_cfop_fora INTEGER;
ALTER TABLE nfe_emitters ADD COLUMN dev_csosn INTEGER;
ALTER TABLE nfe_emitters ADD COLUMN dev_cst_pis TEXT;
ALTER TABLE nfe_emitters ADD COLUMN dev_cst_cofins TEXT;
ALTER TABLE tax_classes ADD COLUMN dev_nat_op TEXT;
ALTER TABLE tax_classes ADD COLUMN dev_cfop_dentro INTEGER;
ALTER TABLE tax_classes ADD COLUMN dev_cfop_fora INTEGER;
ALTER TABLE tax_classes ADD COLUMN dev_csosn INTEGER;
ALTER TABLE tax_classes ADD COLUMN dev_cst_pis TEXT;
ALTER TABLE tax_classes ADD COLUMN dev_cst_cofins TEXT;
