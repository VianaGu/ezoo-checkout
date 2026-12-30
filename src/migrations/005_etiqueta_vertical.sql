-- Novo modelo padrão: etiqueta em pé, tabela de itens em cima e etiqueta oficial embaixo
UPDATE stations SET label_layout = 'vertical' WHERE label_layout = 'combinada';
