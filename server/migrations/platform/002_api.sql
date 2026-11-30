-- Public API (/api/v1) and links from other systems. Platform level, because a key or link must find its workspace.

-- Workspace API keys: Authorization: Bearer qy_… ; only the SHA-256 is kept (@integrata/api-kit).
CREATE TABLE IF NOT EXISTS api_keys (
  id SERIAL PRIMARY KEY,
  tenant_id INT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  created_by TEXT,
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS api_keys_tenant_idx ON api_keys(tenant_id);

-- Idempotency-Key answers on /api/v1 writes, kept 24 hours.
CREATE TABLE IF NOT EXISTS api_idempotency (
  tenant_id INT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status INT,
  body JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);

-- Inbound links: a buyer's VendorGate sends signed events (X-Integrata-*) to /api/v1/inbound/vendorgate/<token>.
CREATE TABLE IF NOT EXISTS inbound_links (
  id SERIAL PRIMARY KEY,
  tenant_id INT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  source TEXT NOT NULL DEFAULT 'vendorgate',
  name TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,
  secret_enc TEXT NOT NULL,
  customer_id INT,
  active BOOLEAN NOT NULL DEFAULT true,
  last_event_at TIMESTAMPTZ,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS inbound_links_tenant_idx ON inbound_links(tenant_id);
