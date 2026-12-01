-- Replies to a buyer's VendorGate over the same link: its inbound address and signing secret (sealed), and the delivery
-- log with retries (api-kit schedule). Platform level like the link, so one sweep serves every workspace.
ALTER TABLE inbound_links ADD COLUMN IF NOT EXISTS reply_url TEXT;
ALTER TABLE inbound_links ADD COLUMN IF NOT EXISTS reply_secret_enc TEXT;

CREATE TABLE IF NOT EXISTS link_deliveries (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  link_id INT NOT NULL REFERENCES inbound_links(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  event TEXT NOT NULL,
  body JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING',          -- PENDING · SENT · FAILED (will retry) · GAVE_UP
  attempts INT NOT NULL DEFAULT 0,
  http_status INT,
  error TEXT,
  response TEXT,
  next_attempt_at TIMESTAMPTZ,
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS link_deliveries_link_idx ON link_deliveries(link_id, created_at DESC);
CREATE INDEX IF NOT EXISTS link_deliveries_retry_idx ON link_deliveries(status, next_attempt_at);
