// Quayly's public API (/api/v1) access: workspace API keys (qy_…), the Idempotency-Key store and links from a buyer's
// VendorGate. Keys, hashing, signatures and idempotency come from @integrata/api-kit; the rows live in platform tables
// (public.api_keys, api_idempotency, inbound_links) because they must find their workspace.
import crypto from 'node:crypto';
import { newApiKey, newSigningSecret } from '@integrata/api-kit';
import { pq, pone } from '../db.js';
import { encrypt, decrypt } from '../lib/crypto.js';
import { getTenant } from './tenants.js';

const err = (msg, status = 400) => Object.assign(new Error(msg), { status });

/* ---------- API keys ---------- */
export const listKeys = (tenantId) => pq('SELECT id, name, prefix, customer_id, created_by, last_used_at, revoked_at, created_at FROM api_keys WHERE tenant_id=$1 ORDER BY created_at DESC', [tenantId]);
/** A key for the agent's own systems, or for one customer (`customerId`): then it sees and acts on that customer's data only. */
export async function createKey(tenantId, name, actor, customerId = null) {
  const { key, hash, shown } = newApiKey('qy');
  await pq('INSERT INTO api_keys(tenant_id, name, prefix, key_hash, created_by, customer_id) VALUES($1,$2,$3,$4,$5,$6)', [tenantId, name, shown, hash, actor, customerId]);
  return { key, name, customer_id: customerId };
}
export async function revokeKey(tenantId, id) {
  const r = await pone('UPDATE api_keys SET revoked_at=now() WHERE tenant_id=$1 AND id=$2 AND revoked_at IS NULL RETURNING id', [tenantId, id]);
  if (!r) throw err('Key not found or already revoked', 404);
}
/** bearerAuth lookup: the workspace for a key hash (null when unknown, revoked or the workspace is suspended). */
export async function tenantForKey(hash) {
  const k = await pone('SELECT id, tenant_id, name, customer_id, last_used_at FROM api_keys WHERE key_hash=$1 AND revoked_at IS NULL', [hash]);
  if (!k) return null;
  const tenant = await getTenant(k.tenant_id).catch(() => null);
  if (!tenant || tenant.status === 'suspended') throw err('This workspace is not active', 403);
  if (!k.last_used_at || Date.now() - new Date(k.last_used_at).getTime() > 60_000) await pq('UPDATE api_keys SET last_used_at=now() WHERE id=$1', [k.id]);
  return { tenant, keyName: k.name, keyId: k.id, customerId: k.customer_id ?? null };
}

/* ---------- Idempotency-Key store (IdempotencyStore) ---------- */
export const idempotencyStore = {
  async get(tenantId, key) {
    const r = await pone('SELECT request_hash, status, body, created_at FROM api_idempotency WHERE tenant_id=$1 AND key=$2', [tenantId, key]);
    return r ? { requestHash: r.request_hash, status: r.status, body: r.body, createdAt: new Date(r.created_at) } : null;
  },
  async begin(tenantId, key, hash) { return !!(await pone('INSERT INTO api_idempotency(tenant_id, key, request_hash) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING key', [tenantId, key, hash])); },
  async finish(tenantId, key, status, body) { await pq('UPDATE api_idempotency SET status=$3, body=$4 WHERE tenant_id=$1 AND key=$2', [tenantId, key, status, JSON.stringify(body)]); },
  async release(tenantId, key) { await pq('DELETE FROM api_idempotency WHERE tenant_id=$1 AND key=$2', [tenantId, key]); },
};
export const dropOldIdempotencyKeys = () => pq("DELETE FROM api_idempotency WHERE created_at < now() - interval '25 hours'");

/* ---------- links from a buyer's VendorGate ---------- */
const linkView = (l) => ({ id: l.id, name: l.name, source: l.source, customer_id: l.customer_id, active: l.active, last_event_at: l.last_event_at, created_at: l.created_at, url_token: l.token, reply_url: l.reply_url || null, reply_ready: !!(l.reply_url && l.reply_secret_enc) });
export const listLinks = async (tenantId) => (await pq('SELECT * FROM inbound_links WHERE tenant_id=$1 ORDER BY created_at DESC', [tenantId])).map(linkView);
/** A new link: the address token and signing secret (shown once) to enter in the buyer's VendorGate. */
export async function createLink(tenantId, { name, customer_id }, actor) {
  const token = crypto.randomBytes(18).toString('base64url');
  const secret = newSigningSecret();
  const l = await pone('INSERT INTO inbound_links(tenant_id, name, token, secret_enc, customer_id, created_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING *', [tenantId, name, token, encrypt(secret), customer_id || null, actor]);
  return { ...linkView(l), secret };
}
export async function updateLink(tenantId, id, { name, customer_id, active }) {
  const l = await pone(`UPDATE inbound_links SET name=COALESCE($3,name), customer_id=CASE WHEN $4::boolean THEN $5 ELSE customer_id END, active=COALESCE($6,active)
    WHERE tenant_id=$1 AND id=$2 RETURNING *`, [tenantId, id, name ?? null, customer_id !== undefined, customer_id ?? null, active ?? null]);
  if (!l) throw err('Not found', 404);
  return linkView(l);
}
export async function newLinkSecret(tenantId, id) {
  const secret = newSigningSecret();
  const l = await pone('UPDATE inbound_links SET secret_enc=$3 WHERE tenant_id=$1 AND id=$2 RETURNING id', [tenantId, id, encrypt(secret)]);
  if (!l) throw err('Not found', 404);
  return { secret };
}
export async function deleteLink(tenantId, id) {
  const l = await pone('DELETE FROM inbound_links WHERE tenant_id=$1 AND id=$2 RETURNING id', [tenantId, id]);
  if (!l) throw err('Not found', 404);
}
/** The link for an inbound address, with its secret (for the signature check). */
export async function linkForToken(token) {
  const l = await pone('SELECT * FROM inbound_links WHERE token=$1 AND active', [token]);
  return l ? { ...l, secret: decrypt(l.secret_enc) } : null;
}
export const touchLink = (id) => pq('UPDATE inbound_links SET last_event_at=now() WHERE id=$1', [id]);
