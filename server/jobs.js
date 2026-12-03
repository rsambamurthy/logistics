// Background work as pg-boss jobs (Integrata server kit): each schedule fires once across all running instances and
// a run never overlaps the previous one, so Quayly can run on several replicas without sending anything twice.
import { dropOldIdempotencyKeys } from './services/apiAccess.js';
import { createJobs } from '@integrata/server-kit';
import { logger } from './lib/log.js';
import { pollAll } from './services/mail.js';
import { autoRemind } from './services/rfq.js';
import { forEachTenant } from './services/tenants.js';
import { quoteHousekeeping } from './services/customerQuote.js';
import { lifecycleSweep } from './services/lifecycle.js';
import { trackingSweep } from './services/tracking.js';
import { delaySweep } from './services/delay.js';
import { deliverOnce, sweepLinkDeliveries } from './services/linkOut.js';

export const jobs = createJobs({ databaseUrl: process.env.DATABASE_URL, enabled: process.env.JOBS_ENABLED !== 'false', logger });

// Every tenant, inside its own context; one tenant failing doesn't stop the others (forEachTenant logs it).
jobs.defineJob('mail.poll', () => forEachTenant(() => pollAll()), { policy: 'singleton', retryLimit: 0, expireInSeconds: 600 });
jobs.defineJob('quotes.housekeeping', () => forEachTenant(async () => { await autoRemind(); await quoteHousekeeping(); }), { policy: 'singleton', retryLimit: 1 });
jobs.defineJob('tracking.sweep', () => forEachTenant(() => trackingSweep()), { policy: 'singleton', retryLimit: 1, expireInSeconds: 900 });
jobs.defineJob('delay.sweep', () => forEachTenant(() => delaySweep()), { policy: 'singleton', retryLimit: 1 });
// Events back to a buyer's VendorGate: each delivery once, failures retried on the API kit's schedule.
jobs.defineJob('link.deliver', ({ id }) => deliverOnce(id), { retryLimit: 0, expireInSeconds: 120 });
jobs.defineJob('links.sweep', () => sweepLinkDeliveries(), { policy: 'singleton', retryLimit: 0, expireInSeconds: 50 });
jobs.defineJob('lifecycle.sweep', async () => { const n = await lifecycleSweep(); if (n) logger.info(`lifecycle emails sent: ${n}`); await dropOldIdempotencyKeys(); }, { policy: 'singleton', retryLimit: 1 });

/** Mailboxes every MAIL_POLL_SECONDS (whole minutes, at least one), the rest as before: 15 / 30 / 60 minutes. */
export function schedules() {
  const mins = Math.max(1, Math.round(Number(process.env.MAIL_POLL_SECONDS || 60) / 60));
  return [
    { name: 'mail.poll', cron: mins === 1 ? '* * * * *' : `*/${mins} * * * *` },
    { name: 'quotes.housekeeping', cron: '*/15 * * * *' },
    { name: 'tracking.sweep', cron: '*/30 * * * *' },
    { name: 'delay.sweep', cron: '7 * * * *' },
    { name: 'lifecycle.sweep', cron: '13 * * * *' },
    { name: 'links.sweep', cron: '* * * * *' },
  ];
}

export const startJobs = () => jobs.start(schedules());
