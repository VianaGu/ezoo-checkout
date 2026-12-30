-- Lojas liberadas por login. Sem nenhuma linha = o usuário vê todas as lojas.
-- A loja é identificada por canal + nome (o mesmo nome pode existir em canais diferentes).
CREATE TABLE user_shops (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (user_id, platform, name));
