-- Expected shipments: purchase orders a customer's buyer has issued (from VendorGate, or posted to /api/v1), which the
-- C&F agent will move. Status: expected → ready → shipped (or cancelled); an RFQ can be made from one.
CREATE TABLE IF NOT EXISTS shipment_projections (
  id SERIAL PRIMARY KEY,
  source TEXT NOT NULL,                 -- vendorgate · api
  source_ref TEXT NOT NULL,             -- the buyer system's id for the order (unique per source + buyer)
  buyer_ref TEXT NOT NULL DEFAULT '',   -- the buyer's workspace in that system
  link_id INT,                          -- public.inbound_links.id when it came by webhook
  customer_id INT REFERENCES agents(id) ON DELETE SET NULL,
  po_number TEXT NOT NULL,
  revision INT NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'expected',
  supplier JSONB NOT NULL DEFAULT '{}',
  buyer JSONB NOT NULL DEFAULT '{}',
  incoterm TEXT,
  total JSONB,
  ship_to JSONB,
  need_by DATE,
  lines JSONB NOT NULL DEFAULT '[]',
  shipment JSONB,                       -- the supplier's shipment notice, once sent
  history JSONB NOT NULL DEFAULT '[]',  -- [{ at, event, note }]
  rfq_id INT REFERENCES rfqs(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source, buyer_ref, source_ref)
);
CREATE INDEX IF NOT EXISTS shipment_projections_updated_idx ON shipment_projections(updated_at);

-- Each delivery from another system is applied once (its X-Integrata-Delivery / event id).
CREATE TABLE IF NOT EXISTS inbound_events (
  delivery_id TEXT PRIMARY KEY,
  event TEXT NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
