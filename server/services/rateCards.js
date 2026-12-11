// Rate cards: stored buy rates (own or a vendor's) that can price an RFQ without emailing anyone.
import { writeWorkbook } from '@integrata/server-kit';
import { sheetRows, normaliseRows, toDate, num } from '../lib/sheets.js';
import { q, one, tx } from '../db.js';
import { priceFromCards, legPlaces } from '../engines/ratecards.js';
import { LEG_CODES, BASIS_CODES, CHARGE_CODES, normaliseCharge, normaliseBasis, legName, MODES, normalisePackage, PACKAGE_TYPES, CARGO_TYPES, normaliseCargoType, cardIncoterms, INCOTERMS } from '../engines/charges.js';
import { getFx, getSetting } from './settings.js';
import { saveQuote } from './replies.js';
import { systemInvite, ownParty } from './rfq.js';

const CARD_FIELDS = ['name', 'vendor_id', 'leg', 'mode', 'origin', 'destination', 'carrier', 'routing', 'cargo_type', 'incoterm', 'valid_from', 'valid_to', 'transit_days', 'free_days', 'notes', 'active', 'source', 'source_quote_id'];
const blank = (v) => (v === '' || v === undefined ? null : v);

export async function listCards({ leg, vendor, status, source } = {}) {
  const where = [];
  const vals = [];
  if (leg) { vals.push(leg); where.push(`c.leg=$${vals.length}`); }
  if (vendor === 'own') where.push('c.vendor_id IS NULL');
  else if (vendor) { vals.push(Number(vendor)); where.push(`c.vendor_id=$${vals.length}`); }
  if (status === 'active') where.push('c.active AND (c.valid_to IS NULL OR c.valid_to >= current_date)');
  if (status === 'expiring') where.push("c.active AND c.valid_to BETWEEN current_date AND current_date + 7");
  if (status === 'expired') where.push('c.valid_to < current_date');
  if (source) { vals.push(source); where.push(`c.source=$${vals.length}`); }
  return q(
    `SELECT c.*, a.company AS vendor_name, (SELECT count(*)::int FROM rate_card_lines l WHERE l.rate_card_id=c.id) AS line_count
     FROM rate_cards c LEFT JOIN agents a ON a.id=c.vendor_id ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
     ORDER BY c.leg, c.origin NULLS FIRST, c.destination NULLS FIRST, c.name`,
    vals
  );
}

export async function getCard(id) {
  const card = await one('SELECT c.*, a.company AS vendor_name FROM rate_cards c LEFT JOIN agents a ON a.id=c.vendor_id WHERE c.id=$1', [id]);
  if (card) card.lines = await q('SELECT * FROM rate_card_lines WHERE rate_card_id=$1 ORDER BY sort, id', [id]);
  return card;
}

function validate(card) {
  if (!card.name) throw Object.assign(new Error('Rate card name is required'), { status: 400 });
  if (!LEG_CODES.includes(card.leg)) throw Object.assign(new Error(`Invalid leg "${card.leg}"`), { status: 400 });
  for (const l of card.lines || []) {
    if (!BASIS_CODES.includes(l.basis)) throw Object.assign(new Error(`Invalid basis "${l.basis}"`), { status: 400 });
    if (l.rate === '' || l.rate === null || Number.isNaN(Number(l.rate))) throw Object.assign(new Error('Every line needs a rate'), { status: 400 });
  }
}

/** Create or update a card and replace its lines. */
export async function saveCard(data, t) {
  validate(data);
  const run = async (db) => {
    const vals = CARD_FIELDS.map((f) => (f === 'active' ? data.active !== false : f === 'source' ? data.source || 'manual' : f === 'cargo_type' ? normaliseCargoType(data.cargo_type) : f === 'incoterm' ? cardIncoterms(data.incoterm).filter((t) => INCOTERMS.includes(t)).join(', ') || null : blank(data[f])));
    let card;
    if (data.id) {
      card = await db.one(`UPDATE rate_cards SET ${CARD_FIELDS.map((f, i) => `${f}=$${i + 1}`).join(',')}, updated_at=now() WHERE id=$${CARD_FIELDS.length + 1} RETURNING *`, [...vals, data.id]);
      await db.q('DELETE FROM rate_card_lines WHERE rate_card_id=$1', [data.id]);
    } else {
      card = await db.one(`INSERT INTO rate_cards(${CARD_FIELDS.join(',')}) VALUES(${CARD_FIELDS.map((_, i) => `$${i + 1}`).join(',')}) RETURNING *`, vals);
    }
    let i = 0;
    for (const l of data.lines || []) {
      await db.q(
        'INSERT INTO rate_card_lines(rate_card_id,charge_code,description,basis,rate,currency,equipment,qty_from,qty_to,min_amount,sort,package_type) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
        [card.id, l.charge_code || 'OTHER', blank(l.description), l.basis, Number(l.rate), String(l.currency || 'USD').toUpperCase(), blank(l.equipment), blank(l.qty_from), blank(l.qty_to), blank(l.min_amount), i++, normalisePackage(l.package_type)]
      );
    }
    return card;
  };
  return t ? run(t) : tx(run);
}

export async function copyCard(id) {
  const c = await getCard(id);
  const { id: _id, created_at, updated_at, vendor_name, ...rest } = c;
  return saveCard({ ...rest, name: `${c.name} (copy)`, lines: c.lines.map(({ id: _l, rate_card_id, ...l }) => l) });
}

export async function deleteCard(id) {
  await q('DELETE FROM rate_cards WHERE id=$1', [id]);
}

export async function expiringCount() {
  const r = await one("SELECT count(*) FILTER (WHERE active AND valid_to BETWEEN current_date AND current_date + 7)::int AS expiring, count(*) FILTER (WHERE active AND valid_to < current_date)::int AS expired FROM rate_cards");
  return r;
}

export async function loadActiveCards() {
  const cards = await q('SELECT * FROM rate_cards WHERE active');
  if (!cards.length) return [];
  const lines = await q('SELECT * FROM rate_card_lines WHERE rate_card_id = ANY($1) ORDER BY sort, id', [cards.map((c) => c.id)]);
  for (const c of cards) c.lines = lines.filter((l) => l.rate_card_id === c.id);
  return cards;
}

/**
 * Price an RFQ from rate cards. Each vendor's best card per leg becomes a quote in the comparison
 * (own cards go under "Our own rates"). Quotes received by email are never overwritten.
 */
export async function applyRateCards(rfqId) {
  const rfq = await one('SELECT * FROM rfqs WHERE id=$1', [rfqId]);
  const fx = await getFx();
  const cards = await loadActiveCards();
  const onDate = rfq.ready_date && new Date(rfq.ready_date) > new Date() ? new Date(rfq.ready_date) : new Date();
  const groups = priceFromCards(rfq, cards, fx, onDate).filter((g) => !g.vendorId || g.vendorId !== rfq.requester_id);
  const own = await ownParty();
  const results = [];
  const covered = new Set();
  for (const g of groups) {
    const partyId = g.vendorId || own.id;
    const invite = await systemInvite(rfq.id, partyId, g.vendorId ? 'ratecard' : 'own');
    const current = await one('SELECT source FROM agent_quotes WHERE invite_id=$1 AND NOT superseded ORDER BY id DESC LIMIT 1', [invite.id]);
    const party = await one('SELECT company FROM agents WHERE id=$1', [partyId]);
    if (current && current.source !== 'ratecard') {
      results.push({ party: party.company, skipped: true, reason: current.source === 'ai' ? 'has an emailed quote' : 'has a manually entered quote' });
      continue;
    }
    const legs = Object.values(g.legs);
    const lines = legs.flatMap((x) => x.lines);
    const freight = g.legs.freight?.card;
    const validTo = legs.map((x) => x.card.valid_to).filter(Boolean).sort()[0] || null;
    const qrow = await saveQuote({
      rfq_id: rfq.id,
      invite_id: invite.id,
      lines,
      valid_until: validTo,
      transit_days: freight?.transit_days ?? null,
      free_days: freight?.free_days ?? null,
      carrier: [freight?.carrier, freight?.routing].filter(Boolean).join(' · ') || null,
      remarks: `From rate cards: ${[...new Set(legs.map((x) => x.card.name))].join(', ')}`,
      verified: true,
      confidence: 1,
      source: 'ratecard',
    });
    await q('UPDATE agent_quotes SET rate_card_ids=$1 WHERE id=$2', [[...new Set(legs.map((x) => x.card.id))], qrow.id]);
    Object.keys(g.legs).forEach((l) => covered.add(l));
    results.push({ party: party.company, legs: Object.keys(g.legs), quote_id: qrow.id });
  }
  const missing = (rfq.legs || []).filter((l) => !covered.has(l));
  // a city-only enquiry: say which of the other suggested ports / airports the rate cards do cover
  const alternatives = [];
  for (const side of ['pol', 'pod']) {
    for (const place of rfq.port_options?.[side] || []) {
      const legs = new Set(priceFromCards({ ...rfq, [side]: place }, cards, fx, onDate).flatMap((g) => Object.keys(g.legs)));
      const gains = missing.filter((l) => legs.has(l));
      if (gains.length) alternatives.push({ side, place, legs: gains, names: gains.map(legName) });
    }
  }
  return { results, missing_legs: missing, missing_names: missing.map(legName), alternatives };
}

// ---------------- Excel / CSV import ----------------
export const TEMPLATE_COLUMNS = ['card_name', 'vendor_email', 'leg', 'mode', 'origin', 'destination', 'carrier', 'routing', 'cargo_type', 'incoterm', 'valid_from', 'valid_to', 'transit_days', 'free_days', 'charge_code', 'description', 'basis', 'equipment', 'package_type', 'rate', 'currency', 'qty_from', 'qty_to', 'min_amount'];

export async function templateWorkbook() {
  const rows = [
    TEMPLATE_COLUMNS,
    ['ONE MAA-HKG Dec', '', 'freight', 'FCL', 'Chennai, INMAA', 'Hong Kong, HKHKG', 'ONE', '', '', '', '2026-12-01', '2026-12-31', 9, 14, 'OFR', 'Ocean freight', 'per_container', '20GP', '', 450, 'USD', '', '', ''],
    ['ONE MAA-HKG Dec', '', 'freight', 'FCL', 'Chennai, INMAA', 'Hong Kong, HKHKG', 'ONE', '', '', '', '2026-12-01', '2026-12-31', 9, 14, 'OFR', 'Ocean freight', 'per_container', '40HC', '', 610, 'USD', '', '', ''],
    ['ONE MAA-HKG Dec', '', 'freight', 'FCL', 'Chennai, INMAA', 'Hong Kong, HKHKG', 'ONE', '', '', '', '2026-12-01', '2026-12-31', 9, 14, 'BAF', 'Bunker surcharge', 'per_container', '', '', 60, 'USD', '', '', ''],
    ['Chennai CHA', '', 'export_customs', 'ANY', 'Chennai, INMAA', '', '', '', '', '', '2026-11-01', '2027-03-31', '', '', 'CHA', 'Customs clearance', 'per_declaration', '', '', 3500, 'INR', '', '', ''],
    ['Sriperumbudur trucking', 'transport@example.com', 'pickup', 'FCL', 'Sriperumbudur, Oragadam', 'Chennai, INMAA', '', '', '', '', '2026-11-01', '2027-03-31', '', '', 'TRUCK', '40ft trailer', 'per_trip', '40HC', '', 16000, 'INR', '', '', ''],
    ['MAA-HKG air', '', 'freight', 'AIR', 'Chennai, MAA', 'Hong Kong, HKG', 'CX', 'Direct', 'GEN', '', '2026-11-01', '2026-12-31', 1, '', 'AFR', 'Air freight 100-500kg', 'per_kg', '', '', 2.1, 'USD', 100, 500, 150],
    ['LCL handling MAA', '', 'origin_charges', 'LCL', 'Chennai, INMAA', '', '', '', '', '', '2026-11-01', '2027-03-31', '', '', 'CFS', 'CFS handling per pallet', 'per_package', '', 'Pallet', 350, 'INR', '', '', ''],
  ];
  const help = [
    ['How to fill this sheet'],
    ['One row per charge. Rows with the same card_name (and vendor_email) form one rate card. Importing a card with an existing name replaces it.'],
    ['vendor_email: leave blank for your own rates, or the email of the transporter / line / agent whose rates these are.'],
    ['origin / destination: comma-separated names or codes that should match the RFQ (e.g. "Chennai, INMAA"). Blank = any. For customs and port charges only origin is used (the port).'],
    ['equipment: container type for FCL lines (20GP, 40GP, 40HC...). Blank = applies to every container.'],
    ['package_type: for charges per package (basis per_package) or for one way of packing: ' + PACKAGE_TYPES.join(', ') + '. Blank = any packing.'],
    ['qty_from / qty_to: weight or volume break (kg for per_kg, cbm for per_cbm), one row per break, e.g. 45-100, 100-300, 300-500. The highest break the shipment reaches is used, or a higher one when that is cheaper. min_amount: minimum charge.'],
    ['incoterm: for an agent\'s origin charges that depend on the terms, e.g. EXW (pickup + export + handling in one rate) or FCA; blank = any. A card with an Incoterm covers all origin legs of the RFQ.'],
    ['basis pct_freight / pct_origin_freight / pct_total / pct_value: rate is a percentage, e.g. 2 for a 2% CC fee on origin + freight.'],
    ['routing: e.g. Direct, Via SIN (shown with the quote). cargo_type: blank = any cargo, or ' + CARGO_TYPES.map((c) => `${c.code} (${c.name})`).join(', ') + '.'],
    [],
    ['leg codes', LEG_CODES.join(', ')],
    ['mode', [...MODES.map((m) => m.code), 'ANY'].join(', ')],
    ['basis codes', BASIS_CODES.join(', ')],
    ['charge codes', CHARGE_CODES.map((c) => `${c.code} (${c.name})`).join(', ')],
  ];
  return writeWorkbook([{ name: 'Rates', rows }, { name: 'Help', rows: help }]);
}

export async function importRateCards(buffer) {
  const rows = normaliseRows(await sheetRows(buffer, 'Rates'));
  const errors = [];
  const groups = new Map();
  rows.forEach((r, i) => {
    const rowNo = i + 2;
    if (!r.card_name && !r.rate) return;
    if (!r.card_name) return errors.push(`Row ${rowNo}: card_name is missing`);
    const leg = String(r.leg || '').toLowerCase();
    if (!LEG_CODES.includes(leg)) return errors.push(`Row ${rowNo}: unknown leg "${r.leg}"`);
    if (num(r.rate) === null) return errors.push(`Row ${rowNo}: rate is missing or not a number`);
    const key = `${r.card_name}||${String(r.vendor_email || '').toLowerCase()}`;
    if (!groups.has(key)) {
      groups.set(key, {
        name: r.card_name,
        vendor_email: String(r.vendor_email || '').toLowerCase(),
        leg,
        mode: r.mode ? String(r.mode).toUpperCase() : null,
        origin: r.origin || null,
        destination: r.destination || null,
        carrier: r.carrier || null,
        routing: r.routing || null,
        cargo_type: normaliseCargoType(r.cargo_type),
        incoterm: cardIncoterms(r.incoterm).filter((t) => INCOTERMS.includes(t)).join(', ') || null,
        valid_from: toDate(r.valid_from),
        valid_to: toDate(r.valid_to),
        transit_days: num(r.transit_days),
        free_days: num(r.free_days),
        active: true,
        lines: [],
      });
    }
    const code = CHARGE_CODES.some((c) => c.code === String(r.charge_code).toUpperCase()) ? String(r.charge_code).toUpperCase() : normaliseCharge(r.charge_code || r.description, leg);
    groups.get(key).lines.push({
      charge_code: code,
      description: r.description || null,
      basis: BASIS_CODES.includes(String(r.basis).toLowerCase()) ? String(r.basis).toLowerCase() : normaliseBasis(r.basis),
      equipment: r.equipment ? String(r.equipment).toUpperCase().replace(/\s|'/g, '') : null,
      package_type: normalisePackage(r.package_type),
      rate: num(r.rate),
      currency: String(r.currency || 'USD').toUpperCase(),
      qty_from: num(r.qty_from),
      qty_to: num(r.qty_to),
      min_amount: num(r.min_amount),
    });
  });
  let created = 0;
  let replaced = 0;
  await tx(async (t) => {
    for (const g of groups.values()) {
      let vendorId = null;
      if (g.vendor_email) {
        let v = await t.one('SELECT id FROM agents WHERE lower(email)=$1', [g.vendor_email]);
        if (!v) v = await t.one("INSERT INTO agents(company,email,is_agent,is_customer,source,services) VALUES($1,$2,true,false,'ratecard',$3) RETURNING id", [g.vendor_email.split('@')[1] || g.vendor_email, g.vendor_email, [g.leg]]);
        vendorId = v.id;
      }
      const ex = await t.one('SELECT id FROM rate_cards WHERE name=$1 AND vendor_id IS NOT DISTINCT FROM $2', [g.name, vendorId]);
      await saveCard({ ...g, id: ex?.id, vendor_id: vendorId }, t);
      if (ex) replaced++;
      else created++;
    }
  });
  return { created, replaced, lines: [...groups.values()].reduce((s, g) => s + g.lines.length, 0), errors };
}

// ---------------- rate memory ----------------
/**
 * Remember a checked agent quote as rate cards (one per leg), so the next similar RFQ is priced instantly.
 * A newer quote from the same agent for the same leg, lane and mode replaces the older memory card.
 */
export async function rememberQuote(agentQuoteId) {
  const pricing = await getSetting('pricing');
  if (pricing.rate_memory === false) return [];
  const aq = await one('SELECT * FROM agent_quotes WHERE id=$1', [agentQuoteId]);
  if (!aq || aq.declined || !aq.verified) return [];
  const inv = await one("SELECT i.*, a.company FROM rfq_invites i JOIN agents a ON a.id=i.agent_id WHERE i.id=$1 AND i.source='email'", [aq.invite_id]);
  if (!inv) return []; // only quotes that came from agents (not our own or rate-card prices)
  const rfq = await one('SELECT * FROM rfqs WHERE id=$1', [aq.rfq_id]);
  const lines = await q('SELECT * FROM quote_lines WHERE agent_quote_id=$1 ORDER BY sort, id', [aq.id]);
  const types = [...new Set((rfq.containers || []).map((c) => c.type))];
  const singleType = rfq.mode === 'FCL' && types.length === 1 ? types[0] : null;
  const days = Number(pricing.rate_memory_days || 14);
  const validTo = aq.valid_until || new Date(Date.now() + days * 864e5).toISOString().slice(0, 10);
  const saved = [];
  for (const leg of [...new Set(lines.map((l) => l.leg))]) {
    const [from, to] = legPlaces(leg, rfq);
    if (!from) continue;
    const name = `${inv.company} · ${leg} · ${[from, to].filter(Boolean).join(' → ')} (${rfq.mode})`;
    const ex = await one("SELECT id FROM rate_cards WHERE name=$1 AND vendor_id=$2 AND source='memory'", [name, inv.agent_id]);
    const card = await saveCard({
      id: ex?.id,
      name,
      vendor_id: inv.agent_id,
      leg,
      mode: rfq.mode,
      origin: from,
      destination: to,
      carrier: aq.carrier,
      valid_from: new Date().toISOString().slice(0, 10),
      valid_to: validTo,
      transit_days: leg === 'freight' ? aq.transit_days : null,
      free_days: leg === 'freight' ? aq.free_days : null,
      notes: `Remembered from ${rfq.ref}${aq.exclusions ? `. Excludes: ${aq.exclusions}` : ''}`,
      active: true,
      source: 'memory',
      source_quote_id: aq.id,
      lines: lines.filter((l) => l.leg === leg && !(l.qty !== null && l.qty !== undefined)).map((l) => ({
        charge_code: l.charge_code,
        description: l.description,
        basis: l.basis,
        rate: l.rate,
        currency: l.currency,
        // per-container FCL rates from a single-type shipment are kept for that container type only
        equipment: singleType && ['per_container', 'per_trip'].includes(l.basis) ? singleType : null,
      })),
    });
    saved.push(card.id);
  }
  return saved;
}

/** Save several cards at once (e.g. after AI read a rate sheet). */
export async function saveCards(cards, vendorId) {
  let n = 0;
  await tx(async (t) => {
    for (const c of cards) {
      await saveCard({ ...c, id: undefined, vendor_id: vendorId || null, source: c.source || 'ai_import' }, t);
      n++;
    }
  });
  return { saved: n };
}
