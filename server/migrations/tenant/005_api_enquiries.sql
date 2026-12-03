-- Freight enquiries sent through the public API (no VendorGate link): one RFQ per customer + enquiry id.
CREATE UNIQUE INDEX IF NOT EXISTS rfqs_api_enquiry_uq ON rfqs(requester_id, enquiry_id) WHERE enquiry_id IS NOT NULL AND link_id IS NULL;
