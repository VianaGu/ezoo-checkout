-- Navegador que mandou a impressão: ele nunca pega o próprio envio (28/12/2026)
ALTER TABLE print_pushes ADD COLUMN origem TEXT;
