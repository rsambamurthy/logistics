-- Rate cards tied to Incoterms: an agent's "Exworks" and "FCA" charges apply only to RFQs on those terms
-- (comma-separated codes, e.g. 'EXW' or 'FCA, FOB'; blank = any terms).
ALTER TABLE rate_cards ADD COLUMN IF NOT EXISTS incoterm TEXT;
-- Other airports / ports the AI suggested for a city-only enquiry (e.g. Tirupur: CJB, MAA).
ALTER TABLE rfqs ADD COLUMN IF NOT EXISTS port_options JSONB;
