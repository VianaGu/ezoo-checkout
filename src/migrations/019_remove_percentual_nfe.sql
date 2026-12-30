-- 09/12/2026: percentual por loja removido a pedido do dono. A NF-e volta a sair sempre com o valor integral da venda.
-- A coluna fica (SQLite não remove coluna com CHECK), mas é zerada e o código não lê mais.
UPDATE shop_fiscal SET valor_percentual_bps = NULL WHERE valor_percentual_bps IS NOT NULL;
