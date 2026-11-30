-- Staff two-step sign-in (authenticator app codes), like VendorGate. The secret is encrypted with lib/crypto.js;
-- recovery codes are kept only as SHA-256 hashes.
ALTER TABLE users ADD COLUMN IF NOT EXISTS totp_secret_enc TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_enabled_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_recovery_hashes TEXT[] NOT NULL DEFAULT '{}';
