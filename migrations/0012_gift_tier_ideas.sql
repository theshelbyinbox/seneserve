-- Swap the "A thank-you gift" placeholder for a starting idea per tier. She can change them in Settings.
UPDATE gift_tiers SET gift = 'A deluxe sample duo and a handwritten note' WHERE gift = 'A thank-you gift' AND min_cents = 5000;
UPDATE gift_tiers SET gift = 'A full-size LipSense Gloss' WHERE gift = 'A thank-you gift' AND min_cents = 10000;
UPDATE gift_tiers SET gift = 'A full-size LipSense color and Gloss' WHERE gift = 'A thank-you gift' AND min_cents = 20000;
UPDATE gift_tiers SET gift = 'A mini beauty box picked just for her' WHERE gift = 'A thank-you gift' AND min_cents = 35000;
