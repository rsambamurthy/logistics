-- Sign in with Integrata: the person's Integrata account (OpenID Connect sub), linked at their first Integrata sign-in.
ALTER TABLE users ADD COLUMN IF NOT EXISTS integrata_sub TEXT UNIQUE;
