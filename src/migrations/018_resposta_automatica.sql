-- Resposta automática fora do expediente (ML perguntas, ML pós-venda, chat Shopee).
-- A configuração fica em settings (chave 'autoreply'). Aqui fica o registro do que foi respondido/simulado/pulado.
-- "Uma vez por conversa": a chave única impede responder de novo a mesma conversa no mesmo período fora do expediente.
-- Dados do comprador: só o apelido/ID do marketplace e um trecho curto da mensagem; linhas com mais de 90 dias são apagadas.
CREATE TABLE autoreply_log (
  id INTEGER PRIMARY KEY,
  created_at TEXT NOT NULL,
  window_start TEXT NOT NULL,
  simulated INTEGER NOT NULL DEFAULT 0,
  channel TEXT NOT NULL,
  account TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref TEXT NOT NULL,
  buyer TEXT,
  excerpt TEXT,
  message_at TEXT,
  reply TEXT,
  status TEXT NOT NULL,
  detail TEXT,
  UNIQUE (channel, account, ref, window_start, simulated)
);
CREATE INDEX autoreply_log_created ON autoreply_log(created_at);
