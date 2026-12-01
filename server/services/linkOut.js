// Events from Quayly back to a buyer's VendorGate over the same link (Administration → Integrations → VendorGate):
// the buyer's inbound address and signing secret are kept on the link (sealed). Each event is one delivery row with the
// exact envelope sent; failures are retried on the API kit's schedule by the `links.sweep` job, then given up.
import { checkTarget, deliveryOutcome, envelope, postWebhook, RETRY_DELAYS, TARGET_MESSAGES, webhookHeaders } from '@integrata/api-kit';
import { currentTenant, pone, pq } from '../db.js';
import { decrypt, encrypt } from '../lib/crypto.js';
import { log } from '../lib/log.js';

const err = (message, status = 400) => Object.assign(new Error(message), { status });
const isProd = () => process.env.NODE_ENV === 'production';
const rules = () => ({ requireHttps: isProd(), allowPrivate: !isProd() || process.env.LINK_ALLOW_PRIVATE_HOSTS === 'true' });

/** Save (or clear, with an empty url) where replies go: VendorGate's inbound address and its secret. */
export async function setReplyTarget(tenantId, linkId, { url, secret }) {
  if (!url) {
    const l = await pone('UPDATE inbound_links SET reply_url=NULL, reply_secret_enc=NULL WHERE tenant_id=$1 AND id=$2 RETURNING id', [tenantId, linkId]);
    if (!l) throw err('Not found', 404);
    return { replyUrl: null };
  }
  const bad = await checkTarget(url, rules());
  if (bad) throw err(TARGET_MESSAGES[bad]);
  if (!/\/api\/v1\/inbound\/quayly\/[A-Za-z0-9_-]{16,}$/.test(new URL(url).pathname)) throw err('Paste the address VendorGate shows for this forwarder (it ends in /api/v1/inbound/quayly/…)');
  const keep = await pone('SELECT reply_secret_enc FROM inbound_links WHERE tenant_id=$1 AND id=$2', [tenantId, linkId]);
  if (!keep) throw err('Not found', 404);
  if (!secret && !keep.reply_secret_enc) throw err('Paste the signing secret VendorGate showed with the address');
  if (secret && !/^whsec_[A-Za-z0-9_-]{16,}$/.test(secret)) throw err('The signing secret starts with whsec_');
  await pq('UPDATE inbound_links SET reply_url=$3, reply_secret_enc=COALESCE($4, reply_secret_enc) WHERE tenant_id=$1 AND id=$2', [tenantId, linkId, url, secret ? encrypt(secret) : null]);
  return { replyUrl: url };
}

/**
 * Send `event` to the VendorGate behind `linkId`. Returns the delivery id, or null when the link has no reply address
 * (the event is then not sent; the caller shows why).
 */
export async function sendOverLink(linkId, event, data) {
  const t = currentTenant();
  const link = await pone('SELECT id, tenant_id, reply_url FROM inbound_links WHERE id=$1 AND tenant_id=$2 AND active', [linkId, t.id]);
  if (!link?.reply_url) return null;
  const env = envelope({ event, product: 'quayly', tenant: t.slug, data });
  const d = await pone('INSERT INTO link_deliveries(tenant_id, link_id, event_id, event, body) VALUES($1,$2,$3,$4,$5) RETURNING id', [t.id, link.id, env.id, event, JSON.stringify(env)]);
  const { jobs } = await import('../jobs.js');
  await jobs.enqueue('link.deliver', { id: String(d.id) });
  return String(d.id);
}

/** One attempt for one delivery (any workspace: deliveries are platform rows). */
export async function deliverOnce(id) {
  const d = await pone('SELECT * FROM link_deliveries WHERE id=$1', [id]);
  if (!d || d.status === 'SENT' || d.status === 'GAVE_UP') return d;
  const link = await pone('SELECT * FROM inbound_links WHERE id=$1', [d.link_id]);
  if (!link?.active || !link.reply_url || !link.reply_secret_enc) {
    return pone("UPDATE link_deliveries SET status='GAVE_UP', error='The link was switched off or has no reply address' WHERE id=$1 RETURNING *", [id]);
  }
  const body = JSON.stringify(d.body);
  const headers = webhookHeaders({ secret: decrypt(link.reply_secret_enc), body, event: d.event, delivery: `qyd_${d.id}`, product: 'Quayly' });
  const r = await postWebhook(link.reply_url, body, headers, rules());
  const attempts = d.attempts + 1;
  const o = deliveryOutcome(attempts, r.ok, RETRY_DELAYS);
  if (o.status === 'GAVE_UP') log.warn(`link delivery ${id} (${d.event}) gave up: ${r.error}`);
  return pone(`UPDATE link_deliveries SET status=$2, attempts=$3, http_status=$4, error=$5, response=$6, next_attempt_at=$7, sent_at=CASE WHEN $8 THEN now() ELSE sent_at END
    WHERE id=$1 RETURNING *`, [id, o.status, attempts, r.status, r.error, r.response?.slice(0, 2000) ?? null, o.nextAttemptAt, r.ok]);
}

/** Every minute: deliveries whose retry time has come. */
export async function sweepLinkDeliveries() {
  const due = await pq("SELECT id FROM link_deliveries WHERE status='FAILED' AND next_attempt_at <= now() ORDER BY next_attempt_at LIMIT 200");
  for (const d of due) await deliverOnce(d.id).catch((e) => log.warn('link retry failed', e));
  return due.length;
}

/** Delivery log for one link (Administration → Integrations), newest first, without the bodies. */
export const linkDeliveries = (tenantId, linkId) =>
  pq(`SELECT id, event, status, attempts, http_status, error, response, next_attempt_at, sent_at, created_at FROM link_deliveries
      WHERE tenant_id=$1 AND link_id=$2 ORDER BY created_at DESC LIMIT 50`, [tenantId, linkId]);

/** Send a failed or given-up delivery again now. */
export async function resendDelivery(tenantId, id) {
  const d = await pone("UPDATE link_deliveries SET status='PENDING', attempts=0, next_attempt_at=NULL WHERE tenant_id=$1 AND id=$2 AND status<>'SENT' RETURNING id", [tenantId, id]);
  if (!d) throw err('Not found, or already sent', 404);
  return deliverOnce(d.id);
}
