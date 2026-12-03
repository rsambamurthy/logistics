// Quayly public API (/api/v1) — Integrata Standard §4. Workspace API keys (Authorization: Bearer qy_…), camelCase JSON,
// UPPER_SNAKE statuses, page/pageSize/total, ?since=, Idempotency-Key on writes, OpenAPI at /api/v1/openapi.json.
// Plus the inbound address for a buyer's VendorGate (signed X-Integrata-* events, no API key).
import express from 'express';
import { z, validate } from '@integrata/server-kit';
import { ApiError, bearerAuth, FreightEnquiryData, FreightQuotationData, idempotency, inboundEvents, listAnswer, ListQuery, openApi, PurchaseOrderData } from '@integrata/api-kit';
import { acceptFromBuyer, cancelEnquiry, originOfKey, rfqFromEnquiry } from '../services/freight.js';
import { customerOf, freightInvoicePdf, getBooking, getEnquiry, listBookings, listEnquiries, listFreightInvoices, quotationPdf } from '../services/buyerApi.js';
import { runAsTenant } from '../db.js';
import { getTenant } from '../services/tenants.js';
import { idempotencyStore, linkForToken, tenantForKey, touchLink } from '../services/apiAccess.js';
import { apiView, applyEvent, getProjection, listProjections, upsertFromOrder } from '../services/projections.js';
import { rateLimit } from '../lib/rateLimit.js';

const r = express.Router();
const ah = (fn) => (req, res, next) => {
  const run = () => Promise.resolve(fn(req, res, next)).catch(next);
  return req.tenant ? runAsTenant(req.tenant, run) : run();
};

/* ---------- inbound events from a buyer's VendorGate (the API kit checks address, signature, envelope and contract) ---------- */
r.post('/inbound/vendorgate/:token', rateLimit({ max: 600, windowMs: 60_000, key: (req) => `inbound|${req.params.token}` }), inboundEvents({
  findLink: async (token) => {
    const link = await linkForToken(token);
    if (!link) return null;
    const tenant = await getTenant(link.tenant_id);
    if (!tenant || tenant.status === 'suspended') throw new ApiError(403, 'This workspace is not active');
    return { ...link, tenant };
  },
  apply: (link, env, delivery) => runAsTenant(link.tenant, () => applyEvent(link, env, delivery)),
  touched: (link) => touchLink(link.id),
}));

/* ---------- the description ---------- */
const ProjectionQuery = ListQuery.extend({ status: z.enum(['EXPECTED', 'READY', 'SHIPPED', 'CANCELLED']).optional() });
// Buyers not on VendorGate (a key made for one customer): the same enquiry shape VendorGate sends with freight_enquiry.requested.
const EnquiryBody = FreightEnquiryData.shape.freightEnquiry.omit({ status: true, cancelReason: true });
const EnquiryQuery = ListQuery.extend({ status: z.enum(['REQUESTED', 'QUOTED', 'ACCEPTED', 'CANCELLED']).optional() });
const CancelBody = z.object({ reason: z.string().trim().min(3).max(500) });
const AcceptBody = z.object({ quotation: z.string().min(1).max(60), option: z.number().int().min(0), acceptedBy: z.object({ name: z.string().max(200).nullable(), email: z.string().max(200).nullable().optional() }), note: z.string().max(1000).nullable().optional() });
const Quotation = FreightQuotationData.shape.freightQuotation.omit({ document: true }).extend({ status: z.enum(['SENT', 'ACCEPTED', 'EXPIRED', 'SUPERSEDED', 'NOT_CHOSEN']), sentAt: z.string().nullable(), hasDocument: z.boolean() });
const Enquiry = z.object({ id: z.string(), number: z.string(), status: z.enum(['REQUESTED', 'QUOTED', 'ACCEPTED', 'CANCELLED']), rfqRef: z.string(), purchaseOrders: z.array(z.object({ poErpId: z.string(), poNumber: z.string() })), createdAt: z.string(),
  quotations: z.array(Quotation), job: z.object({ ref: z.string(), status: z.string() }).nullable() });
const Booking = z.object({ jobRef: z.string(), status: z.string(), enquiryId: z.string().nullable(), customerRef: z.string().nullable(), cargoReadyDate: z.string().nullable(), departed: z.string().nullable(), arrived: z.string().nullable(),
  bookings: z.array(z.object({ status: z.string(), bookingNo: z.string().nullable(), carrier: z.string().nullable(), vessel: z.string().nullable(), voyage: z.string().nullable(), flightNo: z.string().nullable(), portOfLoading: z.string().nullable(), portOfDischarge: z.string().nullable(), etd: z.string().nullable(), eta: z.string().nullable(), containerNos: z.array(z.string()) })),
  transportDocument: z.object({ kind: z.enum(['BL', 'AWB']), number: z.string(), final: z.boolean() }).nullable() });
const FreightInvoice = z.object({ number: z.string(), invoiceDate: z.string().nullable(), dueDate: z.string().nullable(), total: z.object({ amount: z.string(), currency: z.string() }).nullable(), paidAt: z.string().nullable(), jobRef: z.string(), enquiryId: z.string().nullable(), transportDocumentNumber: z.string().nullable(), hasDocument: z.boolean() });
const listOf = (item) => z.object({ items: z.array(item), total: z.number().int(), page: z.number().int(), pageSize: z.number().int() });
const FOR_CUSTOMER = 'Needs an API key made for one customer (Administration → Integrations → API keys → For customer).';
export const API_ROUTES = [
  { method: 'get', path: '/shipment-projections', summary: 'Expected shipments (purchase orders the C&F agent will move)', tags: ['Expected shipments'], query: ProjectionQuery },
  { method: 'get', path: '/shipment-projections/:id', summary: 'One expected shipment', tags: ['Expected shipments'] },
  { method: 'post', path: '/shipment-projections', summary: 'Add or update an expected shipment from a purchase order', description: 'The same purchase order shape VendorGate sends with purchase_order.issued. Matched by erpId; sending it again updates it.', tags: ['Expected shipments'], body: PurchaseOrderData, idempotent: true, statuses: { 201: 'Saved' } },
  { method: 'post', path: '/freight-enquiries', summary: 'Ask for freight rates', description: `The agent prices it with its partner agents and sends a quotation. \`id\` is your own enquiry id: sending the same id again changes nothing. ${FOR_CUSTOMER}`, tags: ['Freight'], body: EnquiryBody, response: Enquiry, idempotent: true, statuses: { 201: 'Received' } },
  { method: 'get', path: '/freight-enquiries', summary: 'Your freight enquiries, newest first', description: FOR_CUSTOMER, tags: ['Freight'], query: EnquiryQuery, response: listOf(Enquiry) },
  { method: 'get', path: '/freight-enquiries/:id', summary: 'One enquiry with its quotations (sell prices, as on the PDF) and the job once accepted', description: FOR_CUSTOMER, tags: ['Freight'], response: Enquiry },
  { method: 'post', path: '/freight-enquiries/:id/cancel', summary: 'Cancel an enquiry', description: FOR_CUSTOMER, tags: ['Freight'], body: CancelBody, response: Enquiry, idempotent: true },
  { method: 'post', path: '/freight-enquiries/:id/accept', summary: 'Accept one option of a quotation: the agent opens the job and books', description: FOR_CUSTOMER, tags: ['Freight'], body: AcceptBody, response: Enquiry, idempotent: true },
  { method: 'get', path: '/freight-enquiries/:id/quotations/:number/document', summary: 'The quotation PDF', description: FOR_CUSTOMER, tags: ['Freight'] },
  { method: 'get', path: '/bookings', summary: 'Your shipments (jobs): bookings, vessel or flight, dates and the BL / AWB', description: FOR_CUSTOMER, tags: ['Freight'], query: ListQuery, response: listOf(Booking) },
  { method: 'get', path: '/bookings/:jobRef', summary: 'One shipment', description: FOR_CUSTOMER, tags: ['Freight'], response: Booking },
  { method: 'get', path: '/freight-invoices', summary: 'The agent’s invoices to you (since = invoice date)', description: FOR_CUSTOMER, tags: ['Freight'], query: ListQuery, response: listOf(FreightInvoice) },
  { method: 'get', path: '/freight-invoices/:number/document', summary: 'The invoice PDF', description: `The number may contain slashes: send it URL-encoded. ${FOR_CUSTOMER}`, tags: ['Freight'] },
];
let doc = null;
export const apiDocument = () => (doc ??= openApi({
  title: 'Quayly public API', version: '1.0.0', keyPrefix: 'qy', routes: API_ROUTES,
  description: 'For buyers, ERPs and middleware. Authenticate with a workspace API key (Administration → Integrations); a key made for one customer sees only that customer. Writes accept an Idempotency-Key header. A buyer on VendorGate can instead send signed events to the address shown under Administration → Integrations → VendorGate.',
}));
r.get('/openapi.json', (req, res) => res.json(apiDocument()));

/* ---------- authenticated resources ---------- */
r.use(bearerAuth({ prefix: 'qy', lookup: tenantForKey, attach: (req, p) => { req.tenant = p.tenant; req.apiKeyName = p.keyName; req.apiCustomerId = p.customerId; } }));
r.use(idempotency({ store: idempotencyStore, scope: (req) => String(req.tenant.id) }));

r.get('/shipment-projections', ah(async (req, res) => {
  const qy = validate(ProjectionQuery, req.query);
  const { items, total } = await listProjections({ status: qy.status?.toLowerCase(), since: qy.since, page: qy.page, pageSize: qy.pageSize, customerId: req.apiCustomerId });
  res.json(listAnswer(items.map(apiView), total, qy));
}));
r.get('/shipment-projections/:id', ah(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) throw new ApiError(404, 'Not found', 'NOT_FOUND');
  const p = await getProjection(id).catch(() => null);
  if (!p || (req.apiCustomerId && p.customer_id !== req.apiCustomerId)) throw new ApiError(404, 'Not found', 'NOT_FOUND');
  res.json(apiView(p));
}));
r.post('/shipment-projections', ah(async (req, res) => {
  const order = validate(PurchaseOrderData, req.body);
  const p = await upsertFromOrder({ source: 'api', buyerRef: req.apiCustomerId ? `customer:${req.apiCustomerId}` : '', customerId: req.apiCustomerId ?? null, event: 'purchase_order.issued' }, order);
  res.status(201).json(apiView(p));
}));

/* ---------- freight for a buyer not on VendorGate (key made for one customer) ---------- */
const origin = (req) => originOfKey({ customerId: customerOf(req), keyName: req.apiKeyName });
r.post('/freight-enquiries', ah(async (req, res) => {
  const o = origin(req);
  const fe = validate(EnquiryBody, req.body);
  const out = await rfqFromEnquiry(o, `customer:${o.customerId}`, { ...fe, status: 'REQUESTED' });
  res.status(out.result === 'rfq created' ? 201 : 200).json(await getEnquiry(o.customerId, fe.id));
}));
r.get('/freight-enquiries', ah(async (req, res) => {
  const qy = validate(EnquiryQuery, req.query);
  const { items, total } = await listEnquiries(customerOf(req), qy);
  res.json(listAnswer(items, total, qy));
}));
r.get('/freight-enquiries/:id', ah(async (req, res) => res.json(await getEnquiry(customerOf(req), req.params.id))));
r.post('/freight-enquiries/:id/cancel', ah(async (req, res) => {
  const o = origin(req);
  const { reason } = validate(CancelBody, req.body);
  const before = await getEnquiry(o.customerId, req.params.id);
  if (before.status === 'ACCEPTED') throw new ApiError(409, 'A quotation was accepted — ask the agent to cancel the job', 'ALREADY_ACCEPTED');
  if (before.status !== 'CANCELLED') await cancelEnquiry(o, { id: req.params.id, cancelReason: reason });
  res.json(await getEnquiry(o.customerId, req.params.id));
}));
r.post('/freight-enquiries/:id/accept', ah(async (req, res) => {
  const o = origin(req);
  const b = validate(AcceptBody, req.body);
  await getEnquiry(o.customerId, req.params.id); // 404 for someone else's enquiry
  const out = await acceptFromBuyer(o, { enquiryId: req.params.id, number: b.quotation, option: b.option, acceptedBy: b.acceptedBy, note: b.note ?? null });
  if (!['job opened', 'already accepted'].includes(out.result)) throw new ApiError(409, `This quotation can't be accepted: ${out.result}`, 'NOT_ACCEPTABLE');
  res.json(await getEnquiry(o.customerId, req.params.id));
}));
r.get('/freight-enquiries/:id/quotations/:number/document', ah(async (req, res) => {
  const pdf = await quotationPdf(customerOf(req), req.params.id, req.params.number);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${req.params.number.replace(/[^\w.-]+/g, '_')}.pdf"`);
  res.end(pdf);
}));
r.get('/bookings', ah(async (req, res) => {
  const qy = validate(ListQuery, req.query);
  const { items, total } = await listBookings(customerOf(req), qy);
  res.json(listAnswer(items, total, qy));
}));
r.get('/bookings/:jobRef', ah(async (req, res) => res.json(await getBooking(customerOf(req), req.params.jobRef))));
r.get('/freight-invoices', ah(async (req, res) => {
  const qy = validate(ListQuery, req.query);
  const { items, total } = await listFreightInvoices(customerOf(req), qy);
  res.json(listAnswer(items, total, qy));
}));
r.get('/freight-invoices/:number/document', ah(async (req, res) => {
  const f = await freightInvoicePdf(customerOf(req), req.params.number);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${f.filename.replace(/[^\w.-]+/g, '_')}"`);
  res.end(f.data);
}));

export default r;
