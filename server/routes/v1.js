// Quayly public API (/api/v1) — Integrata Standard §4. Workspace API keys (Authorization: Bearer qy_…), camelCase JSON,
// UPPER_SNAKE statuses, page/pageSize/total, ?since=, Idempotency-Key on writes, OpenAPI at /api/v1/openapi.json.
// Plus the inbound address for a buyer's VendorGate (signed X-Integrata-* events, no API key).
import express from 'express';
import { z, validate } from '@integrata/server-kit';
import { ApiError, bearerAuth, idempotency, listAnswer, ListQuery, openApi, PurchaseOrderData, verifyWebhook } from '@integrata/api-kit';
import { runAsTenant } from '../db.js';
import { getTenant } from '../services/tenants.js';
import { idempotencyStore, linkForToken, tenantForKey, touchLink } from '../services/apiAccess.js';
import { apiView, applyEvent, getProjection, listProjections, upsertFromOrder } from '../services/projections.js';
import { rateLimit } from '../lib/rateLimit.js';
import { log } from '../lib/log.js';

const r = express.Router();
const ah = (fn) => (req, res, next) => {
  const run = () => Promise.resolve(fn(req, res, next)).catch(next);
  return req.tenant ? runAsTenant(req.tenant, run) : run();
};

/* ---------- inbound events from a buyer's VendorGate ---------- */
const Envelope = z.object({ id: z.string(), event: z.string(), product: z.string(), tenant: z.string(), occurredAt: z.string(), data: z.unknown() });
r.post('/inbound/vendorgate/:token', rateLimit({ max: 600, windowMs: 60_000, key: (req) => `inbound|${req.params.token}` }), async (req, res, next) => {
  try {
    const link = await linkForToken(req.params.token);
    if (!link) throw new ApiError(404, 'Unknown address', 'NO_LINK');
    const v = verifyWebhook({ secret: link.secret, body: req.rawBody || Buffer.from(''), header: (n) => req.get(n) });
    if (!v.ok) throw new ApiError(401, v.reason === 'STALE' ? 'The delivery is too old (check the sender’s clock)' : 'The signature does not match. Check the signing secret.', v.reason);
    const env = validate(Envelope, req.body);
    const tenant = await getTenant(link.tenant_id);
    if (!tenant || tenant.status === 'suspended') throw new ApiError(403, 'This workspace is not active');
    const result = await runAsTenant(tenant, () => applyEvent(link, env, v.delivery));
    await touchLink(link.id);
    res.json({ received: true, ...result });
  } catch (e) {
    if (e?.name === 'ZodError') return next(new ApiError(422, 'The event data does not match the purchase order contract', 'BAD_EVENT_DATA', e.issues.slice(0, 20)));
    if (!(e instanceof ApiError)) log.warn('inbound event failed', e);
    next(e);
  }
});

/* ---------- the description ---------- */
const ProjectionQuery = ListQuery.extend({ status: z.enum(['EXPECTED', 'READY', 'SHIPPED', 'CANCELLED']).optional() });
export const API_ROUTES = [
  { method: 'get', path: '/shipment-projections', summary: 'Expected shipments (purchase orders the C&F agent will move)', tags: ['Expected shipments'], query: ProjectionQuery },
  { method: 'get', path: '/shipment-projections/:id', summary: 'One expected shipment', tags: ['Expected shipments'] },
  { method: 'post', path: '/shipment-projections', summary: 'Add or update an expected shipment from a purchase order', description: 'The same purchase order shape VendorGate sends with purchase_order.issued. Matched by erpId; sending it again updates it.', tags: ['Expected shipments'], body: PurchaseOrderData, idempotent: true, statuses: { 201: 'Saved' } },
];
let doc = null;
export const apiDocument = () => (doc ??= openApi({
  title: 'Quayly public API', version: '1.0.0', keyPrefix: 'qy', routes: API_ROUTES,
  description: 'For buyers, ERPs and middleware. Authenticate with a workspace API key (Administration → Integrations). Writes accept an Idempotency-Key header. A buyer on VendorGate can instead send signed events to the address shown under Administration → Integrations → VendorGate.',
}));
r.get('/openapi.json', (req, res) => res.json(apiDocument()));

/* ---------- authenticated resources ---------- */
r.use(bearerAuth({ prefix: 'qy', lookup: tenantForKey, attach: (req, p) => { req.tenant = p.tenant; req.apiKeyName = p.keyName; } }));
r.use(idempotency({ store: idempotencyStore, scope: (req) => String(req.tenant.id) }));

r.get('/shipment-projections', ah(async (req, res) => {
  const qy = validate(ProjectionQuery, req.query);
  const { items, total } = await listProjections({ status: qy.status?.toLowerCase(), since: qy.since, page: qy.page, pageSize: qy.pageSize });
  res.json(listAnswer(items.map(apiView), total, qy));
}));
r.get('/shipment-projections/:id', ah(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) throw new ApiError(404, 'Not found', 'NOT_FOUND');
  res.json(apiView(await getProjection(id)));
}));
r.post('/shipment-projections', ah(async (req, res) => {
  const order = validate(PurchaseOrderData, req.body);
  const p = await upsertFromOrder({ source: 'api', buyerRef: '', event: 'purchase_order.issued' }, order);
  res.status(201).json(apiView(p));
}));

export default r;
