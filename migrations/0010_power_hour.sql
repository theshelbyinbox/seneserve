-- Piece 12: Tuesday Follow-Up Power Hour.
CREATE TABLE check_ins (                       -- every check-in she logs, from Power Hour or a follow-up marked done
  id             TEXT PRIMARY KEY,
  distributor_id TEXT NOT NULL REFERENCES distributors(id),
  customer_id    TEXT NOT NULL REFERENCES customers(id),
  follow_up_id   TEXT REFERENCES follow_ups(id) ON DELETE SET NULL,
  outcome        TEXT NOT NULL,                -- messaged | skipped | bought
  note           TEXT,
  checked_on     TEXT NOT NULL,                -- her own date, for "brought in" (orders within 14 days)
  checked_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX check_ins_by_customer ON check_ins(distributor_id, customer_id, checked_on);
CREATE INDEX check_ins_by_date     ON check_ins(distributor_id, checked_on);

ALTER TABLE samples ADD COLUMN order_id TEXT REFERENCES orders(id) ON DELETE SET NULL;  -- samples tucked into this order

-- Climate Control Tinted Moisturizer lasts about four months; fill it in where she hasn't set her own.
UPDATE products SET days_to_reorder = 120
 WHERE days_to_reorder IS NULL AND (master_name LIKE '%Climate Control%' OR master_name LIKE '%CCTM%' OR senegence_name LIKE '%Climate Control%');
