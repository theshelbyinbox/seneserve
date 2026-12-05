-- SeneServe D1 schema, draft 1. Money is whole cents. Dates are ISO text.
-- Every table carries distributor_id; every index starts with it.

CREATE TABLE distributors (
  id            TEXT PRIMARY KEY,            -- ulid
  display_name  TEXT NOT NULL,               -- "Mandy"
  business_name TEXT,
  photo_url     TEXT,
  timezone      TEXT NOT NULL DEFAULT 'America/Chicago',
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Who may sign in, and as which distributor. Swappable sign-in lives here.
CREATE TABLE members (
  id             TEXT PRIMARY KEY,
  distributor_id TEXT NOT NULL REFERENCES distributors(id),
  email          TEXT NOT NULL UNIQUE COLLATE NOCASE,
  role           TEXT NOT NULL DEFAULT 'owner',   -- owner | helper
  last_seen_at   TEXT
);

CREATE TABLE settings (
  distributor_id        TEXT PRIMARY KEY REFERENCES distributors(id),
  follow_up_1_days      INTEGER NOT NULL DEFAULT 4,
  follow_up_2_days      INTEGER NOT NULL DEFAULT 28,
  follow_up_3_days      INTEGER NOT NULL DEFAULT 120,
  win_back_days         INTEGER NOT NULL DEFAULT 90,
  club_items_needed     INTEGER NOT NULL DEFAULT 10,
  club_discount_pct     INTEGER NOT NULL DEFAULT 30,
  club_months           INTEGER NOT NULL DEFAULT 2,
  club_max_item_discount_pct INTEGER NOT NULL DEFAULT 10,
  club_mini_under_cents INTEGER NOT NULL DEFAULT 1500
);

CREATE TABLE message_templates (           -- warm wording she can edit
  id             TEXT PRIMARY KEY,
  distributor_id TEXT NOT NULL REFERENCES distributors(id),
  kind           TEXT NOT NULL,   -- follow_up_1|follow_up_2|follow_up_3|run_out|win_back|club_earned|club_expiring
  body           TEXT NOT NULL,   -- "Hi {first_name}! ..."
  UNIQUE (distributor_id, kind)
);

CREATE TABLE gift_tiers (
  id             TEXT PRIMARY KEY,
  distributor_id TEXT NOT NULL REFERENCES distributors(id),
  min_cents      INTEGER NOT NULL,          -- 5000, 10000, 20000, 35000
  gift           TEXT NOT NULL,
  UNIQUE (distributor_id, min_cents)
);

CREATE TABLE customers (
  id                 TEXT PRIMARY KEY,
  distributor_id     TEXT NOT NULL REFERENCES distributors(id),
  square_customer_id TEXT,
  first_name         TEXT NOT NULL,
  last_name          TEXT,
  phone              TEXT,
  email              TEXT,
  messenger_url      TEXT,
  birthday           TEXT,                  -- MM-DD, year optional
  customer_since     TEXT,
  favorites          TEXT,                  -- shades and products she loves
  skin_type          TEXT,
  box_notes          TEXT,                  -- notes for surprise boxes
  notes              TEXT,
  archived_at        TEXT,
  created_at         TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at         TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (distributor_id, square_customer_id)
);
CREATE INDEX customers_by_name  ON customers(distributor_id, first_name, last_name);
CREATE INDEX customers_by_phone ON customers(distributor_id, phone);

CREATE TABLE products (
  id                 TEXT PRIMARY KEY,
  distributor_id     TEXT NOT NULL REFERENCES distributors(id),
  master_name        TEXT NOT NULL,
  square_name        TEXT,
  square_variation_id TEXT,
  senegence_name     TEXT,
  price_cents        INTEGER NOT NULL DEFAULT 0,
  days_to_reorder    INTEGER,               -- run-out reminder; blank = none
  counts_toward_club INTEGER NOT NULL DEFAULT 1,
  is_mini            INTEGER NOT NULL DEFAULT 0,
  active             INTEGER NOT NULL DEFAULT 1,
  UNIQUE (distributor_id, square_variation_id)
);
CREATE INDEX products_by_name ON products(distributor_id, master_name);

CREATE TABLE orders (
  id                 TEXT PRIMARY KEY,
  distributor_id     TEXT NOT NULL REFERENCES distributors(id),
  customer_id        TEXT REFERENCES customers(id),
  source             TEXT NOT NULL DEFAULT 'app',   -- app | square | csv | sheet_import
  sold_on            TEXT NOT NULL,                 -- the date follow-ups count from
  -- progress steps: each is a date or blank, so steps can be ticked in bulk
  messaged_at        TEXT,
  invoiced_at        TEXT,
  ordered_senegence_at TEXT,
  shipped_at         TEXT,
  delivered_at       TEXT,
  paid_at            TEXT,                          -- set by Square, never by hand while connected
  subtotal_cents     INTEGER NOT NULL DEFAULT 0,
  discount_cents     INTEGER NOT NULL DEFAULT 0,
  shipping_cents     INTEGER NOT NULL DEFAULT 0,
  tax_cents          INTEGER NOT NULL DEFAULT 0,
  total_cents        INTEGER NOT NULL DEFAULT 0,
  club_reward_id     TEXT,                          -- set when a 30% reward is used here
  square_order_id    TEXT,
  square_invoice_id  TEXT,
  square_invoice_url TEXT,
  square_version     INTEGER,                       -- ignore stale webhook events
  notes              TEXT,
  created_at         TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at         TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (distributor_id, square_order_id)
);
CREATE INDEX orders_by_customer ON orders(distributor_id, customer_id, sold_on);
CREATE INDEX orders_by_date     ON orders(distributor_id, sold_on);

CREATE TABLE order_items (
  id                 TEXT PRIMARY KEY,
  distributor_id     TEXT NOT NULL REFERENCES distributors(id),
  order_id           TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  product_id         TEXT REFERENCES products(id),
  name               TEXT NOT NULL,                 -- as sold
  quantity           INTEGER NOT NULL DEFAULT 1,
  unit_price_cents   INTEGER NOT NULL,
  discount_cents     INTEGER NOT NULL DEFAULT 0,
  is_free            INTEGER NOT NULL DEFAULT 0,
  club_qualifying    INTEGER NOT NULL DEFAULT 0,    -- worked out once, when saved
  square_line_uid    TEXT
);
CREATE INDEX items_by_order ON order_items(distributor_id, order_id);

CREATE TABLE follow_ups (
  id             TEXT PRIMARY KEY,
  distributor_id TEXT NOT NULL REFERENCES distributors(id),
  customer_id    TEXT NOT NULL REFERENCES customers(id),
  order_id       TEXT REFERENCES orders(id) ON DELETE CASCADE,
  product_id     TEXT REFERENCES products(id),
  kind           TEXT NOT NULL,   -- follow_up_1|follow_up_2|follow_up_3|run_out|win_back|club|birthday|logged
  due_on         TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'open',      -- open | done | skipped
  done_at        TEXT,
  note           TEXT                               -- "Checked in on Moca Java, wears it daily"
);
CREATE INDEX follow_ups_due ON follow_ups(distributor_id, status, due_on);
CREATE INDEX follow_ups_by_customer ON follow_ups(distributor_id, customer_id, due_on);

CREATE TABLE club_rewards (
  id              TEXT PRIMARY KEY,
  distributor_id  TEXT NOT NULL REFERENCES distributors(id),
  customer_id     TEXT NOT NULL REFERENCES customers(id),
  earned_order_id TEXT REFERENCES orders(id),       -- the order that hit 10
  earned_on       TEXT NOT NULL,
  expires_on      TEXT NOT NULL,                    -- earned_on + 2 full months
  status          TEXT NOT NULL DEFAULT 'not_notified', -- not_notified|notified|used|archive
  notified_at     TEXT,
  used_on         TEXT
);
CREATE INDEX club_by_customer ON club_rewards(distributor_id, customer_id, earned_on);
CREATE INDEX club_by_status   ON club_rewards(distributor_id, status, expires_on);

CREATE TABLE gift_awards (
  id             TEXT PRIMARY KEY,
  distributor_id TEXT NOT NULL REFERENCES distributors(id),
  order_id       TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  customer_id    TEXT NOT NULL REFERENCES customers(id),
  tier_cents     INTEGER NOT NULL,
  gift           TEXT NOT NULL,
  sent_at        TEXT
);
CREATE INDEX gifts_by_month ON gift_awards(distributor_id, sent_at);

CREATE TABLE samples (
  id             TEXT PRIMARY KEY,
  distributor_id TEXT NOT NULL REFERENCES distributors(id),
  customer_id    TEXT NOT NULL REFERENCES customers(id),
  product_id     TEXT REFERENCES products(id),
  name           TEXT NOT NULL,
  given_on       TEXT NOT NULL
);
CREATE INDEX samples_by_customer ON samples(distributor_id, customer_id, given_on);

CREATE TABLE box_ideas (
  id             TEXT PRIMARY KEY,
  distributor_id TEXT NOT NULL REFERENCES distributors(id),
  customer_id    TEXT REFERENCES customers(id),
  idea           TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'planning',  -- planning | ready | given
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Square -------------------------------------------------------------
CREATE TABLE square_connections (
  distributor_id    TEXT PRIMARY KEY REFERENCES distributors(id),
  environment       TEXT NOT NULL DEFAULT 'sandbox',  -- sandbox | production
  merchant_id       TEXT NOT NULL UNIQUE,             -- how webhooks find the distributor
  location_id       TEXT,
  access_token_enc  TEXT NOT NULL,                    -- AES-GCM, key in a Worker secret
  refresh_token_enc TEXT NOT NULL,
  expires_at        TEXT NOT NULL,
  scopes            TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'connected', -- connected | needs_reconnect | revoked
  connected_at      TEXT NOT NULL DEFAULT (datetime('now')),
  refreshed_at      TEXT
);

CREATE TABLE oauth_states (                -- one-time value that guards the Connect Square round trip
  state          TEXT PRIMARY KEY,
  distributor_id TEXT NOT NULL REFERENCES distributors(id),
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE webhook_events (              -- stops the same Square event being applied twice
  event_id       TEXT PRIMARY KEY,
  distributor_id TEXT REFERENCES distributors(id),
  type           TEXT NOT NULL,
  received_at    TEXT NOT NULL DEFAULT (datetime('now')),
  processed_at   TEXT,
  error          TEXT
);

CREATE TABLE sync_state (                  -- where each batched sync left off
  distributor_id TEXT NOT NULL REFERENCES distributors(id),
  resource       TEXT NOT NULL,            -- customers | catalog | orders | invoices
  cursor         TEXT,
  synced_through TEXT,                     -- last updated_at fully caught up
  running        INTEGER NOT NULL DEFAULT 0,
  last_error     TEXT,
  PRIMARY KEY (distributor_id, resource)
);

CREATE TABLE imports (                     -- CSV and spreadsheet import log
  id             TEXT PRIMARY KEY,
  distributor_id TEXT NOT NULL REFERENCES distributors(id),
  kind           TEXT NOT NULL,            -- square_csv | sheet
  filename       TEXT,
  rows_added     INTEGER NOT NULL DEFAULT 0,
  rows_skipped   INTEGER NOT NULL DEFAULT 0,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
