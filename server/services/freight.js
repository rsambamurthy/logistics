// Freight with a buyer on VendorGate, over its link (Administration → Integrations → VendorGate):
//   in  — freight_enquiry.requested / .cancelled → a draft RFQ for the agent; freight_quotation.accepted → job opened
//   out — freight_quotation.sent (sell prices only, with the PDF), transport_document.issued, freight_invoice.issued
// Data shapes are the API kit's shared contracts; the sender and VendorGate check against the same schemas.
import { FreightInvoiceData, FreightQuotationData, TransportDocumentData } from '@integrata/api-kit';
import { one, q } from '../db.js';
import { legsForIncoterm } from '../engines/charges.js';
import { createRfq } from './rfq.js';
import { sendOverLink } from './linkOut.js';

const err = (message, status = 400) => Object.assign(new Error(message), { status });
const money = (n, currency) => ({ amount: Number(n || 0).toFixed(2), currency });
const pdfFile = (fileName, buf) => (buf ? { fileName, contentType: 'application/pdf', base64: Buffer.from(buf).toString('base64') } : null);
const MAX_FILE = 4_400_000;

/** Fields for a draft RFQ from a buyer's order — shared by expected shipments and freight enquiries. */
export function rfqDraft({ mode, incoterm, containers = [], volumeCbm }) {
  const m = mode || (containers.length ? 'FCL' : volumeCbm != null && volumeCbm < 15 ? 'LCL' : 'FCL');
  return { mode: m, incoterm: incoterm || null, legs: legsForIncoterm(incoterm), containers: m === 'FCL' ? containers : [] };
}

/* ---------- in (from a VendorGate link, or from a customer's API key) ---------- */

/**
 * Where an enquiry came from: a buyer's VendorGate link, or the public API with a key made for one customer. The same
 * functions serve both, so an enquiry behaves the same whichever way it arrives.
 */
export const originOfLink = (link) => ({ linkId: link.id, customerId: link.customer_id || null, name: link.name, source: link.source || 'vendorgate' });
export const originOfKey = ({ customerId, keyName }) => ({ linkId: null, customerId, name: keyName, source: 'api' });
const byOrigin = (o, alias = '') => (o.linkId ? { sql: `${alias}link_id=$1`, val: o.linkId } : { sql: `${alias}link_id IS NULL AND ${alias}requester_id=$1`, val: o.customerId });

/** freight_enquiry.requested: one draft RFQ per enquiry (sent again → unchanged). */
export async function rfqFromEnquiry(origin, buyerRef, fe) {
  const w = byOrigin(origin);
  const existing = await one(`SELECT id, ref, status FROM rfqs WHERE ${w.sql} AND enquiry_id=$2`, [w.val, fe.id]);
  if (existing) return { result: 'already received', id: existing.id, ref: existing.ref };
  const c = fe.cargo;
  const draft = rfqDraft({ mode: fe.mode, incoterm: fe.incoterms, containers: c.containers.map((x) => ({ type: x.type, qty: x.count })), volumeCbm: c.volumeCbm });
  const pos = fe.purchaseOrders.map((p) => p.poNumber).join(', ');
  const rfq = await createRfq({
    ...draft, requester_id: origin.customerId, requester_role: 'customer', requester_ref: fe.number,
    pol: fe.origin.port || null, pod: fe.destination.port || null,
    pickup_place: [fe.origin.name, fe.origin.city, fe.origin.country].filter(Boolean).join(', ') || null,
    delivery_place: [fe.destination.name, fe.destination.city, fe.destination.country].filter(Boolean).join(', ') || null,
    commodity: c.commodity, hs_code: c.hsCode || null, dangerous_goods: c.dangerousGoods, packages: c.packages, package_type: c.packageType || null,
    gross_weight_kg: c.grossWeightKg, volume_cbm: c.volumeCbm, ready_date: fe.readyDate, deliver_by: fe.deliverBy, deadline: fe.quoteBy,
    notes: [`Freight enquiry ${fe.number} from ${origin.name} (${origin.linkId ? 'VendorGate' : 'API'})${pos ? ` for purchase order ${pos}` : ''}${fe.requestedBy?.name ? `, asked by ${fe.requestedBy.name}` : ''}.`, fe.notes].filter(Boolean).join('\n'),
  }, null);
  await q('UPDATE rfqs SET link_id=$2, enquiry_id=$3, enquiry=$4 WHERE id=$1', [rfq.id, origin.linkId, fe.id,
    JSON.stringify({ number: fe.number, purchaseOrders: fe.purchaseOrders, requestedBy: fe.requestedBy, quoteBy: fe.quoteBy, status: 'REQUESTED', buyerRef })]);
  // the expected shipments of these orders point at the RFQ
  for (const p of origin.linkId ? fe.purchaseOrders : []) {
    await q("UPDATE shipment_projections SET rfq_id=$4, history=history || $5::jsonb, updated_at=now() WHERE source=$1 AND buyer_ref=$2 AND source_ref=$3 AND rfq_id IS NULL",
      [origin.source, buyerRef, p.poErpId, rfq.id, JSON.stringify([{ at: new Date().toISOString(), event: 'freight_enquiry.requested', note: `Freight enquiry ${fe.number} → RFQ ${rfq.ref}` }])]);
  }
  return { result: 'rfq created', id: rfq.id, ref: rfq.ref };
}

/** freight_enquiry.cancelled: the RFQ is closed (its agents are not told automatically). */
export async function cancelEnquiry(origin, fe) {
  const w = byOrigin(origin);
  const r = await one(`UPDATE rfqs SET status=CASE WHEN status IN ('awarded') THEN status ELSE 'closed' END,
      enquiry = enquiry || jsonb_build_object('status','CANCELLED','cancelReason',$3::text) WHERE ${w.sql} AND enquiry_id=$2 RETURNING id, ref, status`,
    [w.val, fe.id, fe.cancelReason || null]);
  return r ? { result: r.status === 'awarded' ? 'noted (already awarded)' : 'rfq closed', id: r.id } : { result: 'no rfq for this enquiry' };
}

/** freight_quotation.accepted: the quotation is accepted for the chosen option and the job is opened. */
export async function acceptFromBuyer(origin, fq) {
  const w = byOrigin(origin, 'r.');
  const cq = await one(`SELECT cq.* FROM customer_quotes cq JOIN rfqs r ON r.id=cq.rfq_id
    WHERE ${w.sql.replace('$1', '$2')} AND cq.ref=$1 AND r.enquiry_id=$3`, [fq.number, w.val, fq.enquiryId]);
  if (!cq) return { result: 'no such quotation for this enquiry' };
  if (cq.status === 'accepted') {
    const job = await one('SELECT id, ref FROM jobs WHERE customer_quote_id=$1', [cq.id]);
    return { result: 'already accepted', job: job?.ref ?? null };
  }
  if (cq.status !== 'sent') return { result: `quotation is ${cq.status}, not open` };
  if (!cq.snapshot?.options?.[fq.option] && fq.option !== 0) return { result: 'no such option' };
  const { acceptQuoteAndOpenJob } = await import('./jobs.js');
  const { job } = await acceptQuoteAndOpenJob(cq.id, { option: fq.option, note: fq.note || undefined }, null);
  await q('UPDATE customer_quotes SET accepted_by=$2 WHERE id=$1', [cq.id, JSON.stringify({ ...fq.acceptedBy, note: fq.note, via: origin.linkId ? 'vendorgate' : 'api' })]);
  return { result: 'job opened', job: job.ref };
}

/* ---------- out ---------- */

/** The VendorGate enquiry behind an RFQ (or the RFQ it is an alternative of). */
export async function enquiryOf(rfqId) {
  const r = await one('SELECT id, parent_rfq_id, link_id, enquiry_id, enquiry FROM rfqs WHERE id=$1', [rfqId]);
  if (!r) return null;
  if (r.enquiry_id) return r;
  return r.parent_rfq_id ? enquiryOf(r.parent_rfq_id) : null;
}

/** freight_quotation.sent: the customer's view of the quotation (as on its PDF) — never buy prices, agents or margins. */
export function quotationData(cq, enquiryId, pdf) {
  const s = cq.snapshot || {};
  const cur = s.currency || cq.currency;
  const options = (s.options || [{ label: 'Option A', ...s }]).map((o, i) => ({
    index: i, label: o.label || `Option ${String.fromCharCode(65 + i)}`, mode: ['FCL', 'LCL', 'AIR'].includes(o.mode) ? o.mode : null,
    transitDays: o.transit_days ?? null,
    sections: (o.sections || []).map((sec) => ({
      name: sec.name,
      charges: sec.lines.map((l) => ({ description: l.description, basis: l.basis || null, quantity: l.qty == null ? null : Number(l.qty), rate: l.sell_rate == null ? null : money(l.sell_rate, cur), amount: money(l.sell_amount, cur) })),
      subtotal: money(sec.subtotal, cur),
    })),
    tax: o.totals?.tax ? money(o.totals.tax, cur) : null,
    total: money(o.totals?.grand_total, cur),
  }));
  return FreightQuotationData.parse({ freightQuotation: {
    enquiryId, number: cq.ref, currency: cur, validUntil: cq.valid_until ? new Date(cq.valid_until).toISOString().slice(0, 10) : null,
    terms: cq.terms || null, options, document: pdf && pdf.length <= MAX_FILE ? pdfFile(`${cq.ref}.pdf`, pdf) : null,
  } });
}

/** Send a quotation to the buyer's VendorGate when its RFQ came from an enquiry. Returns true when it was queued. */
export async function sendQuotationOverLink(cq, pdf) {
  const e = await enquiryOf(cq.rfq_id);
  if (!e) return false;
  if (!e.link_id) return true; // an enquiry through the API: the customer's system reads the quotation there (GET /freight-enquiries/{id})
  const sent = await sendOverLink(e.link_id, 'freight_quotation.sent', quotationData(cq, e.enquiry_id, pdf));
  if (!sent) throw err('This RFQ came from VendorGate, but the link has no reply address. Add it under Administration → Integrations.');
  await q('UPDATE customer_quotes SET sent_to_link_at=now() WHERE id=$1', [cq.id]);
  return true;
}

const dateOnly = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);

/** The BL / AWB of a job's main freight booking, and the final BL file when there is one. */
export async function transportDocumentFor(job) {
  const rfq = job.rfq_id ? await one('SELECT mode FROM rfqs WHERE id=$1', [job.rfq_id]) : null;
  const b = await one("SELECT * FROM bookings WHERE job_id=$1 AND status<>'cancelled' ORDER BY ('freight' = ANY(legs)) DESC, (mbl_awb IS NOT NULL) DESC, id LIMIT 1", [job.id]);
  const bl = await one("SELECT d.*, f.data AS file_data, f.content_type FROM bl_drafts d LEFT JOIN job_files f ON f.id=d.file_id WHERE d.job_id=$1 ORDER BY d.is_final DESC, d.version DESC LIMIT 1", [job.id]);
  const number = job.bl_no || bl?.extracted?.bl_no || b?.mbl_awb;
  if (!number) throw err('Add the BL / AWB number to the main booking (or upload the BL) first');
  const final = !!(bl && (bl.is_final || bl.status === 'final'));
  const file = final && bl.content_type === 'application/pdf' && bl.file_data?.length <= MAX_FILE ? pdfFile(`${number}.pdf`, bl.file_data) : null;
  return TransportDocumentData.parse({ transportDocument: {
    kind: rfq?.mode === 'AIR' || b?.flight_no ? 'AWB' : 'BL', number: String(number).slice(0, 60), final,
    carrier: b?.carrier || null, vessel: b?.vessel || null, voyage: b?.voyage || null, flightNo: b?.flight_no || null,
    portOfLoading: b?.pol || null, portOfDischarge: b?.pod || null, etd: dateOnly(b?.etd), eta: dateOnly(b?.eta),
    containerNos: (b?.container_nos || []).slice(0, 200), jobRef: job.ref, enquiryId: job.enquiry_id || null,
    purchaseOrders: job.purchase_orders || [], document: file,
  } });
}

async function linkedJob(jobId) {
  const job = await one('SELECT * FROM jobs WHERE id=$1', [jobId]);
  if (!job) throw err('Job not found', 404);
  if (!job.link_id) throw err('This job did not come from a buyer on VendorGate');
  return job;
}
const markSent = (jobId, key, number) => q(`UPDATE jobs SET link_sent = link_sent || jsonb_build_object($2::text, jsonb_build_object('number',$3::text,'at',now())) WHERE id=$1`, [jobId, key, number]);

/** transport_document.issued — sent when the agent presses "Send BL / AWB to VendorGate". */
export async function sendTransportDocument(jobId) {
  const job = await linkedJob(jobId);
  const data = await transportDocumentFor(job);
  if (!(await sendOverLink(job.link_id, 'transport_document.issued', data))) throw err('The VendorGate link has no reply address. Add it under Administration → Integrations.');
  await markSent(job.id, 'transportDocument', data.transportDocument.number);
  return { number: data.transportDocument.number, kind: data.transportDocument.kind, withFile: !!data.transportDocument.document };
}

/** What still stops the freight invoice from going to VendorGate (empty when it can go). */
export async function invoiceGaps(job) {
  const gaps = [];
  if (!job.invoice_no) gaps.push('invoice number');
  if (!job.invoice_date) gaps.push('invoice date');
  if (job.invoice_amount == null) gaps.push('amount');
  if (!job.invoice_currency) gaps.push('currency');
  const f = await one("SELECT id FROM job_files WHERE job_id=$1 AND kind='freight_invoice' AND content_type='application/pdf' ORDER BY id DESC LIMIT 1", [job.id]);
  if (!f) gaps.push('invoice PDF');
  return gaps;
}

/** freight_invoice.issued — the recorded customer invoice of a job, with its PDF. `force` sends the same number again. */
export async function sendFreightInvoice(jobId, { force = false } = {}) {
  const job = await linkedJob(jobId);
  const gaps = await invoiceGaps(job);
  if (gaps.length) throw err(`Add the ${gaps.join(', ')} to send the invoice to VendorGate`);
  if (!force && job.link_sent?.invoice?.number === job.invoice_no) return { number: job.invoice_no, already: true };
  const f = await one("SELECT data FROM job_files WHERE job_id=$1 AND kind='freight_invoice' AND content_type='application/pdf' ORDER BY id DESC LIMIT 1", [job.id]);
  if (f.data.length > MAX_FILE) throw err('The invoice PDF is too large to send (4 MB at most)');
  const td = job.link_sent?.transportDocument?.number || null;
  const data = FreightInvoiceData.parse({ freightInvoice: {
    number: job.invoice_no, invoiceDate: dateOnly(job.invoice_date), dueDate: dateOnly(job.due_date), total: money(job.invoice_amount, job.invoice_currency),
    jobRef: job.ref, enquiryId: job.enquiry_id || null, transportDocumentNumber: td, purchaseOrders: job.purchase_orders || [],
    document: pdfFile(`${job.invoice_no.replace(/[^\w.-]+/g, '_')}.pdf`, f.data),
  } });
  if (!(await sendOverLink(job.link_id, 'freight_invoice.issued', data))) throw err('The VendorGate link has no reply address. Add it under Administration → Integrations.');
  await markSent(job.id, 'invoice', job.invoice_no);
  return { number: job.invoice_no, already: false };
}

/** After the invoice fields or files of a linked job change: send it once everything is there. Never throws. */
export async function maybeSendFreightInvoice(jobId) {
  try {
    const job = await one('SELECT * FROM jobs WHERE id=$1', [jobId]);
    if (!job?.link_id || (await invoiceGaps(job)).length || job.link_sent?.invoice?.number === job.invoice_no) return null;
    return await sendFreightInvoice(jobId);
  } catch { return null; }
}
