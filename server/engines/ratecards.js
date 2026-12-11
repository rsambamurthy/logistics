// Rate card matching: turns stored buy rates into quote lines for an RFQ. Pure functions.
import { shipmentMetrics, quoteTotals } from './costing.js';
import { rfqCargoType, cardIncoterms, ORIGIN_LEGS, isPct, legName } from './charges.js';

const tokens = (s) =>
  String(s || '')
    .toLowerCase()
    .split(/[,;/|()]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 1);

/** A card place like "Chennai, INMAA, Sriperumbudur" matches if any alias appears in the RFQ place. Blank card place = anywhere. */
export function placeMatches(cardPlace, rfqPlace) {
  const ct = tokens(cardPlace);
  if (!ct.length || ct.includes('any') || ct.includes('*')) return true;
  const r = String(rfqPlace || '').toLowerCase();
  if (!r) return false;
  const rt = tokens(rfqPlace);
  return ct.some((c) => r.includes(c) || rt.some((x) => c.includes(x) && x.length > 3));
}

/** Which RFQ places a leg runs between. Single-location legs use the card's origin only. */
export function legPlaces(leg, rfq) {
  switch (leg) {
    case 'pickup': return [rfq.pickup_place, rfq.pol];
    case 'export_customs':
    case 'origin_charges': return [rfq.pol, null];
    case 'freight': return [rfq.pol, rfq.pod];
    case 'destination_charges':
    case 'import_customs': return [rfq.pod, null];
    case 'delivery': return [rfq.pod, rfq.delivery_place];
    default: return [rfq.pol, rfq.pod];
  }
}

const dayStr = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);

export function cardMatches(card, rfq, onDate = new Date()) {
  if (!card.active) return false;
  if (!(rfq.legs || []).includes(card.leg)) return false;
  if (card.mode && card.mode !== 'ANY' && card.mode !== rfq.mode) return false;
  if (card.cargo_type && card.cargo_type !== rfqCargoType(rfq)) return false;
  // a card tied to Incoterms (an agent's "Exworks" vs "FCA" charge) applies only to RFQs on those terms
  const terms = cardIncoterms(card.incoterm);
  if (terms.length && !terms.includes(String(rfq.incoterm || '').toUpperCase())) return false;
  const d = dayStr(onDate);
  if (card.valid_from && dayStr(card.valid_from) > d) return false;
  if (card.valid_to && dayStr(card.valid_to) < d) return false;
  const [from, to] = legPlaces(card.leg, rfq);
  if (!placeMatches(card.origin, from)) return false;
  if (to !== null && card.destination && !placeMatches(card.destination, to)) return false;
  return true;
}

function metricFor(basis, m) {
  if (basis === 'per_kg') return m.chargeableKg;
  if (basis === 'per_cbm') return m.cbm;
  if (basis === 'per_wm') return m.wm;
  if (basis === 'per_package') return m.packages;
  return m.kg;
}

const MEASURED = ['per_kg', 'per_cbm', 'per_wm'];
const hasBreak = (l) => MEASURED.includes(l.basis) && (l.qty_from != null || l.qty_to != null);
const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));

/**
 * Weight / volume breaks (air +45, +100, +300…; LCL slabs), one group per charge:
 * - the break used is the highest one the shipment reaches (a break's start counts for that break, so 300 kg is the +300 rate);
 * - a higher break is used instead when charging its starting weight is cheaper (95 kg at the +100 rate), as airlines do;
 * - below the lowest break the lowest break's rate applies, flagged for checking; above the last break's end there is no rate (spot);
 * - the minimum replaces the amount when it is higher.
 * Returns the one line to charge, or null.
 */
export function pickBreak(group, metric) {
  const rows = group.map((l) => ({ l, from: num(l.qty_from) ?? 0, to: num(l.qty_to) })).sort((a, b) => a.from - b.from);
  const cap = rows.some((r) => r.to === null) ? Infinity : Math.max(...rows.map((r) => r.to));
  if (metric > cap) return null;
  const reached = rows.filter((r) => r.from <= metric);
  const base = reached.length ? reached[reached.length - 1] : rows[0];
  let best = { r: base, qty: metric, cost: Number(base.l.rate) * metric };
  for (const r of rows) {
    if (r.from <= metric) continue;
    const cost = Number(r.l.rate) * r.from;
    if (cost < best.cost) best = { r, qty: r.from, cost };
  }
  const { l } = best.r;
  const line = { charge_code: l.charge_code, description: l.description || l.charge_code, basis: l.basis, rate: Number(l.rate), currency: l.currency, qty: null, confidence: 1 };
  const unit = l.basis === 'per_kg' ? 'kg' : 'cbm';
  if (best.qty !== metric) Object.assign(line, { qty: best.qty, description: `${line.description} (charged at the ${best.qty} ${unit} break: cheaper)` });
  else if (!reached.length) line.description = `${line.description} (below the lowest break of ${base.from} ${unit}: check with the agent)`;
  const min = Math.max(0, ...group.map((g) => num(g.min_amount) ?? 0));
  const floor = l.basis === 'per_wm' ? Math.max(best.qty, 1) : best.qty;
  if (min && Number(l.rate) * floor < min) Object.assign(line, { basis: 'per_shipment', rate: min, qty: null, description: `${l.description || l.charge_code} (minimum)` });
  return line;
}

/** Quote lines a card contributes to this RFQ (empty if it does not fit the cargo). */
export function cardLines(card, rfq) {
  const m = shipmentMetrics(rfq);
  const containers = Array.isArray(rfq.containers) ? rfq.containers : [];
  const out = [];
  const breaks = new Map();
  for (const l of card.lines || []) {
    let qty = null;
    if (l.equipment) {
      if (rfq.mode !== 'FCL') continue;
      const n = containers.filter((c) => c.type === l.equipment).reduce((s, c) => s + Number(c.qty || 0), 0);
      if (!n) continue;
      if (['per_container', 'per_20', 'per_40', 'per_trip'].includes(l.basis)) qty = n;
    }
    if (l.package_type) {
      // a charge for one package type applies only when the shipment is packed that way
      if (!rfq.package_type || String(rfq.package_type).toLowerCase() !== String(l.package_type).toLowerCase()) continue;
    }
    if (hasBreak(l)) {
      const key = [l.charge_code, l.basis, l.equipment || '', l.package_type || '', l.currency].join('|');
      if (!breaks.has(key)) { breaks.set(key, []); out.push({ breakKey: key }); } // keeps the sheet's order
      breaks.get(key).push(l);
      continue;
    }
    const metric = metricFor(l.basis, m);
    const line = { leg: card.leg, charge_code: l.charge_code, description: l.description || l.charge_code, basis: l.basis, rate: Number(l.rate), currency: l.currency, qty, confidence: 1 };
    if (l.min_amount && !isPct(l.basis)) {
      // apply minimum charge
      const q = qty ?? (MEASURED.includes(l.basis) ? Math.max(metric, l.basis === 'per_wm' ? 1 : 0) : 1);
      if (Number(l.rate) * q < Number(l.min_amount)) Object.assign(line, { basis: 'per_shipment', rate: Number(l.min_amount), qty: null, description: `${line.description} (minimum)` });
    }
    out.push(line);
  }
  return out.flatMap((x) => {
    if (!x.breakKey) return [x];
    const group = breaks.get(x.breakKey);
    const picked = pickBreak(group, metricFor(group[0].basis, m));
    return picked ? [{ leg: card.leg, ...picked }] : [];
  });
}

/**
 * Best matching card per vendor and leg.
 * Returns [{ vendorId (null = own), legs: { [leg]: { card, lines, total } } }]
 */
export function priceFromCards(rfq, cards, fx, onDate = new Date()) {
  const byVendor = new Map();
  for (const card of cards) {
    if (!cardMatches(card, rfq, onDate)) continue;
    const lines = cardLines(card, rfq);
    if (!lines.length) continue;
    let total;
    try {
      total = quoteTotals({ lines }, rfq, fx).total;
    } catch {
      continue;
    }
    const key = card.vendor_id || 0;
    if (!byVendor.has(key)) byVendor.set(key, { vendorId: card.vendor_id || null, legs: {} });
    const v = byVendor.get(key);
    const cur = v.legs[card.leg];
    if (!cur || total < cur.total) v.legs[card.leg] = { card, lines, total };
  }
  // an Incoterm-tied origin card ("Exworks Hong Kong" = pickup + export customs + origin handling in one price)
  // covers the RFQ's other origin legs: they get an "included" line instead of a second charge
  for (const v of byVendor.values()) {
    const pkg = ORIGIN_LEGS.map((l) => v.legs[l]).find((x) => x && cardIncoterms(x.card.incoterm).length);
    if (!pkg) continue;
    for (const leg of ORIGIN_LEGS) {
      if (leg === pkg.card.leg || !(rfq.legs || []).includes(leg)) continue;
      v.legs[leg] = { card: pkg.card, total: 0, lines: [{ leg, charge_code: 'OTHER', description: `Included in ${pkg.card.name} (${legName(pkg.card.leg)})`, basis: 'per_shipment', rate: 0, currency: pkg.lines[0]?.currency || 'INR', qty: null, confidence: 1 }] };
    }
  }
  return [...byVendor.values()];
}
