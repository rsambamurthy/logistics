import test from 'node:test';
import assert from 'node:assert/strict';
import { compare, buildCustomerQuote, qtyFor, convert } from '../engines/costing.js';
import { normaliseCharge, normaliseBasis } from '../engines/charges.js';

const fx = { base: 'INR', rates: { USD: 84, HKD: 10.8 } };
const rfq = { mode: 'FCL', legs: ['pickup', 'export_customs', 'freight'], containers: [{ type: '40HC', qty: 2 }] };
const invites = [{ id: 1, legs: rfq.legs, status: 'replied' }, { id: 2, legs: rfq.legs, status: 'replied' }, { id: 3, legs: rfq.legs, status: 'sent' }];
const quotes = [
  { id: 10, invite_id: 1, agent: { company: 'A' }, verified: true, lines: [
    { leg: 'pickup', charge_code: 'TRUCK', basis: 'per_trip', rate: 18000, currency: 'INR' },
    { leg: 'export_customs', charge_code: 'CHA', basis: 'per_declaration', rate: 6500, currency: 'INR' },
    { leg: 'freight', charge_code: 'OFR', basis: 'per_40', rate: 610, currency: 'USD' } ] },
  { id: 11, invite_id: 2, agent: { company: 'B' }, verified: true, lines: [
    { leg: 'pickup', charge_code: 'TRUCK', basis: 'per_trip', rate: 16500, currency: 'INR' },
    { leg: 'freight', charge_code: 'OFR', basis: 'per_container', rate: 585, currency: 'USD' } ] },
];

test('qty and fx', () => {
  assert.equal(qtyFor('per_40', rfq), 2);
  assert.equal(qtyFor('per_trip', rfq), 2);
  assert.equal(convert(100, 'USD', 'HKD', fx), 100 * 84 / 10.8);
});

test('compare picks best per leg and flags missing', () => {
  const c = compare(rfq, invites, quotes, fx);
  assert.equal(c.bestPerLeg.pickup.quoteId, 11);
  assert.equal(c.bestPerLeg.export_customs.quoteId, 10);
  assert.equal(c.bestPerLeg.freight.quoteId, 11);
  assert.equal(c.bestSingle.quoteId, 10);
  assert.ok(c.columns[1].flags.some((f) => f.type === 'missing_leg'));
  assert.equal(c.columns[2].status, 'sent');
});

test('customer quote applies margin and tax', () => {
  const byId = { 10: quotes[0], 11: quotes[1] };
  const cq = buildCustomerQuote(rfq, { pickup: 11, export_customs: 10, freight: 11 }, byId, { currency: 'INR', marginPct: 10, taxPct: 18 }, fx);
  const buy = 16500 * 2 + 6500 + 585 * 84 * 2;
  assert.equal(cq.totals.buy, buy);
  assert.equal(cq.totals.sell, Math.round(buy * 1.1 * 100) / 100);
  assert.equal(cq.totals.tax, Math.round(cq.totals.sell * 0.18 * 100) / 100);
});

test('normalisers', () => {
  assert.equal(normaliseCharge('Ocean Freight'), 'OFR');
  assert.equal(normaliseCharge('B/L fee'), 'DOC');
  assert.equal(normaliseCharge('THC', 'destination_charges'), 'DTHC');
  assert.equal(normaliseBasis("per 40'HC"), 'per_40');
  assert.equal(normaliseBasis('per BL'), 'per_bl');
});

import { cardMatches, cardLines, priceFromCards, placeMatches } from '../engines/ratecards.js';

test('rate card matching and lines', () => {
  const r = { mode: 'FCL', legs: ['pickup', 'freight'], pol: 'Chennai (INMAA)', pod: 'Hong Kong (HKHKG)', pickup_place: 'Sriperumbudur', containers: [{ type: '40HC', qty: 2 }, { type: '20GP', qty: 1 }] };
  const card = { id: 1, active: true, leg: 'freight', mode: 'FCL', origin: 'Chennai, INMAA', destination: 'Hong Kong', valid_from: '2026-01-01', valid_to: '2099-01-01',
    lines: [ { charge_code: 'OFR', basis: 'per_container', rate: 600, currency: 'USD', equipment: '40HC' }, { charge_code: 'OFR', basis: 'per_container', rate: 400, currency: 'USD', equipment: '20GP' }, { charge_code: 'BAF', basis: 'per_container', rate: 50, currency: 'USD' } ] };
  assert.ok(placeMatches('Chennai, INMAA', 'Chennai (INMAA)'));
  assert.ok(!placeMatches('Mumbai, INNSA', 'Chennai (INMAA)'));
  assert.ok(cardMatches(card, r));
  assert.ok(!cardMatches({ ...card, valid_to: '2020-01-01' }, r));
  assert.ok(!cardMatches({ ...card, destination: 'Singapore' }, r));
  const lines = cardLines(card, r);
  assert.equal(lines.length, 3);
  assert.equal(lines[0].qty, 2);
  assert.equal(lines[1].qty, 1);
  const own2 = { ...card, id: 2, lines: [{ charge_code: 'OFR', basis: 'per_container', rate: 500, currency: 'USD' }] };
  const res = priceFromCards(r, [card, own2], fx);
  assert.equal(res.length, 1);
  assert.equal(res[0].legs.freight.card.id, 2); // 1750 USD vs 3 x 500 = 1500 USD -> card 2 is cheaper
});

test('air weight breaks and minimum', () => {
  const r = { mode: 'AIR', legs: ['freight'], pol: 'Chennai MAA', pod: 'HKG Hong Kong', gross_weight_kg: 50, volume_cbm: 0.1 };
  const card = { active: true, leg: 'freight', mode: 'AIR', origin: 'MAA', destination: 'HKG', lines: [
    { charge_code: 'AFR', basis: 'per_kg', rate: 2.5, currency: 'USD', qty_from: 0, qty_to: 99.99, min_amount: 150 },
    { charge_code: 'AFR', basis: 'per_kg', rate: 2.1, currency: 'USD', qty_from: 100, qty_to: 500 } ] };
  const lines = cardLines(card, r);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].basis, 'per_shipment');
  assert.equal(lines[0].rate, 150);
});

import { buildQuoteOptions, diffSnapshots } from '../engines/costing.js';

test('multi-option quote and revision diff', () => {
  const byId = { 10: quotes[0], 11: quotes[1] };
  const r = { ...rfq, id: 1 };
  const a = buildQuoteOptions([{ label: 'Alpha', rfq: r, selection: { pickup: 10, freight: 10 } }, { label: 'Bravo', rfq: r, selection: { pickup: 11, freight: 11 } }], byId, { currency: 'INR', marginPct: 10 }, fx);
  assert.equal(a.options.length, 2);
  assert.equal(a.totals.grand_total, a.options[0].totals.grand_total);
  assert.ok(a.options[1].totals.sell < a.options[0].totals.sell);
  const b = buildQuoteOptions([{ label: 'Alpha', rfq: r, selection: { pickup: 11, freight: 10 } }], byId, { currency: 'INR', marginPct: 10 }, fx);
  const d = diffSnapshots(a, b);
  assert.ok(d.some((x) => x.includes('reduced')));
  assert.ok(d.some((x) => x.includes('Origin trucking')));
  assert.ok(d.some((x) => x.includes('option(s) removed')));
});

test('per-package charges follow the shipment package type', async () => {
  const { cardLines } = await import('../engines/ratecards.js');
  const card = { leg: 'origin_charges', lines: [
    { charge_code: 'CFS', basis: 'per_package', package_type: 'Pallet', rate: 350, currency: 'INR' },
    { charge_code: 'CFS', basis: 'per_package', package_type: 'Carton', rate: 40, currency: 'INR' },
    { charge_code: 'DOC', basis: 'per_bl', rate: 1500, currency: 'INR' },
  ] };
  const pallets = cardLines(card, { mode: 'LCL', packages: 6, package_type: 'Pallet' });
  assert.deepEqual(pallets.map((l) => [l.charge_code, l.rate]), [['CFS', 350], ['DOC', 1500]]);
  assert.equal(qtyFor('per_package', { packages: 6 }), 6);
  assert.deepEqual(cardLines(card, { mode: 'LCL', packages: 6 }).map((l) => l.charge_code), ['DOC']);
});

test('air weight breaks: the break reached, a cheaper higher break, minimum, spot cap', async () => {
  const { cardLines, pickBreak } = await import('../engines/ratecards.js');
  // CCPL HKG-MAA, SQ via SIN (HKD): +45 NA, Min 190, spot above 2000 kg
  const card = { leg: 'freight', lines: [
    { charge_code: 'AFR', basis: 'per_kg', rate: 15.5, currency: 'HKD', qty_from: 100, qty_to: 300, min_amount: 190 },
    { charge_code: 'AFR', basis: 'per_kg', rate: 15.25, currency: 'HKD', qty_from: 300, qty_to: 500, min_amount: 190 },
    { charge_code: 'AFR', basis: 'per_kg', rate: 15, currency: 'HKD', qty_from: 500, qty_to: 1000, min_amount: 190 },
    { charge_code: 'AFR', basis: 'per_kg', rate: 14.9, currency: 'HKD', qty_from: 1000, qty_to: 2000, min_amount: 190 },
    { charge_code: 'SSC', basis: 'per_kg', rate: 0.8, currency: 'HKD', min_amount: 30 },
    { charge_code: 'OTHER', description: 'Pallet surcharge', basis: 'per_kg', rate: 2, currency: 'HKD', package_type: 'Pallet' },
  ] };
  const at = (kg, extra = {}) => cardLines(card, { mode: 'AIR', gross_weight_kg: kg, volume_cbm: 0.01, ...extra });
  const afr = (kg) => at(kg).filter((l) => l.charge_code === 'AFR');
  // exactly on a break: one line, that break's rate (was charged twice)
  assert.deepEqual(afr(300).map((l) => l.rate), [15.25]);
  assert.deepEqual(afr(1000).map((l) => l.rate), [14.9]);
  assert.deepEqual(afr(250).map((l) => l.rate), [15.5]);
  // 296 kg: 300 kg x 15.25 (4575) is cheaper than 296 x 15.5 (4588)
  const [l296] = afr(296);
  assert.equal(l296.rate, 15.25);
  assert.equal(l296.qty, 300);
  // 990 kg: 990 x 15 (14850) beats 1000 x 14.9 (14900)
  assert.deepEqual(afr(990).map((l) => [l.rate, l.qty]), [[15, null]]);
  // below the lowest break: lowest break's rate, flagged; tiny shipments pay the minimum
  const [l60] = afr(60);
  assert.equal(l60.rate, 15.5);
  assert.match(l60.description, /below the lowest break/);
  assert.deepEqual(afr(10).map((l) => [l.basis, l.rate]), [['per_shipment', 190]]);
  // above the last break: spot, no air freight line; surcharges still listed
  assert.deepEqual(at(2500).map((l) => l.charge_code), ['SSC']);
  // pallets add the pallet surcharge
  assert.ok(at(250, { package_type: 'Pallet' }).some((l) => l.description === 'Pallet surcharge'));
  assert.equal(pickBreak([{ charge_code: 'AFR', basis: 'per_kg', rate: 2, currency: 'USD', qty_from: 0, qty_to: 100 }], 150), null);
});

test('rate cards limited to a cargo type', async () => {
  const { cardMatches } = await import('../engines/ratecards.js');
  const { rfqCargoType, normaliseCargoType } = await import('../engines/charges.js');
  const rfq = { mode: 'AIR', legs: ['freight'], pol: 'HKG', pod: 'Chennai MAA' };
  const card = { active: true, leg: 'freight', mode: 'AIR', origin: 'HKG', destination: 'MAA, CCU/HYD/AMD', cargo_type: 'GEN' };
  assert.ok(cardMatches(card, rfq));
  assert.ok(!cardMatches(card, { ...rfq, dangerous_goods: true }));
  assert.ok(!cardMatches(card, { ...rfq, cargo_type: 'PER' }));
  assert.ok(cardMatches({ ...card, cargo_type: null }, { ...rfq, dangerous_goods: true }));
  assert.ok(cardMatches(card, { ...rfq, pod: 'Hyderabad HYD' }));
  assert.equal(rfqCargoType({ dangerous_goods: true, cargo_type: 'PER' }), 'DG');
  assert.equal(normaliseCargoType('Non-DG'), 'GEN');
  assert.equal(normaliseCargoType('perishable'), 'PER');
  assert.equal(normaliseCargoType('whatever'), null);
});

test('rate card template rows match the columns', async () => {
  const { TEMPLATE_COLUMNS } = await import('../services/rateCards.js');
  assert.ok(TEMPLATE_COLUMNS.includes('routing') && TEMPLATE_COLUMNS.includes('cargo_type'));
});

test('Incoterm-tied origin cards: EXW covers all origin legs, FCA is not added to an EXW RFQ', async () => {
  const { priceFromCards } = await import('../engines/ratecards.js');
  const rfq = { mode: 'AIR', pol: 'Hong Kong HKG', pod: 'Chennai MAA', pickup_place: 'Kwai Chung, N.T. Hong Kong', incoterm: 'EXW', gross_weight_kg: 298, volume_cbm: 0.39, legs: ['pickup', 'export_customs', 'origin_charges', 'freight'] };
  const base = { active: true, vendor_id: 7, mode: 'AIR', origin: 'Hong Kong' };
  const cards = [
    { ...base, id: 1, name: 'Exworks Hong Kong', leg: 'pickup', incoterm: 'EXW', lines: [{ charge_code: 'TRUCK', basis: 'per_kg', rate: 2.2, currency: 'HKD', min_amount: 550 }] },
    { ...base, id: 2, name: 'FCA Hong Kong', leg: 'origin_charges', incoterm: 'FCA', lines: [{ charge_code: 'OTHC', basis: 'per_kg', rate: 2.1, currency: 'HKD', min_amount: 450 }] },
  ];
  const fx = { base: 'INR', rates: { HKD: 12.85 } };
  const [v] = priceFromCards(rfq, cards, fx);
  assert.equal(v.legs.pickup.card.name, 'Exworks Hong Kong');
  assert.equal(v.legs.origin_charges.total, 0);
  assert.match(v.legs.origin_charges.lines[0].description, /Included in Exworks Hong Kong/);
  assert.match(v.legs.export_customs.lines[0].description, /Included in/);
  // FCA terms: only the FCA card (the RFQ has no pickup leg)
  const [f] = priceFromCards({ ...rfq, incoterm: 'FCA', legs: ['export_customs', 'origin_charges', 'freight'] }, cards, fx);
  assert.equal(f.legs.origin_charges.card.name, 'FCA Hong Kong');
  assert.ok(!f.legs.pickup);
  // no Incoterm on the RFQ: neither term-specific card is used
  assert.equal(priceFromCards({ ...rfq, incoterm: null }, cards, fx).length, 0);
});

test('percentage charges: CC fee on origin + freight, in quote totals and the customer quote', async () => {
  const { quoteTotals, buildCustomerQuote } = await import('../engines/costing.js');
  const rfq = { mode: 'AIR', gross_weight_kg: 298, volume_cbm: 0.39, legs: ['pickup', 'freight', 'destination_charges'] };
  const fx = { base: 'INR', rates: { HKD: 12.85 } };
  const agent = { id: 1, invite_id: 1, lines: [
    { leg: 'freight', charge_code: 'AFR', basis: 'per_kg', rate: 20.5, currency: 'HKD' },
    { leg: 'pickup', charge_code: 'TRUCK', basis: 'per_kg', rate: 2.2, currency: 'HKD' } ] };
  const own = { id: 2, invite_id: 2, lines: [
    { leg: 'destination_charges', charge_code: 'DO', basis: 'per_bl', rate: 3559, currency: 'INR' },
    { leg: 'destination_charges', charge_code: 'OTHER', description: 'CC fee', basis: 'pct_origin_freight', rate: 2, currency: 'INR' } ] };
  // within one quote, the CC fee sees only that quote's origin + freight (none here)
  assert.equal(quoteTotals(own, rfq, fx).total, 3559);
  const both = quoteTotals({ lines: [...agent.lines, ...own.lines] }, rfq, fx);
  assert.equal(both.total, Math.round((298 * 22.7 * 12.85 * 1.02 + 3559) * 100) / 100);
  // customer quote: 2% of the SELL origin + freight, no margin on the fee itself
  const cq = buildCustomerQuote(rfq, { pickup: 1, freight: 1, destination_charges: 2 }, { 1: agent, 2: own }, { currency: 'INR', marginPct: 10 }, fx);
  const fee = cq.sections.find((s) => s.leg === 'destination_charges').lines.find((l) => l.basis === 'pct_origin_freight');
  const sellOF = cq.sections.filter((s) => ['pickup', 'freight'].includes(s.leg)).reduce((t, s) => t + s.subtotal, 0);
  assert.ok(Math.abs(fee.sell_amount - sellOF * 0.02) < 0.02);
  assert.match(fee.description, /2% of INR/);
});
