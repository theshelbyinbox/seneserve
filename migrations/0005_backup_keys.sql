-- One backup key per distributor, for the nightly Google Sheet backup. Only a SHA-256 hash is kept.
CREATE TABLE backup_keys (
  distributor_id TEXT PRIMARY KEY REFERENCES distributors(id),
  key_hash       TEXT NOT NULL UNIQUE,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at   TEXT,
  last_rows      INTEGER
);
