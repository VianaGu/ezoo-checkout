-- CFOP interestadual diferente quando o comprador é empresa (CNPJ). Ex.: PF 6108 / PJ 6102. Vazio = usa cfop_fora.
ALTER TABLE tax_classes ADD COLUMN cfop_fora_pj INTEGER;
