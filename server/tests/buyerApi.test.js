// The public API for a buyer that is not on VendorGate (a key made for one customer), against a real Postgres (skipped when
// none is reachable): enquiry → quotation (sell side only, with the PDF) → accept → booking → freight invoice, and every
// answer limited to that customer.
// QUAYLY_BUYER_TEST_DATABASE_URL, default …/quayly_buyer_test next to QUAYLY_TEST_DATABASE_URL (rebuilt here).
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import express from 'express';

const URL_ = process.env.QUAYLY_BUYER_TEST_DATABASE_URL || (process.env.QUAYLY_TEST_DATABASE_URL || 'postgresql://vendor:vendor@localhost:5433/quayly_test').replace(/\/[^/]+$/, '/quayly_buyer_test');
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

const enquiry = (id = 'ERP-ENQ-1') => ({
  id, number: 'ENQ-77', purchaseOrders: [{ poErpId: 'SAP-4500', poNumber: '4500' }], mode: 'AIR', incoterms: 'EXW Shenzhen',
  origin: { name: 'Shenzhen factory', port: 'SZX', country: 'CN' }, destination: { name: 'Mumbai warehouse', port: 'BOM', country: 'IN' },
  readyDate: '2027-01-05', deliverBy: '2027-01-20', quoteBy: null,
  cargo: { commodity: 'Sensors', packages: 4, grossWeightKg: 320, volumeCbm: 1.8, containers: [], dangerousGoods: false }, notes: null, requestedBy: { name: 'Meera Iyer', email: 'meera@orbit.test' },
});

test('buyer API: enquiry, quotation, accept, booking, invoice — one customer only', { skip: !ok && 'no Postgres for the buyer API test' }, async (t) => {
  const { migrate, runAsTenant, pool, one, q } = await import('../db.js');
  const { signUp } = await import('../services/tenants.js');
  const { createKey } = await import('../services/apiAccess.js');
  const { saveCustomerQuote, emailCustomerQuote } = await import('../services/customerQuote.js');
  const { updateJob, addFiles } = await import('../services/jobs.js');
  const { errorHandler } = await import('@integrata/server-kit');
  const v1 = (await import('../routes/v1.js')).default;
  await migrate();
  const { tenant, user } = await signUp({ company: 'Harbour Freight', name: 'Anita', email: 'anita@harbour.test', password: 'Demo@12345' });
  const app = express();
  app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
  app.use('/api/v1', v1);
  app.use(errorHandler());
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}/api/v1`;
  t.after(async () => { srv.close(); await pool.end(); });
  const inT = (fn) => runAsTenant(tenant, fn);

  const orbit = await inT(() => one("INSERT INTO agents(company, is_agent, is_customer) VALUES('Orbit Electronics', false, true) RETURNING id"));
  const other = await inT(() => one("INSERT INTO agents(company, is_agent, is_customer) VALUES('Other Buyer', false, true) RETURNING id"));
  const orbitKey = (await createKey(tenant.id, 'Orbit SAP', 'Anita', orbit.id)).key;
  const otherKey = (await createKey(tenant.id, 'Other ERP', 'Anita', other.id)).key;
  const ownKey = (await createKey(tenant.id, 'Our middleware', 'Anita')).key;
  const call = async (key, method, path, body, headers = {}) => {
    const r = await fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${key}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const type = r.headers.get('content-type') || '';
    return { status: r.status, type, body: type.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer()) };
  };

  // only a key made for a customer may send enquiries
  assert.equal((await call(ownKey, 'POST', '/freight-enquiries', enquiry())).body.code, 'KEY_NEEDS_CUSTOMER');
  assert.equal((await call(orbitKey, 'POST', '/freight-enquiries', { ...enquiry(), origin: {} })).status, 400);
  const sent = await call(orbitKey, 'POST', '/freight-enquiries', enquiry(), { 'Idempotency-Key': 'orbit-enq-0001' });
  assert.equal(sent.status, 201);
  assert.equal(sent.body.status, 'REQUESTED');
  assert.equal((await call(orbitKey, 'POST', '/freight-enquiries', enquiry())).status, 200); // same id again: unchanged
  const rfq = await inT(() => one('SELECT * FROM rfqs WHERE ref=$1', [sent.body.rfqRef]));
  assert.equal(rfq.requester_id, orbit.id);
  assert.equal(rfq.mode, 'AIR');
  assert.equal(rfq.legs.length, 7); // EXW: the buyer pays for every leg
  assert.equal((await call(otherKey, 'GET', '/freight-enquiries/ERP-ENQ-1')).status, 404);
  assert.equal((await call(otherKey, 'GET', '/freight-enquiries')).body.total, 0);

  // the agent prices it and sends the quotation: Orbit has no email address, its system reads it here
  const partner = await inT(() => one("INSERT INTO agents(company, email) VALUES('Shenzhen Air Partner', 'rates@szpartner.test') RETURNING id"));
  const invite = await inT(() => one("INSERT INTO rfq_invites(rfq_id, agent_id, tag, legs, status) VALUES($1,$2,'T1','{freight}','replied') RETURNING id", [rfq.id, partner.id]));
  const aq = await inT(() => one("INSERT INTO agent_quotes(rfq_id, invite_id, carrier, source) VALUES($1,$2,'Cathay','manual') RETURNING id", [rfq.id, invite.id]));
  await inT(() => q("INSERT INTO quote_lines(agent_quote_id, leg, charge_code, description, basis, rate, currency) VALUES($1,'freight','AFR','Air freight','per_shipment',800,'USD')", [aq.id]));
  const cq = await inT(() => saveCustomerQuote(rfq.id, { currency: 'USD', margin_pct: 25, selection: { freight: aq.id } }, user));
  await inT(() => emailCustomerQuote(cq.id));
  const quoted = (await call(orbitKey, 'GET', '/freight-enquiries/ERP-ENQ-1')).body;
  assert.equal(quoted.status, 'QUOTED');
  assert.equal(quoted.quotations[0].number, cq.ref);
  assert.equal(quoted.quotations[0].options[0].total.amount, '1000.00');
  for (const hidden of ['Shenzhen Air Partner', 'buy', '800', 'margin']) assert.ok(!JSON.stringify(quoted).includes(hidden), `the buyer never sees ${hidden}`);
  const pdf = await call(orbitKey, 'GET', `/freight-enquiries/ERP-ENQ-1/quotations/${cq.ref}/document`);
  assert.equal(pdf.type, 'application/pdf');
  assert.equal(pdf.body.subarray(0, 4).toString(), '%PDF');

  // accept: the job opens, keeping the enquiry and the order
  assert.equal((await call(orbitKey, 'POST', '/freight-enquiries/ERP-ENQ-1/accept', { quotation: 'NOPE', option: 0, acceptedBy: { name: 'Meera' } })).status, 409);
  const acc = await call(orbitKey, 'POST', '/freight-enquiries/ERP-ENQ-1/accept', { quotation: cq.ref, option: 0, acceptedBy: { name: 'Meera Iyer', email: 'meera@orbit.test' }, note: 'Book it' });
  assert.equal(acc.body.status, 'ACCEPTED');
  assert.match(acc.body.job.ref, /^JOB-/);
  assert.equal((await call(otherKey, 'POST', '/freight-enquiries/ERP-ENQ-1/accept', { quotation: cq.ref, option: 0, acceptedBy: { name: 'x' } })).status, 404);
  const job = await inT(() => one('SELECT * FROM jobs WHERE ref=$1', [acc.body.job.ref]));
  assert.equal(job.enquiry_id, 'ERP-ENQ-1');
  assert.equal(job.link_id, null);

  // booking with its AWB, and the agent's invoice with the PDF
  await inT(() => q("UPDATE bookings SET mbl_awb='160-12345675', carrier='Cathay', flight_no='CX 695', pol='SZX', pod='BOM', etd='2027-01-07', eta='2027-01-08' WHERE job_id=$1", [job.id]));
  const b = (await call(orbitKey, 'GET', '/bookings')).body;
  assert.equal(b.total, 1);
  assert.deepEqual(b.items[0].transportDocument, { kind: 'AWB', number: '160-12345675', final: false });
  assert.equal(b.items[0].bookings[0].flightNo, 'CX 695');
  assert.equal((await call(otherKey, 'GET', '/bookings')).body.total, 0);
  assert.equal((await call(otherKey, 'GET', `/bookings/${job.ref}`)).status, 404);
  await inT(() => updateJob(job.id, { invoice_no: 'HF/26-27/051', invoice_date: '2027-01-09', invoice_amount: 1000, invoice_currency: 'USD', due_date: '2027-02-08' }));
  await inT(() => addFiles(job.id, [{ originalname: 'HF-051.pdf', mimetype: 'application/pdf', size: 20, buffer: Buffer.from('%PDF-1.4 freight invoice') }], 'freight_invoice', user));
  const inv = (await call(orbitKey, 'GET', '/freight-invoices')).body.items[0];
  assert.deepEqual({ number: inv.number, total: inv.total, transportDocumentNumber: inv.transportDocumentNumber, hasDocument: inv.hasDocument },
    { number: 'HF/26-27/051', total: { amount: '1000.00', currency: 'USD' }, transportDocumentNumber: null, hasDocument: true });
  const ipdf = await call(orbitKey, 'GET', `/freight-invoices/${encodeURIComponent('HF/26-27/051')}/document`);
  assert.equal(ipdf.body.toString(), '%PDF-1.4 freight invoice');
  assert.equal((await call(otherKey, 'GET', `/freight-invoices/${encodeURIComponent('HF/26-27/051')}/document`)).status, 404);

  // cancel another enquiry; an accepted one can't be cancelled here
  await call(orbitKey, 'POST', '/freight-enquiries', enquiry('ERP-ENQ-2'));
  assert.equal((await call(orbitKey, 'POST', '/freight-enquiries/ERP-ENQ-2/cancel', { reason: 'Supplier ships DAP' })).body.status, 'CANCELLED');
  assert.equal((await call(orbitKey, 'POST', '/freight-enquiries/ERP-ENQ-1/cancel', { reason: 'Changed my mind' })).status, 409);
  assert.deepEqual((await call(orbitKey, 'GET', '/freight-enquiries?status=CANCELLED')).body.items.map((e) => e.id), ['ERP-ENQ-2']);

  // expected shipments: a customer key adds and sees only its own
  const po = { poNumber: 'PO-9', erpId: 'SAP-9', revision: 0, status: 'OPEN', poDate: null, currency: 'USD', total: null, incoterms: 'EXW', buyer: { entity: null, name: null, email: null },
    supplier: { code: 'S1', name: 'Shenzhen Sensors', country: 'CN', city: 'Shenzhen' }, lines: [{ lineNo: 1, itemCode: null, description: 'Sensors', quantity: 100, uom: 'EA', needByDate: null, shipTo: null }] };
  const added = await call(orbitKey, 'POST', '/shipment-projections', po);
  assert.equal(added.status, 201);
  assert.equal((await call(orbitKey, 'GET', '/shipment-projections')).body.total, 1);
  assert.equal((await call(otherKey, 'GET', '/shipment-projections')).body.total, 0);
  assert.equal((await call(otherKey, 'GET', `/shipment-projections/${added.body.id}`)).status, 404);
  assert.equal((await call(ownKey, 'GET', '/shipment-projections')).body.total, 1); // the agent's own key sees everything
});
