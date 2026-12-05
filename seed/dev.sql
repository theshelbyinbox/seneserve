-- Local test data only. Safe to run more than once.
INSERT OR IGNORE INTO distributors (id, display_name, business_name, timezone)
VALUES ('dist_mandy', 'Mandy', 'Mandy''s Beauty', 'America/Chicago');

INSERT OR IGNORE INTO members (id, distributor_id, email, role)
VALUES ('mem_mandy', 'dist_mandy', 'mandy@example.com', 'owner');

INSERT OR IGNORE INTO settings (distributor_id) VALUES ('dist_mandy');

INSERT OR IGNORE INTO gift_tiers (id, distributor_id, min_cents, gift) VALUES
  ('gt_50',  'dist_mandy',  5000, 'Satin lip balm mini and a sample trio'),
  ('gt_100', 'dist_mandy', 10000, 'Travel eye cream and a velvet pouch'),
  ('gt_200', 'dist_mandy', 20000, 'Full-size hand cream and a mirror'),
  ('gt_350', 'dist_mandy', 35000, 'Curated mini beauty box');

INSERT OR IGNORE INTO message_templates (id, distributor_id, kind, body) VALUES
  ('mt_f1', 'dist_mandy', 'follow_up_1', 'Hi {first_name}! Your {product} should have landed by now. How are you liking it so far? I''m here if you have any questions.'),
  ('mt_f2', 'dist_mandy', 'follow_up_2', 'Hi {first_name}! It''s been about a month with your {product}. Is it still treating you well? I''d love to hear.'),
  ('mt_f3', 'dist_mandy', 'follow_up_3', 'Hi {first_name}! Just thinking of you today. I hope your {product} has been lovely. Let me know if you''d ever like to try something new.'),
  ('mt_ro', 'dist_mandy', 'run_out', 'Hi {first_name}! Your {product} might be getting low around now. Want me to set one aside for you?'),
  ('mt_wb', 'dist_mandy', 'win_back', 'Hi {first_name}! Thinking of you today. I hope you''re doing well. I''m putting together an order this week if you need anything at all.'),
  ('mt_ce', 'dist_mandy', 'club_earned', 'Hi {first_name}! Good news: you''ve earned 30% off for the next two months, through {expires_on}. Thank you for being such a wonderful customer.'),
  ('mt_cx', 'dist_mandy', 'club_expiring', 'Hi {first_name}! A gentle reminder that your 30% off is good through {expires_on}. Let me know if there''s anything you''ve had your eye on.');
