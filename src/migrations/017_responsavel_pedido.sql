-- Responsável pelo pedido, escolhido na tela de Pedidos e impresso no topo da etiqueta.
ALTER TABLE orders ADD COLUMN responsible TEXT;
