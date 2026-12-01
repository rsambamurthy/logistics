// Public API and the VendorGate link, against a real Postgres (skipped when none is reachable):
// QUAYLY_TEST_DATABASE_URL, default postgresql://vendor:vendor@localhost:5433/quayly_test (dropped and rebuilt here).
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import express from 'express';

const URL_ = process.env.QUAYLY_TEST_DATABASE_URL || 'postgresql://vendor:vendor@localhost:5433/quayly_test';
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

const order = (over = {}) => ({
  poNumber: 'PO-77', erpId: 'ERP-77', revision: 0, status: 'OPEN', acceptance: 'PENDING', poDate: '2026-12-01', currency: 'USD', total: { amount: '10000.00', currency: 'USD' }, incoterms: 'FOB', paymentTerms: 'Net 30',
  buyer: { entity: { code: 'IN01', name: 'Acme India' }, name: 'Priya Shah', email: 'priya@acme.test' },
  supplier: { code: 'SUP-9', name: 'Harbourline Exports', country: 'CN', city: 'Ningbo' },
  lines: [{ lineNo: 1, itemCode: 'PMP-9', description: 'Centrifugal pump', quantity: 4, uom: 'EA', hsn: '841370', needByDate: '2027-01-15', promisedDate: null, shipTo: { code: 'CHN1', name: 'Chennai Plant' } }],
  ...over,
});

test('VendorGate link, expected shipments and the public API', { skip: !ok && 'no Postgres for the API test' }, async (t) => {
  const { migrate, runAsTenant, pool } = await import('../db.js');
  const { signUp } = await import('../services/tenants.js');
  const { createLink, createKey, revokeKey } = await import('../services/apiAccess.js');
  const { rfqFromProjection } = await import('../services/projections.js');
  const { webhookHeaders, envelope, breakingChanges } = await import('@integrata/api-kit');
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

  // Expected shipments is hidden until the workspace can receive purchase orders
  const { expectedInUse } = await import('../services/projections.js');
  assert.equal(await runAsTenant(tenant, () => expectedInUse(tenant.id)), false);
  const link = await createLink(tenant.id, { name: 'Acme — VendorGate' }, 'Anita');
  assert.equal(await runAsTenant(tenant, () => expectedInUse(tenant.id)), true);
  const send = async (event, data, { secret = link.secret, delivery } = {}) => {
    const env = envelope({ event, product: 'vendorgate', tenant: 'acme', data });
    const body = JSON.stringify(env);
    const r = await fetch(`${base}/inbound/vendorgate/${link.url_token}`, { method: 'POST', body, headers: webhookHeaders({ secret, body, event, delivery: delivery || env.id, product: 'VendorGate' }) });
    return { status: r.status, body: await r.json() };
  };

  // a signed purchase_order.issued becomes an expected shipment; a wrong secret or address is refused; repeats apply once
  assert.equal((await send('purchase_order.issued', order(), { secret: 'whsec_wrong' })).status, 401);
  assert.equal((await fetch(`${base}/inbound/vendorgate/nope`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } })).status, 404);
  const first = await send('purchase_order.issued', order(), { delivery: 'd-1' });
  assert.equal(first.status, 200);
  assert.equal(first.body.result, 'projection saved');
  assert.equal((await send('purchase_order.issued', order(), { delivery: 'd-1' })).body.result, 'already applied');
  assert.equal((await send('purchase_order.issued', { poNumber: 'X' })).status, 422);
  assert.equal((await send('webhook.tested', { message: 'hi' })).body.result, 'test received');

  // revised, then the supplier's shipment notice
  await send('purchase_order.revised', order({ revision: 1, lines: [{ ...order().lines[0], quantity: 6 }] }));
  const shipped = await send('shipment.created', { shipment: { number: 'ASN-1', status: 'SHIPPED', shipDate: '2027-01-05', carrier: 'Maersk', poErpId: 'ERP-77', poNumber: 'PO-77', lines: [{ lineNo: 1, quantity: 6 }] } });
  assert.equal(shipped.body.result, 'shipment noted');

  // public API with a key: list, one, create (idempotent), OpenAPI
  const { key } = await createKey(tenant.id, 'Acme SAP', 'Anita');
  const get = (p) => fetch(`${base}${p}`, { headers: { Authorization: `Bearer ${key}` } }).then(async (r) => ({ status: r.status, body: await r.json() }));
  assert.equal((await fetch(`${base}/shipment-projections`)).status, 401);
  const list = await get('/shipment-projections?status=SHIPPED');
  assert.equal(list.body.total, 1);
  const p = list.body.items[0];
  assert.equal(p.status, 'SHIPPED');
  assert.equal(p.revision, 1);
  assert.equal(p.lines[0].quantity, 6);
  assert.equal(p.shipment.carrier, 'Maersk');
  assert.equal((await get(`/shipment-projections/${p.id}`)).body.poNumber, 'PO-77');
  const post = (b, k) => fetch(`${base}/shipment-projections`, { method: 'POST', body: JSON.stringify(b), headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', ...(k ? { 'Idempotency-Key': k } : {}) } }).then(async (r) => ({ status: r.status, body: await r.json(), replayed: r.headers.get('idempotent-replayed') }));
  const a = await post(order({ erpId: 'SAP-1', poNumber: 'PO-SAP-1' }), 'sap-key-0001');
  const b = await post(order({ erpId: 'SAP-1', poNumber: 'PO-SAP-1' }), 'sap-key-0001');
  assert.equal(a.status, 201);
  assert.deepEqual(b.body, a.body);
  assert.equal(b.replayed, 'true');
  assert.equal((await post(order({ erpId: 'SAP-2' }), 'sap-key-0001')).status, 422);
  assert.equal((await post({ poNumber: 'bad' })).status, 400);
  const doc = (await get('/openapi.json')).body;
  assert.equal(doc.openapi, '3.1.0');
  assert.deepEqual(breakingChanges(doc, doc), []);

  // an RFQ made from the expected shipment carries the order's facts
  const rfq = await runAsTenant(tenant, () => rfqFromProjection(p.id, user.id));
  assert.equal(rfq.requester_ref, 'PO-77');
  assert.equal(rfq.incoterm, 'FOB');
  assert.equal(rfq.pickup_place, 'Ningbo, CN');
  assert.equal(rfq.delivery_place, 'Chennai Plant');
  assert.equal(rfq.mode, 'FCL'); // a real mode, and the legs a FOB buyer pays for
  assert.deepEqual(rfq.legs, ['freight', 'destination_charges', 'import_customs', 'delivery']);
  await assert.rejects(runAsTenant(tenant, () => rfqFromProjection(p.id, user.id)), /already made/);

  // the agent can set an order aside and bring it back
  const { setStatus, listProjections } = await import('../services/projections.js');
  const other = (await get('/shipment-projections?status=EXPECTED')).body.items.find((x) => x.poNumber === 'PO-SAP-1');
  await runAsTenant(tenant, () => setStatus(other.id, 'cancelled'));
  assert.equal((await get(`/shipment-projections/${other.id}`)).body.status, 'CANCELLED');
  assert.equal((await runAsTenant(tenant, () => listProjections({ status: 'cancelled' }))).total, 1);
  await runAsTenant(tenant, () => setStatus(other.id, 'expected'));
  await assert.rejects(runAsTenant(tenant, () => setStatus(other.id, 'gone')), /Unknown status/);

  // a revoked key stops working
  const keys = await (await import('../db.js')).pq('SELECT id FROM api_keys WHERE tenant_id=$1', [tenant.id]);
  await revokeKey(tenant.id, keys[0].id);
  assert.equal((await get('/shipment-projections')).status, 401);
});
