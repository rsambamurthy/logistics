# Quayly

by Integratatech.ai. Freight quotation software for C&F agents and forwarders. Runs at `quayly.integratatech.ai`.

Quote sourcing and comparison for C&F agents. Send one RFQ to many partner agents by email, let AI read their replies (email text, PDF, Excel, scans), compare like-for-like, add margin and send the customer a quotation.

## Stack
- Node 20 + Express, PostgreSQL, React (Vite)
- Email: SMTP send + IMAP receive, per configurable mailbox (Settings → RFQ mailboxes)
- AI: Anthropic API (key set in Settings → AI, or `ANTHROPIC_API_KEY`)

## Structure (shared engines, no duplicated logic)
- `server/engines/charges.js` – legs, charge codes, bases, normalisation (single source of truth)
- `server/engines/costing.js` – quantities, FX, comparison, customer quote maths
- `server/services/` – mail, replies (matching + AI pipeline), RFQ lifecycle, customer quote PDF, templates
- `client/src/components/` – reusable UI, shipment form, agent picker, quote editor

## Environment
| Variable | Purpose |
|---|---|
| `DATABASE_URL` | Postgres connection |
| `APP_SECRET` | Signs sessions and encrypts stored mailbox/AI passwords |
| `ANTHROPIC_API_KEY` | Optional; can be set in the app instead |
| `MAIL_POLL_SECONDS` | IMAP check interval (default 60; rounded to whole minutes) |
| `JOBS_ENABLED` | `false` turns off background jobs (pg-boss, schema `pgboss`) on this instance |
| `LOG_LEVEL` | pino log level (default `info`) |
| `PLATFORM_ADMIN_EMAILS` | Comma-separated emails that see the Integrata admin console (tenants, plans) |
| `TRIAL_DAYS` | Free trial length for new sign-ups (default 14) |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` | Razorpay API keys for subscriptions |
| `RESEND_API_KEY` | Resend key for account emails (verification, password reset, invites) |
| `SYSTEM_MAIL_FROM` | Sender for account emails (default `Quayly <no-reply@integratatech.ai>`) |
| `APP_URL` | Public address used in emailed links (default `https://quayly.integratatech.ai`) |
| `INTEGRATA_ISSUER`, `INTEGRATA_CLIENT_ID`, `INTEGRATA_CLIENT_SECRET` | Sign in with Integrata (the Integrata account service). Off unless all three are set; register `<APP_URL>/api/auth/integrata/callback` there |
| `RAZORPAY_WEBHOOK_SECRET` | Secret of the Razorpay webhook pointing to `/api/billing/razorpay/webhook` |

## Multi-tenancy
Each company (tenant) has its own Postgres schema (`t_<slug>`); platform tables (`tenants`, `plans`, `accounts`, `billing_events`) live in `public`.
Every request and background job runs inside its tenant's context (`runAsTenant`), with `search_path` set to that schema only.
Schema changes are numbered SQL files in `server/migrations/platform` (public) and `server/migrations/tenant` (each tenant);
each runs once per schema at start-up and is recorded in that schema's `schema_migrations`.

## Public API and links
- `/api/v1` with a workspace API key (`Authorization: Bearer qy_…`, Administration → Integrations); description at `/api/v1/openapi.json`.
- A customer's VendorGate sends purchase orders as signed events to the address shown under Administration → Integrations →
  Customers on VendorGate; they appear under **Expected shipments**, where an RFQ can be made from each.

## Deploy
Railway builds the `Dockerfile` (Node 22, LibreOffice Calc for old Excel files) and checks `/api/health`.
Several instances are safe: migrations take a lock and each background job runs on one instance only.

## Run locally
```
npm install && npm run build
DATABASE_URL=postgres://... APP_SECRET=... npm start
npm test
```
First visit creates the admin account.
