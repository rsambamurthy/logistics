-- Sign in with Integrata: the Integrata account service company this workspace belongs to (linked by an administrator).
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS integrata_org_id TEXT UNIQUE;
