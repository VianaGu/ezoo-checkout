-- A etiqueta de SKU do UpSeller pode trazer o SKU no código de barras: o SKU do armazém também vale como código
INSERT OR IGNORE INTO product_barcodes(code, product_id, kind, units) SELECT upper(sku), id, 'SKU', 1 FROM products;
CREATE INDEX IF NOT EXISTS ix_barcode_code_upper ON product_barcodes(upper(code));
