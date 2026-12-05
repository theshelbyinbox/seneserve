-- Profile photos for customers and for the distributor herself.
-- Photos are shrunk to a small square in the browser before upload (about 20 KB),
-- so they fit comfortably in D1 on the free plan without needing R2.
ALTER TABLE customers ADD COLUMN photo_url TEXT;   -- /api/photos/<id>, or blank for initials

CREATE TABLE photos (
  id             TEXT PRIMARY KEY,
  distributor_id TEXT NOT NULL REFERENCES distributors(id),
  content_type   TEXT NOT NULL,
  data           TEXT NOT NULL,                     -- base64
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
