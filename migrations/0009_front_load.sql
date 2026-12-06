-- Piece 11: Front-Load Day. No new tables: it reads 30% rewards, run-out reminders and a draft SeneGence order.
ALTER TABLE settings ADD COLUMN front_load_day INTEGER NOT NULL DEFAULT 1;  -- day of the month the Today banner shows
-- message_templates gains the kind 'restock' (no schema change); the warm default lives in src/worker/messages.ts
