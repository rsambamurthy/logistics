# Quayly — working rules

## Integrata Standard (read first)

This product follows the **Integrata Standard** — `integrata-platform/STANDARD.md` and `GLOSSARY.md`
(https://github.com/rsambamurthy/integrata-platform). VendorGate is the reference implementation.

- Import the standard, never copy it: UI from `@integrata/ui`, server set-up from `@integrata/server-kit`,
  public API and webhooks from `@integrata/api-kit`. If a second product would need it, it goes into a kit first.
- Screen words and status codes come from GLOSSARY.md (Business Partners, Administration, Supplier, UPPER_SNAKE codes).
- No raw colours or product-level button / alert / modal / table CSS — use the kit and `--ig-*` tokens.
- TypeScript strict, zod on every input, pg-boss for jobs, pino logs, exceljs (never `xlsx`), versioned migrations.
- Public API at `/api/v1` with workspace API keys, OpenAPI, Idempotency-Key, signed `X-Integrata-*` webhooks.
- Staff MFA, CSRF guard, 404 for records the user cannot see, at most 20 problems in an error.

### Differences from the Integrata Standard
- Schema-per-tenant (`t_<slug>` + `search_path`) is kept: it is sound isolation. New tables still follow the glossary.
- Plain JavaScript today: convert file by file; new files are TypeScript.
- Status values are lower case in the database; the public API maps them to the glossary's UPPER_SNAKE codes.
- Server set-up comes from `@integrata/server-kit` (step 3): security headers, `no-store`, CSRF guard (the client's one
  `api.js` sends `X-Requested-With`), `/api/health`, error handler, pino (`lib/log.js`), pg-boss jobs (`server/jobs.js` —
  never `setInterval` for business work), exceljs through `lib/sheets.js` (.xls / .ods converted with LibreOffice),
  versioned migrations: add `server/migrations/tenant/NNN_what.sql` (or `platform/`), never edit one that has run.
- Staff two-factor authentication like VendorGate: `services/mfa.js`, `/login/mfa`, My account (`pages/Account.jsx`, kit
  `TwoStepCard`); admins can require it (`settings.security.require_mfa`) and reset a user's.
- Migrations are numbered SQL files run by the kit's `runMigrations`, not Drizzle (Quayly is plain JavaScript).
- zod (`lib/schemas.js`) covers sign-in, sign-up, users, roles, sign-in security and mailboxes; business routes still
  check input in their services and move to zod route by route.
- Rate limits are in memory per instance (`lib/rateLimit.js`).
- Public API `/api/v1` (`routes/v1.js`) through `@integrata/api-kit`: keys `qy_…`, Idempotency-Key, OpenAPI at
  `/api/v1/openapi.json`; keys, idempotency answers and inbound links are platform tables (`services/apiAccess.js`,
  `migrations/platform/002_api.sql`) because they must find their workspace.
- Expected shipments (`shipment_projections`, `services/projections.js`): purchase orders from a buyer's VendorGate
  (signed events to `/api/v1/inbound/vendorgate/<token>`, set up under Administration → Integrations) or
  `POST /api/v1/shipment-projections`. Event data is checked with the kit's shared contracts (`PurchaseOrderData`,
  `ShipmentData`) — never re-type that shape here. Screen `pages/ExpectedShipments.jsx` ("Get freight rates" → `rfqFromProjection`; on screens it is never "Make RFQ", so it isn't confused with the buyer's goods RFQ in VendorGate).
- Freight with a buyer on VendorGate (`services/freight.js`, over the same link). Contracts are the API kit's (`FreightEnquiryData`…); the inbound address is the kit's `inboundEvents`.
  - In:
    - `readiness_notice.*` → expected shipment READY with `readiness`
    - `freight_enquiry.requested` / `.cancelled` → a draft RFQ (`rfqs.link_id` / `enquiry_id` / `enquiry`; legs from `legsForIncoterm`, shared with `rfqFromProjection` through `rfqDraft`)
    - `freight_quotation.accepted` → `acceptQuoteAndOpenJob` (`services/jobs.js`; the screen uses the same function)
  - Out (`services/linkOut.js`: the link's `reply_url` / sealed secret, `link_deliveries` log, job `link.deliver`, sweep `links.sweep` every minute):
    - `freight_quotation.sent` (from `emailCustomerQuote`; sell side only — never buy prices, agents or margins)
    - `transport_document.issued` (button on the job)
    - `freight_invoice.issued` (by itself once the job's invoice fields and its "Our invoice to the customer" PDF are there; `maybeSendFreightInvoice`)
  - Screens: Integrations → Replies, `VendorGateCard` on the job, the enquiry banner on the RFQ, readiness on Expected shipments.
- Buyers not on VendorGate use `/api/v1` with a key made for one customer (`api_keys.customer_id`; `req.apiCustomerId`). Such a key sees only that customer:
  - its expected shipments;
  - `/freight-enquiries` (+ `/cancel`, `/accept`, quotation PDF), `/bookings`, `/freight-invoices` (+ PDF).

  The views are in `services/buyerApi.js`. Enquiries go through the same `rfqFromEnquiry` / `cancelEnquiry` / `acceptFromBuyer` as the VendorGate link, with an origin from `originOfKey` instead of `originOfLink`. Tests: `tests/buyerApi.test.js`.
- Sign in with Integrata (step 5, the Integrata account service): the kit's `integrataSignIn` / `integrataRoutes` /
  `matchIntegrataUser` — never re-written here. `services/integrata.js` (link / unlink: platform `tenants.integrata_org_id`,
  setting `integrata`; `staffFor`: users by `users.integrata_sub`, else once by confirmed email; nobody created;
  `passwordRefusal` used by `login()`), `routes/integrata.js` mounted at `/api/auth/integrata` behind `optionalAuth`,
  Administration > Users: `/settings/integrata`. Integrata sessions carry `ts` (two-step done at Integrata) so no second
  set-up is asked. Rate limits now come from the kit (`lib/rateLimit.js` wraps them). Test: `tests/integrata.test.js`.
- New sign-ups email the platform owner (`PLATFORM_ALERT_EMAILS`, comma-separated): `alertPlatformOwner` in
  `services/tenants.js` with the kit's `newTenantAlert`, sent by `sendSystemMail` (Resend; logged while
  `RESEND_API_KEY` is not set). Same alert as VendorGate and SmartAppt Gold. Test: `tests/platformAlert.test.js`.
- `@integrata/ui` is loaded first in `client/src/main.jsx`: the frame, NavIcon, buttons, alerts, modal, tabs, badges,
  spinner and their CSS come from the kit — change them there, not here. `components/ui.jsx` only keeps Quayly's prop
  names (`variant="ghost"` → secondary, `color="green"` → success, `wide` → the kit's `size="xl"`).
- Quayly's own CSS keeps its colour names (`--blue`, `--navy`, `--amber`…) as aliases of the kit's `--ig-*` tokens;
  new CSS uses `--ig-*`. Class names follow meaning: `alert-error / -warning / -info / -success`, `btn-secondary`.
- Business Partners and Pricing are their own sidebar groups next to Administration (master data used daily);
  the Standard would put them inside Administration — to decide with the product owner.

See README.md for structure, environment and multi-tenancy.
