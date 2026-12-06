-- Piece 9: PV Pulse card and Goals page. PV comes only from SeneGence orders and weekly website PV, never Square sales.

ALTER TABLE settings ADD COLUMN pv_goal_month     INTEGER NOT NULL DEFAULT 3000;
ALTER TABLE settings ADD COLUMN pv_tiers          TEXT NOT NULL DEFAULT '20:0,30:100,40:300,50:750';  -- order discount % : PV on one order
ALTER TABLE settings ADD COLUMN senesales_levels  TEXT NOT NULL DEFAULT 'Ruby:5000,Sapphire:10000,Emerald:15000,Amethyst:20000';
ALTER TABLE settings ADD COLUMN rank_pv           INTEGER NOT NULL DEFAULT 300;
ALTER TABLE settings ADD COLUMN maiden_first_line INTEGER NOT NULL DEFAULT 3;
ALTER TABLE settings ADD COLUMN royal_first_line  INTEGER NOT NULL DEFAULT 5;
ALTER TABLE settings ADD COLUMN celebrate         INTEGER NOT NULL DEFAULT 1;

CREATE TABLE pv_weeks (                        -- W1-W5 of a month: website PV quick add and a strategy note
  distributor_id  TEXT NOT NULL REFERENCES distributors(id),
  week_start      TEXT NOT NULL,               -- the 1st, 8th, 15th, 22nd or 29th
  website_pv_x100 INTEGER NOT NULL DEFAULT 0,
  note            TEXT,
  PRIMARY KEY (distributor_id, week_start)
);

CREATE TABLE months (                          -- one row per month, filled in as needed
  distributor_id   TEXT NOT NULL REFERENCES distributors(id),
  month            TEXT NOT NULL,              -- '2026-12'
  official_pv_x100 INTEGER,                    -- "my official PV" from the back office; wins when set
  PRIMARY KEY (distributor_id, month)
);

CREATE TABLE first_line_pv (                   -- typed from the back office, for the Maiden / Royal in Waiting check
  id             TEXT PRIMARY KEY,
  distributor_id TEXT NOT NULL REFERENCES distributors(id),
  month          TEXT NOT NULL,
  name           TEXT NOT NULL,
  pv_x100        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX first_line_by_month ON first_line_pv(distributor_id, month);

CREATE TABLE trips (
  id             TEXT PRIMARY KEY,
  distributor_id TEXT NOT NULL REFERENCES distributors(id),
  name           TEXT NOT NULL,                -- "Iceland"
  starts_on      TEXT NOT NULL,                -- qualifying window; her PV is counted from orders inside it
  ends_on        TEXT NOT NULL,
  dpv_x100       INTEGER NOT NULL DEFAULT 0,   -- downline PV, typed from the back office
  dpv_as_of      TEXT,
  archived_at    TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE trip_options (                    -- "8,000 PV + 20,000 DPV", entered once
  id             TEXT PRIMARY KEY,
  distributor_id TEXT NOT NULL REFERENCES distributors(id),
  trip_id        TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  pv_needed      INTEGER NOT NULL,
  dpv_needed     INTEGER NOT NULL
);
CREATE INDEX trip_options_by_trip ON trip_options(distributor_id, trip_id);
