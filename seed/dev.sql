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

-- Sample customers, orders and notes so the screens have something to show.
INSERT OR IGNORE INTO customers (id, distributor_id, first_name, last_name, phone, email, messenger_url, birthday, customer_since, favorites, skin_type, box_notes, shipping_address) VALUES
  ('cus_claire',  'dist_mandy', 'Claire',  'Miller',  '(555) 014-8821', 'claire@example.com', 'https://m.me/claire.example', '03-14', '2025-01-12', 'LipSense Bella, Glossy Gloss, ShadowSense Moca Java', 'Normal to dry, warm neutral undertone', 'Loves soft rose neutrals and travel-size hand cream. Prefers handwritten cards over stickers.', '412 Birchwood Ave, Austin, TX 78704'),
  ('cus_rachel',  'dist_mandy', 'Rachel',  'Torres',  '(555) 201-3344', NULL, 'Rachel Torres', '12-19', '2025-06-02', 'ShadowSense Sandstone Pearl, Silk', 'Combination', NULL, NULL),
  ('cus_megan',   'dist_mandy', 'Megan',   'Brooks',  '(555) 778-1020', 'megan@example.com', NULL, NULL, '2026-03-20', 'LipSense Plum Pretty, LashExtend', NULL, NULL, NULL),
  ('cus_natalie', 'dist_mandy', 'Natalie', 'Park',    '(555) 330-9090', NULL, NULL, '07-02', '2024-11-05', 'Caramel Latte LipSense', 'Oily', NULL, NULL);

INSERT OR IGNORE INTO orders (id, distributor_id, customer_id, sold_on, messaged_at, invoiced_at, ordered_senegence_at, shipped_at, paid_at, subtotal_cents, total_cents) VALUES
  ('ord_c1', 'dist_mandy', 'cus_claire',  '2026-11-30', '2026-11-30', '2026-11-30', '2026-12-01', '2026-12-03', '2026-11-30', 5200, 5200),
  ('ord_c2', 'dist_mandy', 'cus_claire',  '2026-10-12', '2026-10-12', '2026-10-12', '2026-10-13', '2026-10-15', '2026-10-12', 2600, 2600),
  ('ord_r1', 'dist_mandy', 'cus_rachel',  '2026-11-06', '2026-11-06', '2026-11-06', NULL, NULL, NULL, 2600, 2600),
  ('ord_n1', 'dist_mandy', 'cus_natalie', '2026-08-30', '2026-08-30', '2026-08-30', '2026-08-31', '2026-09-02', '2026-08-30', 2500, 2500);
UPDATE orders SET delivered_at = '2026-10-18' WHERE id = 'ord_c2';

INSERT OR IGNORE INTO order_items (id, distributor_id, order_id, name, quantity, unit_price_cents, club_qualifying) VALUES
  ('oi_c1a', 'dist_mandy', 'ord_c1', 'LipSense Bella', 1, 2600, 1),
  ('oi_c1b', 'dist_mandy', 'ord_c1', 'Glossy Gloss', 1, 2600, 1),
  ('oi_c2a', 'dist_mandy', 'ord_c2', 'ShadowSense Moca Java', 1, 2600, 1),
  ('oi_r1a', 'dist_mandy', 'ord_r1', 'ShadowSense Sandstone Pearl', 7, 2600, 1),
  ('oi_n1a', 'dist_mandy', 'ord_n1', 'LipSense Caramel Latte', 2, 2500, 1);

INSERT OR IGNORE INTO samples (id, distributor_id, customer_id, name, given_on) VALUES
  ('smp_1', 'dist_mandy', 'cus_claire', 'SeneDerm Climate Control', '2026-11-30'),
  ('smp_2', 'dist_mandy', 'cus_claire', 'Silk Pore and Wrinkle Minimizer', '2026-10-12');

INSERT OR IGNORE INTO follow_ups (id, distributor_id, customer_id, order_id, kind, due_on, status, done_at, note) VALUES
  ('fu_1', 'dist_mandy', 'cus_claire', 'ord_c1', 'follow_up_1', '2026-12-04', 'open', NULL, NULL),
  ('fu_2', 'dist_mandy', 'cus_claire', 'ord_c2', 'follow_up_1', '2026-10-16', 'done', '2026-10-20', 'Checked in on Moca Java, she wears it daily');

INSERT OR IGNORE INTO club_rewards (id, distributor_id, customer_id, earned_on, expires_on, status) VALUES
  ('cr_claire', 'dist_mandy', 'cus_claire', '2026-12-04', '2027-02-04', 'not_notified');

-- Sample catalog (piece 3).
INSERT OR IGNORE INTO products (id, distributor_id, master_name, square_name, senegence_name, category, line, shade, sku, price_cents, days_to_reorder, counts_toward_club, is_mini) VALUES
  ('prd_bella',    'dist_mandy', 'LipSense Bella',              'LipSense - Bella',          'LipSense Liquid Lip Color Bella',     'Lips',     'LipSense Liquid Lip Color', 'Bella',           'LS-BEL',  2500, 60, 1, 0),
  ('prd_caramel',  'dist_mandy', 'LipSense Caramel Latte',      'LipSense - Caramel Latte',  'LipSense Liquid Lip Color Caramel Latte', 'Lips', 'LipSense Liquid Lip Color', 'Caramel Latte',   'LS-CAR',  2500, 60, 1, 0),
  ('prd_plum',     'dist_mandy', 'LipSense Plum Pretty',        'LipSense - Plum Pretty',    'LipSense Liquid Lip Color Plum Pretty',   'Lips', 'LipSense Liquid Lip Color', 'Plum Pretty',     'LS-PLU',  2500, 60, 1, 0),
  ('prd_gloss',    'dist_mandy', 'Glossy Gloss',                'LipSense Glossy Gloss',     'LipSense Glossy Gloss',               'Lips',     'LipSense Gloss',            'Glossy',          'LG-GLO',  2500, 45, 1, 0),
  ('prd_matte',    'dist_mandy', 'Matte Gloss',                 'LipSense Matte Gloss',      'LipSense Matte Gloss',                'Lips',     'LipSense Gloss',            'Matte',           'LG-MAT',  2500, 45, 1, 0),
  ('prd_minigloss','dist_mandy', 'Mini Glossy Gloss',           'Mini Glossy Gloss',         'LipSense Glossy Gloss Mini',          'Lips',     NULL,                        NULL,              'LG-MINI', 1200, NULL, 0, 1),
  ('prd_moca',     'dist_mandy', 'ShadowSense Moca Java',       'ShadowSense - Moca Java',   'ShadowSense Moca Java',               'Eyes',     'ShadowSense',               'Moca Java',       'SS-MOC',  2600, 90, 1, 0),
  ('prd_sandstone','dist_mandy', 'ShadowSense Sandstone Pearl', 'ShadowSense - Sandstone Pearl', 'ShadowSense Sandstone Pearl',     'Eyes',     'ShadowSense',               'Sandstone Pearl', 'SS-SAN',  2600, 90, 1, 0),
  ('prd_lash',     'dist_mandy', 'LashExtend',                  'LashExtend',                'LashSense LashExtend',                'Eyes',     NULL,                        NULL,              'LX-01',   5000, 90, 1, 0),
  ('prd_silk',     'dist_mandy', 'Silk Pore and Wrinkle Minimizer', 'Silk Minimizer',        'SeneDerm Silk Pore and Wrinkle Minimizer', 'Face', NULL,                     NULL,              'SD-SILK', 3500, 60, 1, 0),
  ('prd_climate',  'dist_mandy', 'SeneDerm Climate Control',    'Climate Control',           'SeneDerm Climate Control',            'Skincare', NULL,                        NULL,              'SD-CC',   4000, 60, 1, 0),
  ('prd_oops',     'dist_mandy', 'Ooops! Remover',              'Ooops Remover',             'LipSense Ooops! Remover',             'Tools',    NULL,                        NULL,              'LS-OOP',  1500, 75, 1, 0);

UPDATE order_items SET product_id = 'prd_bella'     WHERE id = 'oi_c1a';
UPDATE order_items SET product_id = 'prd_gloss'     WHERE id = 'oi_c1b';
UPDATE order_items SET product_id = 'prd_moca'      WHERE id = 'oi_c2a';
UPDATE order_items SET product_id = 'prd_sandstone' WHERE id = 'oi_r1a';
UPDATE order_items SET product_id = 'prd_caramel'   WHERE id = 'oi_n1a';
UPDATE orders SET delivery = 'shipped', payment = 'square_invoice' WHERE distributor_id = 'dist_mandy' AND delivery IS NULL;
UPDATE orders SET number = (
  SELECT n FROM (SELECT id, 1000 + ROW_NUMBER() OVER (PARTITION BY distributor_id ORDER BY sold_on, created_at, id) AS n FROM orders) x
   WHERE x.id = orders.id)
 WHERE number IS NULL;

-- Piece 4 samples: a few more check-ins, a gift and box ideas.
INSERT OR IGNORE INTO follow_ups (id, distributor_id, customer_id, order_id, product_id, kind, due_on) VALUES
  ('fu_3', 'dist_mandy', 'cus_rachel', 'ord_r1', NULL, 'follow_up_2', '2026-12-04'),
  ('fu_4', 'dist_mandy', 'cus_claire', 'ord_c2', 'prd_moca', 'run_out', '2026-12-09'),
  ('fu_5', 'dist_mandy', 'cus_claire', 'ord_c1', NULL, 'follow_up_2', '2026-12-28');
INSERT OR IGNORE INTO gift_awards (id, distributor_id, order_id, customer_id, tier_cents, gift) VALUES
  ('ga_c1', 'dist_mandy', 'ord_c1', 'cus_claire', 5000, 'Satin lip balm mini and a sample trio');
INSERT OR IGNORE INTO box_ideas (id, distributor_id, customer_id, idea, status) VALUES
  ('bx_1', 'dist_mandy', 'cus_claire', 'Rose neutral morning kit and a handwritten card', 'planning'),
  ('bx_2', 'dist_mandy', 'cus_rachel', 'Cozy eye and glow duo box', 'ready');
