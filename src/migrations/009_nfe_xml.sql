-- XML oficial da nota autorizada (nfeProc: NF-e assinada + protocolo) — é o documento de guarda legal e o que vai para o marketplace
ALTER TABLE nfe_documents ADD COLUMN proc_file TEXT;
