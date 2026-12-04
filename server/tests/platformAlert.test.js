import test from 'node:test';
import assert from 'node:assert/strict';
import { log } from '../lib/log.js';
import { alertPlatformOwner } from '../services/tenants.js';

test('a new workspace emails PLATFORM_ALERT_EMAILS with the kit\'s sign-up alert (logged while Resend is off)', async () => {
  const seen = [];
  const info = log.info;
  log.info = (...a) => { seen.push(a.join(' ')); };
  process.env.PLATFORM_ALERT_EMAILS = 'owner@integratatech.test';
  try {
    await alertPlatformOwner(
      { name: 'Harbour Freight', slug: 'harbour_freight', plan_code: 'growth', trial_ends_at: '2026-12-17T00:00:00Z', country: 'IN' },
      { name: 'Anita', email: 'anita@harbour.test' },
    );
    const line = seen.find((l) => l.includes('to=owner@integratatech.test'));
    assert.ok(line, 'alert sent');
    assert.match(line, /subject="New Quayly sign-up: Harbour Freight"/);
    assert.match(line, /Anita \(anita@harbour\.test\) signed up Harbour Freight on Quayly\./);
    assert.match(line, /Workspace ID: harbour_freight/);
    seen.length = 0;
    delete process.env.PLATFORM_ALERT_EMAILS;
    await alertPlatformOwner({ name: 'X', slug: 'x' }, { name: 'Y', email: 'y@x.test' });
    assert.equal(seen.length, 0, 'nobody to tell');
  } finally {
    log.info = info;
    delete process.env.PLATFORM_ALERT_EMAILS;
  }
});
