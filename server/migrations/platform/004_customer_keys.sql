-- An API key can be made for one customer (a buyer not on VendorGate): its requests see and act on that customer's
-- expected shipments, freight enquiries, bookings and freight invoices only. No customer = the agent's own systems.
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS customer_id INT;
