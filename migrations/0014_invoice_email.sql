-- Where Square emailed the invoice, when she chose "Square emails it to her". NULL means she shares the link herself.
ALTER TABLE orders ADD COLUMN square_invoice_emailed_to TEXT;
