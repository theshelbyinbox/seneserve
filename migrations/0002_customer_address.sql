-- The Add Customer design has a shipping address and a Messenger name.
ALTER TABLE customers ADD COLUMN shipping_address TEXT;
-- messenger_url holds either a Messenger link or just her Facebook name.
