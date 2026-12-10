-- Rate cards: routing (direct / via a hub) and the cargo type a rate is limited to (blank = any cargo).
ALTER TABLE rate_cards ADD COLUMN IF NOT EXISTS routing TEXT;
ALTER TABLE rate_cards ADD COLUMN IF NOT EXISTS cargo_type TEXT;
-- RFQs: cargo type (general, perishable, pharma, valuable); the dangerous goods tick still marks DG.
ALTER TABLE rfqs ADD COLUMN IF NOT EXISTS cargo_type TEXT;
