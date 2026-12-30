-- Etiqueta impressa fora do Checkout (ex.: UpSeller "Para Retirada"), marcada pela importação na tela de Pedidos.
ALTER TABLE orders ADD COLUMN printed_outside_at TEXT;
