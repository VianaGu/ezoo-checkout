-- Bancadas passam a imprimir de verdade pelo navegador (com o app aberto em modo quiosque imprime direto na impressora padrao)
UPDATE stations SET printer_driver = 'navegador' WHERE printer_driver = 'simulado' AND name IN ('Bancada 01', 'Bancada 02');
