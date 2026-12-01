-- Freight between a buyer's VendorGate and this agent: readiness notices on expected shipments, freight enquiries that
-- become RFQs, quotations sent back, the job opened on acceptance, and what was sent back (BL / AWB, freight invoice).
ALTER TABLE shipment_projections ADD COLUMN IF NOT EXISTS readiness JSONB;

ALTER TABLE rfqs ADD COLUMN IF NOT EXISTS link_id INT;
ALTER TABLE rfqs ADD COLUMN IF NOT EXISTS enquiry_id TEXT;
ALTER TABLE rfqs ADD COLUMN IF NOT EXISTS enquiry JSONB;                 -- { number, purchaseOrders, requestedBy, quoteBy, status }
CREATE UNIQUE INDEX IF NOT EXISTS rfqs_enquiry_uq ON rfqs(link_id, enquiry_id) WHERE enquiry_id IS NOT NULL;

ALTER TABLE customer_quotes ADD COLUMN IF NOT EXISTS sent_to_link_at TIMESTAMPTZ;
ALTER TABLE customer_quotes ADD COLUMN IF NOT EXISTS accepted_by JSONB;   -- { name, email, note, via: 'vendorgate' }

ALTER TABLE jobs ADD COLUMN IF NOT EXISTS link_id INT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS enquiry_id TEXT;
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS purchase_orders JSONB NOT NULL DEFAULT '[]';   -- [{ poErpId, poNumber }]
ALTER TABLE jobs ADD COLUMN IF NOT EXISTS link_sent JSONB NOT NULL DEFAULT '{}';         -- { transportDocument: {number, at}, invoice: {number, at} }
