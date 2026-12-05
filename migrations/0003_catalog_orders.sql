-- Piece 3: catalog details and the New Order choices.
ALTER TABLE products ADD COLUMN category TEXT;      -- Lips | Eyes | Face | Skincare | Tools | Other
ALTER TABLE products ADD COLUMN line TEXT;          -- "LipSense Liquid Lip Color"; shades share a line
ALTER TABLE products ADD COLUMN shade TEXT;         -- "Bella"
ALTER TABLE products ADD COLUMN sku TEXT;
CREATE INDEX products_by_sku ON products(distributor_id, sku);

ALTER TABLE orders ADD COLUMN number INTEGER;       -- friendly order number, per distributor
ALTER TABLE orders ADD COLUMN delivery TEXT;        -- shipped | local | pickup
ALTER TABLE orders ADD COLUMN payment TEXT;         -- square_invoice | already_paid
ALTER TABLE orders ADD COLUMN promo TEXT;

UPDATE orders SET number = (
  SELECT n FROM (SELECT id, 1000 + ROW_NUMBER() OVER (PARTITION BY distributor_id ORDER BY sold_on, created_at, id) AS n FROM orders) x
   WHERE x.id = orders.id);
CREATE UNIQUE INDEX orders_by_number ON orders(distributor_id, number);
