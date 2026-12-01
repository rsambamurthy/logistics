// Freight with a buyer on VendorGate, over the link, against a real Postgres (skipped when none is reachable):
// readiness notice → expected shipment READY; freight enquiry → draft RFQ; quotation → back to VendorGate (sell prices
// only, with the PDF); acceptance → job; BL / AWB and the freight invoice → back to VendorGate. A stand-in VendorGate
// records what it receives and checks every signature.
// QUAYLY_FREIGHT_TEST_DATABASE_URL, default postgresql://vendor:vendor@localhost:5433/quayly_freight_test (rebuilt here).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import pg from 'pg';
import express from 'express';

const URL_ = process.env.QUAYLY_FREIGHT_TEST_DATABASE_URL || (process.env.QUAYLY_TEST_DATABASE_URL || 'postgresql://vendor:vendor@localhost:5433/quayly_test').replace(/\/[^/]+$/, '/quayly_freight_test');
async function freshDb() {
  const admin = new pg.Client({ connectionString: URL_.replace(/\/[^/]+$/, '/postgres') });
  try { await admin.connect(); } catch { return false; }
  const name = URL_.split('/').pop();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  return true;
}
const ok = await freshDb();
process.env.DATABASE_URL = URL_;
process.env.SIDE_EFFECTS = 'off';

const order = {
  poNumber: 'PO-88', erpId: 'ERP-88', revision: 0, status: 'OPEN', acceptance: 'ACCEPTED', poDate: '2026-12-01', currency: 'USD', total: { amount: '24000.00', currency: 'USD' }, incoterms: 'FOB Ningbo',
  buyer: { entity: { code: 'IN01', name: 'Acme India' }, name: 'Priya Shah', email: 'priya@acme.test' },
  supplier: { code: 'SUP-9', name: 'Harbourline Exports', country: 'CN', city: 'Ningbo' },
  lines: [{ lineNo: 1, itemCode: 'PMP-9', description: 'Centrifugal pump', quantity: 12, uom: 'EA', needByDate: '2027-02-10', shipTo: { code: 'CHN1', name: 'Chennai Plant' } }],
};
const readiness = (status = 'SUBMITTED') => ({ readinessNotice: {
  number: 'RN-2026-0001', status, poErpId: 'ERP-88', poNumber: 'PO-88', supplier: { code: 'SUP-9', name: 'Harbourline Exports' }, readyDate: '2027-01-05',
  pickup: { name: 'Harbourline factory', city: 'Ningbo', country: 'CN' }, contact: { name: 'Li Wei', email: 'li@harbourline.test', phone: null },
  packages: 12, packageType: 'crates', grossWeightKg: 4800, volumeCbm: 22.5, dangerousGoods: false, notes: null, lines: [{ lineNo: 1, quantity: 12, uom: 'EA' }],
} });
const enquiry = (status = 'REQUESTED') => ({ freightEnquiry: {
  id: 'fe_001', number: 'FE-2026-0001', status, purchaseOrders: [{ poErpId: 'ERP-88', poNumber: 'PO-88' }], mode: 'FCL', incoterms: 'FOB Ningbo',
  origin: { name: 'Ningbo', port: 'CNNGB', country: 'CN' }, destination: { name: 'Chennai Plant', port: 'INMAA', country: 'IN' },
  readyDate: '2027-01-05', deliverBy: '2027-02-10', quoteBy: '2026-12-08T12:00:00Z',
  cargo: { commodity: 'Centrifugal pumps', hsCode: '841370', packages: 12, packageType: 'crates', grossWeightKg: 4800, volumeCbm: 22.5, containers: [{ type: '20GP', count: 1 }], dangerousGoods: false },
  notes: 'Please include destination handling.', requestedBy: { name: 'Priya Shah', email: 'priya@acme.test' }, cancelReason: null,
} });

test('freight with a buyer on VendorGate', { skip: !ok && 'no Postgres for the freight test' }, async (t) => {
  const { migrate, runAsTenant, pool, one, q } = await import('../db.js');
  const { signUp } = await import('../services/tenants.js');
  const { createLink, listLinks } = await import('../services/apiAccess.js');
  const { setReplyTarget, linkDeliveries, sweepLinkDeliveries } = await import('../services/linkOut.js');
  const { saveCustomerQuote, emailCustomerQuote } = await import('../services/customerQuote.js');
  const { sendTransportDocument, sendFreightInvoice, maybeSendFreightInvoice } = await import('../services/freight.js');
  const { loadJob, updateJob, addFiles } = await import('../services/jobs.js');
  const { webhookHeaders, envelope, verifyWebhook, EVENT_DATA } = await import('@integrata/api-kit');
  const { errorHandler } = await import('@integrata/server-kit');
  const v1 = (await import('../routes/v1.js')).default;
  await migrate();
  const { tenant, user } = await signUp({ company: 'Harbour Freight', name: 'Anita', email: 'anita@harbour.test', password: 'Demo@12345' });

  // Quayly's public API
  const app = express();
  app.use(express.json({ limit: '5mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));
  app.use('/api/v1', v1);
  app.use(errorHandler());
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}/api/v1`;

  // a stand-in for the buyer's VendorGate inbound address; answers 500 while `down`
  const vgSecret = 'whsec_vendorgate_reply_secret_01';
  const got = [];
  let down = false;
  const vg = http.createServer((req, res) => {
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const v = verifyWebhook({ secret: vgSecret, body, header: (n) => req.headers[n.toLowerCase()] });
      if (down) { res.writeHead(500); return res.end('down'); }
      got.push({ ok: v.ok, delivery: req.headers['x-integrata-delivery'], env: JSON.parse(body.toString()) });
      res.writeHead(v.ok ? 200 : 401, { 'Content-Type': 'application/json' }); res.end('{"received":true}');
    });
  }).listen(0);
  const vgUrl = `http://127.0.0.1:${vg.address().port}/api/v1/inbound/quayly/qtok_abcdefghijklmnop`;
  t.after(async () => { srv.close(); vg.close(); await pool.end(); });

  const customer = await runAsTenant(tenant, () => one("INSERT INTO agents(company, email, is_agent, is_customer) VALUES('Acme India', NULL, false, true) RETURNING id"));
  const link = await createLink(tenant.id, { name: 'Acme — VendorGate', customer_id: customer.id }, 'Anita');
  const send = async (event, data, delivery) => {
    const env = envelope({ event, product: 'vendorgate', tenant: 'acme', data });
    const body = JSON.stringify(env);
    const r = await fetch(`${base}/inbound/vendorgate/${link.url_token}`, { method: 'POST', body, headers: webhookHeaders({ secret: link.secret, body, event, delivery: delivery || env.id, product: 'VendorGate' }) });
    return { status: r.status, body: await r.json() };
  };
  const inT = (fn) => runAsTenant(tenant, fn);

  // the reply address must be VendorGate's inbound address with its secret
  await assert.rejects(setReplyTarget(tenant.id, link.id, { url: 'http://127.0.0.1:9/elsewhere', secret: vgSecret }), /ends in \/api\/v1\/inbound\/quayly/);
  await assert.rejects(setReplyTarget(tenant.id, link.id, { url: vgUrl }), /signing secret/);
  await setReplyTarget(tenant.id, link.id, { url: vgUrl, secret: vgSecret });
  assert.equal((await listLinks(tenant.id))[0].reply_ready, true);

  // order, then the supplier's readiness notice: the expected shipment is READY with the cargo facts
  assert.equal((await send('purchase_order.issued', order)).body.result, 'projection saved');
  const ready = await send('readiness_notice.submitted', readiness());
  assert.equal(ready.body.result, 'marked ready');
  const proj = await inT(() => one('SELECT * FROM shipment_projections WHERE source_ref=$1', ['ERP-88']));
  assert.equal(proj.status, 'ready');
  assert.equal(proj.readiness.grossWeightKg, 4800);
  assert.equal((await send('readiness_notice.submitted', { readinessNotice: { number: 'x' } })).status, 422);

  // the freight enquiry becomes a draft RFQ with the buyer's legs (FOB: freight onwards), linked to the order
  const fe = await send('freight_enquiry.requested', enquiry(), 'dlv-fe-1');
  assert.equal(fe.body.result, 'rfq created');
  const rfq = await inT(() => one('SELECT * FROM rfqs WHERE id=$1', [fe.body.id]));
  assert.equal(rfq.mode, 'FCL');
  assert.deepEqual(rfq.legs, ['freight', 'destination_charges', 'import_customs', 'delivery']);
  assert.deepEqual(rfq.containers, [{ type: '20GP', qty: 1 }]);
  assert.equal(rfq.requester_id, customer.id);
  assert.equal(rfq.pol, 'CNNGB');
  assert.equal(Number(rfq.gross_weight_kg), 4800);
  assert.equal(rfq.enquiry.number, 'FE-2026-0001');
  assert.equal((await inT(() => one('SELECT rfq_id FROM shipment_projections WHERE id=$1', [proj.id]))).rfq_id, rfq.id);
  assert.equal((await send('freight_enquiry.requested', enquiry(), 'dlv-fe-1')).body.result, 'already applied');
  assert.equal((await send('freight_enquiry.requested', enquiry(), 'dlv-fe-2')).body.result, 'already received');

  // a partner agent's rates, and the agent's quotation to the buyer at 10 % margin
  const partner = await inT(() => one("INSERT INTO agents(company, email) VALUES('Ningbo Partner Logistics', 'rates@nbpartner.test') RETURNING id"));
  const invite = await inT(() => one("INSERT INTO rfq_invites(rfq_id, agent_id, tag, legs, status) VALUES($1,$2,'T1',$3,'replied') RETURNING id", [rfq.id, partner.id, rfq.legs]));
  const aq = await inT(() => one("INSERT INTO agent_quotes(rfq_id, invite_id, transit_days, carrier, source) VALUES($1,$2,18,'Maersk','manual') RETURNING id", [rfq.id, invite.id]));
  await inT(() => q("INSERT INTO quote_lines(agent_quote_id, leg, charge_code, description, basis, rate, currency) VALUES($1,'freight','OFR','Ocean freight 20GP','per_container',1000,'USD'), ($1,'destination_charges','THC','Destination THC','per_container',200,'USD')", [aq.id]));
  const cq = await inT(() => saveCustomerQuote(rfq.id, { currency: 'USD', margin_pct: 10, selection: { freight: aq.id, destination_charges: aq.id } }, user));

  // sent: no email address for this customer, so it goes over the link only
  await inT(() => emailCustomerQuote(cq.id));
  const sent = got.find((g) => g.env.event === 'freight_quotation.sent');
  assert.ok(sent?.ok, 'signed with the reply secret');
  const fq = EVENT_DATA['freight_quotation.sent'].parse(sent.env.data).freightQuotation;
  assert.equal(fq.enquiryId, 'fe_001');
  assert.equal(fq.number, cq.ref);
  assert.equal(fq.options[0].total.amount, '1320.00');
  assert.equal(fq.options[0].sections[0].charges[0].rate.amount, '1100.00');
  assert.equal(fq.options[0].transitDays, null);
  assert.match(fq.document.fileName, /\.pdf$/);
  const raw = JSON.stringify(sent.env.data);
  for (const secret of ['Ningbo Partner', 'buy', '"1000', 'margin', 'profit']) assert.ok(!raw.includes(secret), `the buyer never sees ${secret}`);
  assert.equal((await inT(() => one('SELECT status, sent_to_link_at FROM customer_quotes WHERE id=$1', [cq.id]))).status, 'sent');

  // the buyer accepts in VendorGate: the job opens, keeping the link and the purchase order
  const acc = { freightQuotation: { enquiryId: 'fe_001', number: cq.ref, option: 0, acceptedBy: { name: 'Priya Shah', email: 'priya@acme.test' }, note: 'Go ahead' } };
  const accepted = await send('freight_quotation.accepted', acc);
  assert.equal(accepted.body.result, 'job opened');
  assert.equal((await send('freight_quotation.accepted', acc)).body.result, 'already accepted');
  const job = await inT(() => one('SELECT * FROM jobs WHERE customer_quote_id=$1', [cq.id]));
  assert.equal(job.link_id, link.id);
  assert.deepEqual(job.purchase_orders, [{ poErpId: 'ERP-88', poNumber: 'PO-88' }]);
  assert.equal((await inT(() => one('SELECT accepted_by FROM customer_quotes WHERE id=$1', [cq.id]))).accepted_by.via, 'vendorgate');

  // BL: needs a number first, then goes back with the booking's facts
  await assert.rejects(inT(() => sendTransportDocument(job.id)), /BL \/ AWB number/);
  await inT(() => q("UPDATE bookings SET mbl_awb='MAEU123456789', carrier='Maersk', vessel='Maersk Kolkata', voyage='452W', pol='CNNGB', pod='INMAA', etd='2027-01-08', eta='2027-01-26', container_nos='{MSKU1234565}' WHERE job_id=$1", [job.id]));
  const td = await inT(() => sendTransportDocument(job.id));
  assert.deepEqual(td, { number: 'MAEU123456789', kind: 'BL', withFile: false });
  const tdData = got.find((g) => g.env.event === 'transport_document.issued').env.data.transportDocument;
  assert.equal(tdData.vessel, 'Maersk Kolkata');
  assert.deepEqual(tdData.purchaseOrders, [{ poErpId: 'ERP-88', poNumber: 'PO-88' }]);

  // invoice: goes by itself once number, date, amount, currency and the PDF are all there — once per number
  let view = await inT(() => loadJob(job.id));
  assert.deepEqual(view.vendorgate.invoiceGaps, ['invoice number', 'invoice date', 'amount', 'currency', 'invoice PDF']);
  await inT(() => updateJob(job.id, { invoice_no: 'HF/26-27/041', invoice_date: '2027-01-10', invoice_amount: 1320, invoice_currency: 'USD', due_date: '2027-02-09' }));
  assert.equal(await inT(() => maybeSendFreightInvoice(job.id)), null); // no PDF yet
  await inT(() => addFiles(job.id, [{ originalname: 'HF-041.pdf', mimetype: 'application/pdf', size: 20, buffer: Buffer.from('%PDF-1.4 freight invoice') }], 'freight_invoice', user));
  assert.deepEqual(await inT(() => maybeSendFreightInvoice(job.id)), { number: 'HF/26-27/041', already: false });
  assert.equal(await inT(() => maybeSendFreightInvoice(job.id)), null);
  const inv = got.find((g) => g.env.event === 'freight_invoice.issued').env.data.freightInvoice;
  assert.deepEqual(inv.total, { amount: '1320.00', currency: 'USD' });
  assert.equal(inv.transportDocumentNumber, 'MAEU123456789');
  assert.equal(Buffer.from(inv.document.base64, 'base64').toString(), '%PDF-1.4 freight invoice');
  assert.deepEqual(await inT(() => sendFreightInvoice(job.id)), { number: 'HF/26-27/041', already: true });
  view = await inT(() => loadJob(job.id));
  assert.equal(view.vendorgate.sent.invoice.number, 'HF/26-27/041');

  // a failed delivery is retried by the sweep, and every delivery is in the link's log
  down = true;
  await inT(() => sendFreightInvoice(job.id, { force: true }));
  let log = await linkDeliveries(tenant.id, link.id);
  assert.equal(log[0].status, 'FAILED');
  assert.ok(log[0].next_attempt_at);
  down = false;
  await (await import('../db.js')).pq("UPDATE link_deliveries SET next_attempt_at=now() WHERE id=$1", [log[0].id]);
  assert.equal(await sweepLinkDeliveries(), 1);
  log = await linkDeliveries(tenant.id, link.id);
  assert.equal(log[0].status, 'SENT');
  assert.ok(got.every((g) => g.ok), 'every delivery was signed with the reply secret');

  // the buyer cancels another enquiry: its RFQ is closed
  await send('freight_enquiry.requested', { freightEnquiry: { ...enquiry().freightEnquiry, id: 'fe_002', number: 'FE-2026-0002' } });
  const cancelled = await send('freight_enquiry.cancelled', { freightEnquiry: { ...enquiry('CANCELLED').freightEnquiry, id: 'fe_002', number: 'FE-2026-0002', cancelReason: 'Supplier will ship CIF' } });
  assert.equal(cancelled.body.result, 'rfq closed');
});
