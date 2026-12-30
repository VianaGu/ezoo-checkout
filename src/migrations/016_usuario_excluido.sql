-- Exclusão de usuário: o registro fica (o histórico de conferências e auditoria aponta para ele),
-- mas some da lista, não entra mais e libera o nome de usuário para ser usado de novo.
ALTER TABLE users ADD COLUMN deleted_at TEXT;
