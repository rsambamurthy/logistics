// Expected shipments ("shipment projections"): purchase orders a customer's buyer has issued to a supplier, which this
// C&F agent will move. They arrive as signed events from the buyer's VendorGate (purchase_order.issued / revised,
// shipment.created / cancelled) or through POST /api/v1/shipment-projections — both go through upsertFromOrder().
// Event data is checked with the shared contracts in @integrata/api-kit (the same schemas VendorGate builds with).
import { PurchaseOrderData, ShipmentData, PurchaseOrderAcceptedData } from '@integrata/api-kit';
import { q, one, pone } from '../db.js';
import { createRfq } from './rfq.js';
import { log } from '../lib/log.js';

const err = (msg, status = 400, code) => Object.assign(new Error(msg), { status, code });
export const STATUSES = ['expected', 'ready', 'shipped', 'cancelled'];

const earliest = (lines) => lines.map((l) => l.needByDate).filter(Boolean).sort()[0] || null;
const shipToOf = (lines) => lines.find((l) => l.shipTo)?.shipTo || null;
const note = (event, text) => JSON.stringify([{ at: new Date().toISOString(), event, note: text }]);

/** Insert or update the projection for one purchase order. `order` matches PurchaseOrderData. */
export async function upsertFromOrder({ source, buyerRef = '', linkId = null, customerId = null, event = 'purchase_order.issued' }, order) {
  const o = PurchaseOrderData.parse(order);
  const lines = o.lines.map((l) => ({ lineNo: l.lineNo, itemCode: l.itemCode, description: l.description, quantity: l.quantity, uom: l.uom, hsn: l.hsn ?? null, needByDate: l.needByDate, shipTo: l.shipTo }));
  const text = event === 'purchase_order.revised' ? `Revision ${o.revision}` : `Purchase order ${o.poNumber} issued to ${o.supplier.name || o.supplier.code}`;
  return one(
    `INSERT INTO shipment_projections(source, source_ref, buyer_ref, link_id, customer_id, po_number, revision, supplier, buyer, incoterm, total, ship_to, need_by, lines, history)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     ON CONFLICT (source, buyer_ref, source_ref) DO UPDATE SET
       po_number=EXCLUDED.po_number, revision=GREATEST(shipment_projections.revision, EXCLUDED.revision), supplier=EXCLUDED.supplier, buyer=EXCLUDED.buyer,
       incoterm=EXCLUDED.incoterm, total=EXCLUDED.total, ship_to=EXCLUDED.ship_to, need_by=EXCLUDED.need_by, lines=EXCLUDED.lines,
       customer_id=COALESCE(shipment_projections.customer_id, EXCLUDED.customer_id),
       history=shipment_projections.history || EXCLUDED.history, updated_at=now()
     RETURNING *`,
    [source, o.erpId, buyerRef, linkId, customerId, o.poNumber, o.revision, JSON.stringify(o.supplier), JSON.stringify(o.buyer), o.incoterms, o.total ? JSON.stringify(o.total) : null,
      JSON.stringify(shipToOf(lines)), earliest(lines), JSON.stringify(lines), note(event, text)]
  );
}

async function byOrder(source, buyerRef, erpId) {
  return one('SELECT * FROM shipment_projections WHERE source=$1 AND buyer_ref=$2 AND source_ref=$3', [source, buyerRef, erpId]);
}

/**
 * Apply one verified event from another system. Each delivery is applied once (inbound_events). Unknown events are
 * accepted and ignored, so a buyer can subscribe to more than Quayly uses. Returns what happened, for the sender's log.
 */
export async function applyEvent(link, env, deliveryId) {
  const first = await one('INSERT INTO inbound_events(delivery_id, event) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING delivery_id', [deliveryId, env.event]);
  if (!first) return { result: 'already applied' };
  const ctx = { source: link.source, buyerRef: env.tenant || '', linkId: link.id, customerId: link.customer_id || null, event: env.event };
  switch (env.event) {
    case 'purchase_order.issued':
    case 'purchase_order.revised': {
      const p = await upsertFromOrder(ctx, env.data);
      return { result: 'projection saved', id: p.id };
    }
    case 'purchase_order.accepted': {
      const d = PurchaseOrderAcceptedData.parse(env.data);
      const p = await byOrder(link.source, ctx.buyerRef, d.purchaseOrder.erpId);
      if (!p) return { result: 'no projection for this order' };
      const promised = d.purchaseOrder.lines.map((l) => l.promisedDate).filter(Boolean).sort()[0];
      await q("UPDATE shipment_projections SET history=history || $2::jsonb, updated_at=now() WHERE id=$1", [p.id, note(env.event, `Supplier accepted${promised ? `, promised ${promised}` : ''}`)]);
      return { result: 'noted', id: p.id };
    }
    case 'shipment.created':
    case 'shipment.cancelled': {
      const { shipment: s } = ShipmentData.parse(env.data);
      const p = await byOrder(link.source, ctx.buyerRef, s.poErpId);
      if (!p) return { result: 'no projection for this order' };
      const cancelled = env.event === 'shipment.cancelled';
      await q(`UPDATE shipment_projections SET status=$2, shipment=$3, history=history || $4::jsonb, updated_at=now() WHERE id=$1`,
        [p.id, cancelled ? 'expected' : 'shipped', cancelled ? null : JSON.stringify(s),
          note(env.event, cancelled ? `Shipment notice ${s.number} cancelled${s.cancelReason ? `: ${s.cancelReason}` : ''}` : `Shipment notice ${s.number}${s.shipDate ? `, shipped ${s.shipDate}` : ''}${s.carrier ? `, ${s.carrier}` : ''}`)]);
      return { result: 'shipment noted', id: p.id };
    }
    case 'readiness_notice.submitted':
    case 'readiness_notice.cancelled': {
      const r = env.data.readinessNotice;
      const p = await byOrder(link.source, ctx.buyerRef, r.poErpId);
      if (!p) return { result: 'no projection for this order' };
      const cancelled = r.status === 'CANCELLED';
      const status = ['shipped', 'cancelled'].includes(p.status) ? p.status : cancelled ? 'expected' : 'ready';
      const text = cancelled ? `Readiness notice ${r.number} withdrawn` : `Goods ready ${r.readyDate}${r.packages ? `, ${r.packages} packages` : ''}${r.grossWeightKg ? `, ${r.grossWeightKg} kg` : ''}${r.volumeCbm ? `, ${r.volumeCbm} cbm` : ''}`;
      await q('UPDATE shipment_projections SET status=$2, readiness=$3, history=history || $4::jsonb, updated_at=now() WHERE id=$1',
        [p.id, status, cancelled ? null : JSON.stringify(r), note(env.event, text)]);
      return { result: cancelled ? 'readiness withdrawn' : 'marked ready', id: p.id };
    }
    case 'freight_enquiry.requested':
      return import('./freight.js').then((f) => f.rfqFromEnquiry(f.originOfLink(link), ctx.buyerRef, env.data.freightEnquiry));
    case 'freight_enquiry.cancelled':
      return import('./freight.js').then((f) => f.cancelEnquiry(f.originOfLink(link), env.data.freightEnquiry));
    case 'freight_quotation.accepted':
      return import('./freight.js').then((f) => f.acceptFromBuyer(f.originOfLink(link), env.data.freightQuotation));
    case 'webhook.tested':
      return { result: 'test received' };
    default:
      log.info(`inbound event ignored: ${env.event}`);
      return { result: 'ignored' };
  }
}

/* ---------------- reading ---------------- */

const STATUS_CODE = { expected: 'EXPECTED', ready: 'READY', shipped: 'SHIPPED', cancelled: 'CANCELLED' };

/** The public API shape (camelCase, UPPER_SNAKE status). */
export function apiView(p) {
  return {
    id: p.id, source: p.source, poNumber: p.po_number, sourceRef: p.source_ref, revision: p.revision, status: STATUS_CODE[p.status] || p.status.toUpperCase(),
    supplier: p.supplier, buyer: p.buyer, incoterm: p.incoterm, total: p.total, shipTo: p.ship_to, needBy: p.need_by, lines: p.lines, shipment: p.shipment,
    rfqId: p.rfq_id, createdAt: p.created_at, updatedAt: p.updated_at,
  };
}

export async function listProjections({ status, since, page = 1, pageSize = 50, customerId = null } = {}) {
  const where = [], vals = [];
  if (customerId) { vals.push(customerId); where.push(`p.customer_id=$${vals.length}`); }
  if (status) { vals.push(status); where.push(`p.status=$${vals.length}`); }
  if (since) { vals.push(since); where.push(`p.updated_at > $${vals.length}`); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = (await one(`SELECT count(*)::int AS n FROM shipment_projections p ${w}`, vals)).n;
  vals.push(pageSize, (page - 1) * pageSize);
  const items = await q(`SELECT p.*, a.company AS customer_name, r.ref AS rfq_ref FROM shipment_projections p
    LEFT JOIN agents a ON a.id=p.customer_id LEFT JOIN rfqs r ON r.id=p.rfq_id ${w}
    ORDER BY p.need_by NULLS LAST, p.updated_at DESC LIMIT $${vals.length - 1} OFFSET $${vals.length}`, vals);
  return { items, total };
}

export async function getProjection(id) {
  const p = await one('SELECT p.*, a.company AS customer_name, r.ref AS rfq_ref FROM shipment_projections p LEFT JOIN agents a ON a.id=p.customer_id LEFT JOIN rfqs r ON r.id=p.rfq_id WHERE p.id=$1', [id]);
  if (!p) throw err('Not found', 404);
  return p;
}

export const expectedCount = async () => (await one("SELECT count(*)::int AS n FROM shipment_projections WHERE status IN ('expected','ready') AND rfq_id IS NULL")).n;

/**
 * Expected shipments is in use once the workspace can receive purchase orders (a customer connected on VendorGate or an
 * API key) or has received one. Until then the menu is hidden: most agents work from RFQs and email only.
 */
export async function expectedInUse(tenantId) {
  const linked = await pone(`SELECT EXISTS (SELECT 1 FROM inbound_links WHERE tenant_id=$1)
    OR EXISTS (SELECT 1 FROM api_keys WHERE tenant_id=$1 AND revoked_at IS NULL) AS yes`, [tenantId]);
  return linked.yes || !!(await one('SELECT 1 AS x FROM shipment_projections LIMIT 1'));
}

/** Make a draft RFQ from a projection: origin from the supplier, destination from the ship-to, cargo from the lines. */
export async function rfqFromProjection(id, userId) {
  const p = await getProjection(id);
  if (p.rfq_id) throw err(`RFQ ${p.rfq_ref} was already made from this order`, 409);
  const s = p.supplier || {};
  const lines = p.lines || [];
  const commodity = lines.map((l) => `${l.description}${l.quantity ? ` × ${l.quantity}${l.uom ? ` ${l.uom}` : ''}` : ''}`).join('; ').slice(0, 500);
  const r = p.readiness || null; // the supplier's readiness notice, when there is one
  const { rfqDraft } = await import('./freight.js');
  const rfq = await createRfq({
    ...rfqDraft({ incoterm: p.incoterm, volumeCbm: r?.volumeCbm ?? null }),
    requester_id: p.customer_id || null, requester_role: 'customer', requester_ref: p.po_number,
    pickup_place: (r?.pickup && [r.pickup.name, r.pickup.city, r.pickup.country].filter(Boolean).join(', ')) || [s.city, s.country].filter(Boolean).join(', ') || null,
    delivery_place: p.ship_to?.name || null, commodity,
    ready_date: r?.readyDate || null, packages: r?.packages ?? null, package_type: r?.packageType || null,
    gross_weight_kg: r?.grossWeightKg ?? null, volume_cbm: r?.volumeCbm ?? null, dangerous_goods: r?.dangerousGoods ?? null,
    hs_code: lines.find((l) => l.hsn)?.hsn || null,
    cargo_value: p.total ? Number(p.total.amount) : null, cargo_value_currency: p.total?.currency || null,
    deliver_by: p.need_by || null,
    notes: `From purchase order ${p.po_number} (rev ${p.revision}) — supplier ${s.name || s.code}${p.buyer?.name ? `, buyer ${p.buyer.name}` : ''}.`,
  }, userId);
  await q("UPDATE shipment_projections SET rfq_id=$2, history=history || $3::jsonb, updated_at=now() WHERE id=$1", [id, rfq.id, note('rfq.created', `RFQ ${rfq.ref} made`)]);
  return rfq;
}

export async function setStatus(id, status) {
  if (!STATUSES.includes(status)) throw err('Unknown status');
  const r = await one("UPDATE shipment_projections SET status=$2, history=history || $3::jsonb, updated_at=now() WHERE id=$1 RETURNING *", [id, status, note('status', `Marked ${status}`)]);
  if (!r) throw err('Not found', 404);
  return r;
}
