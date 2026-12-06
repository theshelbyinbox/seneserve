-- Piece 8: paste a SeneGence invoice.
-- PV is kept in whole hundredths, like money in cents: 27.5 PV is saved as 2750, so totals never drift.

ALTER TABLE products ADD COLUMN pv_x100 INTEGER;          -- PV per unit, from the latest pasted invoice
ALTER TABLE products ADD COLUMN wholesale_cents INTEGER;  -- what one unit cost her, from her latest stock order
ALTER TABLE products ADD COLUMN wholesale_on TEXT;        -- date of that order

CREATE TABLE senegence_orders (
  id               TEXT PRIMARY KEY,
  distributor_id   TEXT NOT NULL REFERENCES distributors(id),
  kind             TEXT NOT NULL,                  -- stock (her own order) | website (a customer ordered on her site)
  status           TEXT NOT NULL DEFAULT 'placed', -- placed | draft (the Front-Load planner, later)
  ordered_on       TEXT NOT NULL,                  -- PV and cost count on this date
  senegence_no     TEXT,                           -- invoice or order number, when the paste has one
  customer_id      TEXT REFERENCES customers(id),  -- website orders
  order_id         TEXT REFERENCES orders(id),     -- the history order made for a website order
  total_pv_x100    INTEGER NOT NULL DEFAULT 0,
  retail_cents     INTEGER NOT NULL DEFAULT 0,     -- sum of the Total Cost column (retail prices)
  discount_pct     INTEGER NOT NULL DEFAULT 0,     -- her order discount on a stock order (20 to 50)
  total_cost_cents INTEGER NOT NULL DEFAULT 0,     -- what she paid for the products (0 for website orders)
  shipping_cents   INTEGER NOT NULL DEFAULT 0,
  tax_cents        INTEGER NOT NULL DEFAULT 0,
  raw_text         TEXT,                           -- the paste, so it can be read again if the reader improves
  note             TEXT,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (distributor_id, senegence_no)
);
CREATE INDEX sg_orders_by_date ON senegence_orders(distributor_id, ordered_on);

CREATE TABLE senegence_order_lines (
  id                 TEXT PRIMARY KEY,
  distributor_id     TEXT NOT NULL REFERENCES distributors(id),
  senegence_order_id TEXT NOT NULL REFERENCES senegence_orders(id) ON DELETE CASCADE,
  product_id         TEXT REFERENCES products(id),  -- blank until linked; samples can stay blank
  item_id            TEXT NOT NULL,                 -- SeneGence Item ID (the same as the Square SKU)
  description        TEXT NOT NULL,
  quantity           INTEGER NOT NULL,
  pv_x100            INTEGER NOT NULL DEFAULT 0,    -- each
  price_cents        INTEGER NOT NULL DEFAULT 0,    -- each, retail as the invoice shows it
  total_pv_x100      INTEGER NOT NULL DEFAULT 0,
  total_cost_cents   INTEGER NOT NULL DEFAULT 0     -- the invoice's Total Cost column
);
CREATE INDEX sg_lines_by_order ON senegence_order_lines(distributor_id, senegence_order_id);
CREATE INDEX sg_lines_by_product ON senegence_order_lines(distributor_id, product_id);
