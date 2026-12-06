-- The first catalog sort filed ShadowSense "Creme" and "Crème" shades under Skincare. They are eyeshadows.
UPDATE products SET category = 'Eyes'
 WHERE category = 'Skincare'
   AND (lower(master_name) LIKE '%shadowsense%' OR lower(master_name) LIKE '%shadow%' OR lower(master_name) LIKE '%eyesense%')
   AND lower(master_name) NOT LIKE '%eye cre%' AND lower(master_name) NOT LIKE '%eyecre%';
