// The public API for a buyer that is not on VendorGate (/api/v1 with a key made for one customer): its freight enquiries
// (the same RFQ flow as enquiries from VendorGate — services/freight.js), the quotations sent for them (sell side only,
// as on the PDF), acceptance (opens the job), bookings and freight invoices. Every query is limited to that customer.
import { one, q } from '../db.js';
import { quotationData, transportDocumentFor } from './freight.js';

const err = (message, status = 400, code) => Object.assign(new Error(message), { status, code });
const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);
const money = (n, currency) => (n == null || !currency ? null : { amount: Number(n).toFixed(2), currency });
const QUOTE_STATUS = { sent: 'SENT', accepted: 'ACCEPTED', expired: 'EXPIRED', superseded: 'SUPERSEDED', lost: 'NOT_CHOSEN' };
const JOB_STATUS = { open: 'OPEN', booking_requested: 'BOOKING_REQUESTED', booked: 'BOOKED', departed: 'DEPARTED', arrived: 'ARRIVED', completed: 'COMPLETED', cancelled: 'CANCELLED' };

/** Keys for the agent's own systems may not act as a customer: freight enquiries need a key made for one customer. */
export function customerOf(req) {
  if (!req.apiCustomerId) throw err('Use an API key made for a customer (Administration → Integrations → API keys → For customer)', 403, 'KEY_NEEDS_CUSTOMER');
  return req.apiCustomerId;
}

async function enquiryRfq(customerId, enquiryId) {
  const r = await one('SELECT * FROM rfqs WHERE link_id IS NULL AND requester_id=$1 AND enquiry_id=$2', [customerId, enquiryId]);
  if (!r) throw err('No freight enquiry with that id', 404, 'NOT_FOUND');
  return r;
}

async function enquiryView(r) {
  const quotes = await q(`SELECT * FROM customer_quotes WHERE rfq_id=$1 AND status = ANY($2) AND approval_status <> 'pending' ORDER BY id DESC`, [r.id, Object.keys(QUOTE_STATUS)]);
  const job = await one('SELECT ref, status FROM jobs WHERE rfq_id IN (SELECT id FROM rfqs WHERE id=$1 OR parent_rfq_id=$1) ORDER BY id DESC LIMIT 1', [r.id]);
  const e = r.enquiry || {};
  const status = e.status === 'CANCELLED' ? 'CANCELLED' : job ? 'ACCEPTED' : quotes.some((x) => x.status === 'sent') ? 'QUOTED' : 'REQUESTED';
  return {
    id: r.enquiry_id, number: e.number ?? r.requester_ref, status, rfqRef: r.ref, purchaseOrders: e.purchaseOrders ?? [], createdAt: r.created_at,
    quotations: quotes.map((cq) => ({ ...quotationData(cq, r.enquiry_id, null).freightQuotation, status: QUOTE_STATUS[cq.status], sentAt: cq.sent_at, document: undefined, hasDocument: true })),
    job: job ? { ref: job.ref, status: JOB_STATUS[job.status] ?? job.status.toUpperCase() } : null,
  };
}

export async function getEnquiry(customerId, enquiryId) { return enquiryView(await enquiryRfq(customerId, enquiryId)); }

export async function listEnquiries(customerId, { since, page = 1, pageSize = 50, status } = {}) {
  const rows = await q(`SELECT * FROM rfqs WHERE link_id IS NULL AND requester_id=$1 AND enquiry_id IS NOT NULL ${since ? 'AND created_at > $2' : ''} ORDER BY created_at DESC`, since ? [customerId, since] : [customerId]);
  let items = await Promise.all(rows.map(enquiryView));
  if (status) items = items.filter((x) => x.status === status);
  return { items: items.slice((page - 1) * pageSize, page * pageSize), total: items.length };
}

/** The quotation PDF, as sent to the customer. */
export async function quotationPdf(customerId, enquiryId, number) {
  const r = await enquiryRfq(customerId, enquiryId);
  const cq = await one(`SELECT id FROM customer_quotes WHERE rfq_id=$1 AND ref=$2 AND status = ANY($3)`, [r.id, number, Object.keys(QUOTE_STATUS)]);
  if (!cq) throw err('No quotation with that number', 404, 'NOT_FOUND');
  const { renderPdf } = await import('./customerQuote.js');
  return renderPdf(cq.id);
}

/* ---------- bookings and freight invoices ---------- */

async function bookingView(job) {
  const bookings = await q("SELECT * FROM bookings WHERE job_id=$1 AND status<>'cancelled' ORDER BY id", [job.id]);
  const td = await transportDocumentFor(job).then((d) => d.transportDocument, () => null);
  return {
    jobRef: job.ref, status: JOB_STATUS[job.status] ?? String(job.status).toUpperCase(), enquiryId: job.enquiry_id, purchaseOrders: job.purchase_orders || [], customerRef: job.customer_ref,
    cargoReadyDate: day(job.cargo_ready_date), departed: day(job.atd), arrived: day(job.ata), createdAt: job.created_at,
    bookings: bookings.map((b) => ({ status: String(b.status).toUpperCase(), bookingNo: b.booking_no, carrier: b.carrier, vessel: b.vessel, voyage: b.voyage, flightNo: b.flight_no,
      portOfLoading: b.pol, portOfDischarge: b.pod, etd: day(b.etd), eta: day(b.eta), containerNos: b.container_nos || [] })),
    transportDocument: td ? { kind: td.kind, number: td.number, final: td.final } : null,
  };
}

export async function listBookings(customerId, { since, page = 1, pageSize = 50 } = {}) {
  const vals = [customerId, ...(since ? [since] : [])];
  const total = (await one(`SELECT count(*)::int AS n FROM jobs WHERE requester_id=$1 ${since ? 'AND created_at > $2' : ''}`, vals)).n;
  const jobs = await q(`SELECT * FROM jobs WHERE requester_id=$1 ${since ? 'AND created_at > $2' : ''} ORDER BY created_at DESC LIMIT ${Number(pageSize)} OFFSET ${(Number(page) - 1) * Number(pageSize)}`, vals);
  return { items: await Promise.all(jobs.map(bookingView)), total };
}

export async function getBooking(customerId, jobRef) {
  const job = await one('SELECT * FROM jobs WHERE requester_id=$1 AND ref=$2', [customerId, jobRef]);
  if (!job) throw err('No booking with that job reference', 404, 'NOT_FOUND');
  return bookingView(job);
}

const invoiceView = (j) => ({
  number: j.invoice_no, invoiceDate: day(j.invoice_date), dueDate: day(j.due_date), total: money(j.invoice_amount, j.invoice_currency), paidAt: day(j.paid_at),
  jobRef: j.ref, enquiryId: j.enquiry_id, transportDocumentNumber: j.link_sent?.transportDocument?.number ?? j.bl_no ?? null, purchaseOrders: j.purchase_orders || [], hasDocument: !!j.has_pdf,
});
const INVOICE_SQL = `SELECT j.*, EXISTS (SELECT 1 FROM job_files f WHERE f.job_id=j.id AND f.kind='freight_invoice' AND f.content_type='application/pdf') AS has_pdf
  FROM jobs j WHERE j.requester_id=$1 AND j.invoice_no IS NOT NULL AND j.invoice_amount IS NOT NULL`;

export async function listFreightInvoices(customerId, { since, page = 1, pageSize = 50 } = {}) {
  const rows = await q(`${INVOICE_SQL} ${since ? 'AND j.invoice_date >= $2::date' : ''} ORDER BY j.invoice_date DESC NULLS LAST, j.id DESC`, since ? [customerId, since] : [customerId]);
  return { items: rows.slice((page - 1) * pageSize, page * pageSize).map(invoiceView), total: rows.length };
}

export async function freightInvoicePdf(customerId, number) {
  const j = await one(`${INVOICE_SQL} AND j.invoice_no=$2`, [customerId, number]);
  if (!j) throw err('No freight invoice with that number', 404, 'NOT_FOUND');
  const f = await one("SELECT filename, data FROM job_files WHERE job_id=$1 AND kind='freight_invoice' AND content_type='application/pdf' ORDER BY id DESC LIMIT 1", [j.id]);
  if (!f) throw err('The invoice PDF is not available yet', 404, 'NOT_FOUND');
  return f;
}
