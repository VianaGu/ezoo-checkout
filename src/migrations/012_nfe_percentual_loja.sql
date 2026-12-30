-- Pontos-base: 8750 representa 87,50%. NULL mantém o cálculo integral.
ALTER TABLE shop_fiscal ADD COLUMN valor_percentual_bps INTEGER
  CHECK (valor_percentual_bps BETWEEN 1 AND 10000);
