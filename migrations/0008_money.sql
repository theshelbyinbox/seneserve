-- Piece 10: the Money page. Every number is worked out from dated records; nothing is tied to a month by hand.

ALTER TABLE settings ADD COLUMN square_fee_bp       INTEGER NOT NULL DEFAULT 300;  -- 3.00%, used only until Square reports the real fee
ALTER TABLE settings ADD COLUMN mileage_rate_tenths INTEGER;                       -- tenths of a cent per mile (72.5 cents = 725)
ALTER TABLE settings ADD COLUMN profit_goal_cents   INTEGER;                       -- optional, for the year

ALTER TABLE orders      ADD COLUMN square_fee_cents INTEGER;  -- what Square kept, from its payment records
ALTER TABLE gift_tiers  ADD COLUMN cost_cents INTEGER;        -- what the gift costs her
ALTER TABLE gift_awards ADD COLUMN cost_cents INTEGER;        -- locked in when the gift is given

ALTER TABLE months ADD COLUMN stock_on_hand_cents INTEGER;   -- optional: product in her cupboard at month end
ALTER TABLE months ADD COLUMN notes               TEXT;
ALTER TABLE months ADD COLUMN closed_at           TEXT;
ALTER TABLE months ADD COLUMN closed_totals       TEXT;      -- JSON snapshot taken at Close Month
-- Totals from her 2024 and 2025 spreadsheets, used for months without records here.
ALTER TABLE months ADD COLUMN hist_sales_cents    INTEGER;   -- total income
ALTER TABLE months ADD COLUMN hist_cost_cents     INTEGER;   -- cost of sales, when the sheet split it out
ALTER TABLE months ADD COLUMN hist_expenses_cents INTEGER;   -- everything else
ALTER TABLE months ADD COLUMN hist_pv_x100        INTEGER;

CREATE TABLE payouts (                         -- SeneGence commissions, paid weekly through PayQuicker
  id             TEXT PRIMARY KEY,
  distributor_id TEXT NOT NULL REFERENCES distributors(id),
  paid_on        TEXT NOT NULL,
  amount_cents   INTEGER NOT NULL,
  source         TEXT NOT NULL DEFAULT 'typed',  -- typed | payquicker
  transaction_id TEXT,                           -- PayQuicker Transaction ID, so a file can be imported twice safely
  description    TEXT,
  memo           TEXT,
  status         TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (distributor_id, transaction_id)
);
CREATE INDEX payouts_by_date ON payouts(distributor_id, paid_on);

CREATE TABLE money_entries (                   -- other income, Red Aspen orders, and expenses
  id               TEXT PRIMARY KEY,
  distributor_id   TEXT NOT NULL REFERENCES distributors(id),
  kind             TEXT NOT NULL,      -- income | cost_of_sales | expense
  on_date          TEXT NOT NULL,
  category         TEXT NOT NULL,      -- income: venmo|cash|red_aspen|refund|other
                                       -- cost_of_sales: red_aspen_order
                                       -- expense: subscriptions|shipping|events|travel|meals|party|supplies|other
  amount_cents     INTEGER NOT NULL,
  vendor           TEXT,
  business         TEXT NOT NULL DEFAULT 'senegence',  -- senegence | red_aspen | shared
  note             TEXT,
  receipt_photo_id TEXT REFERENCES photos(id),
  recurring_id     TEXT,               -- filled in from a subscription
  confirmed        INTEGER NOT NULL DEFAULT 1,         -- 1 typed or confirmed; 0 added from a subscription; -1 skipped this month
  created_at       TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX money_by_date ON money_entries(distributor_id, on_date);
CREATE UNIQUE INDEX money_recurring_once ON money_entries(distributor_id, recurring_id, substr(on_date, 1, 7));

CREATE TABLE recurring_expenses (              -- Shout, Canva, ChatGPT, Boards...
  id             TEXT PRIMARY KEY,
  distributor_id TEXT NOT NULL REFERENCES distributors(id),
  name           TEXT NOT NULL,
  amount_cents   INTEGER NOT NULL,
  category       TEXT NOT NULL DEFAULT 'subscriptions',
  business       TEXT NOT NULL DEFAULT 'shared',
  day_of_month   INTEGER NOT NULL DEFAULT 1,
  starts_on      TEXT NOT NULL,                  -- first month it fills in
  active         INTEGER NOT NULL DEFAULT 1,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE mileage (
  id             TEXT PRIMARY KEY,
  distributor_id TEXT NOT NULL REFERENCES distributors(id),
  driven_on      TEXT NOT NULL,
  miles_x10      INTEGER NOT NULL,   -- 12.4 miles = 124
  purpose        TEXT NOT NULL
);
CREATE INDEX mileage_by_date ON mileage(distributor_id, driven_on);
