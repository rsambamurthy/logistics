// Two-factor authentication for staff, as VendorGate does it: each user can turn it on; an admin can require it for everyone.
import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { newTotp, verifyTotp, HttpError } from '@integrata/server-kit';
import { one, q, currentTenant } from '../db.js';
import { encrypt, decrypt } from '../lib/crypto.js';
import { getSetting, setSetting } from './settings.js';

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const cleanCode = (c) => String(c || '').replace(/[\s-]/g, '').toUpperCase();

export const mfaRequired = async () => !!(await getSetting('security')).require_mfa;

/** What the My account page shows. */
export async function securityView(userId) {
  const u = await one('SELECT mfa_enabled_at, cardinality(mfa_recovery_hashes)::int AS codes FROM users WHERE id=$1', [userId]);
  return { mfa_enabled: !!u?.mfa_enabled_at, mfa_enabled_at: u?.mfa_enabled_at || null, recovery_codes_left: u?.codes || 0, mfa_required: await mfaRequired() };
}

/** Start set-up: a new secret (stored encrypted, not yet in use) and a QR code to scan. */
export async function startSetup(user) {
  const u = await one('SELECT mfa_enabled_at FROM users WHERE id=$1', [user.id]);
  if (u?.mfa_enabled_at) throw new HttpError(409, 'Two-factor authentication is already on');
  const t = await newTotp({ issuer: `Quayly (${currentTenant()?.name || 'Quayly'})`, account: user.email });
  await q('UPDATE users SET totp_secret_enc=$1 WHERE id=$2', [encrypt(t.secret), user.id]);
  return { qr: t.qrDataUrl, secret: t.secret, otpauth_url: t.otpauthUrl };
}

/** Finish set-up with the first code from the app. Returns ten one-time recovery codes (shown once). */
export async function enable(user, code) {
  const u = await one('SELECT totp_secret_enc, mfa_enabled_at FROM users WHERE id=$1', [user.id]);
  if (u?.mfa_enabled_at) throw new HttpError(409, 'Two-factor authentication is already on');
  if (!verifyTotp(decrypt(u?.totp_secret_enc), code)) throw new HttpError(400, 'That code didn’t match. Check the time on your phone and try again.');
  const codes = Array.from({ length: 10 }, () => crypto.randomBytes(5).toString('hex').toUpperCase());
  // other devices sign in again (with a code); the caller re-issues this device's session
  const r = await one('UPDATE users SET mfa_enabled_at=now(), mfa_recovery_hashes=$1, session_epoch=session_epoch+1 WHERE id=$2 RETURNING id, session_epoch', [codes.map(sha256), user.id]);
  return { codes, user: r };
}

/** Turn it off with the password and a current code; refused while the workspace requires it. */
export async function disable(user, { password, code }) {
  if (await mfaRequired()) throw new HttpError(409, 'Your workspace requires two-factor authentication');
  const u = await one('SELECT password_hash, totp_secret_enc FROM users WHERE id=$1', [user.id]);
  if (!u || !(await bcrypt.compare(password || '', u.password_hash)) || !verifyTotp(decrypt(u.totp_secret_enc), code)) throw new HttpError(400, 'Password or code is incorrect');
  await q("UPDATE users SET mfa_enabled_at=NULL, totp_secret_enc=NULL, mfa_recovery_hashes='{}' WHERE id=$1", [user.id]);
}

/** Check a sign-in code: an app code, or a recovery code (used up). */
export async function checkCode(userId, code) {
  const u = await one('SELECT totp_secret_enc, mfa_recovery_hashes FROM users WHERE id=$1 AND mfa_enabled_at IS NOT NULL', [userId]);
  if (!u) return { ok: false };
  const c = cleanCode(code);
  if (/^\d{6}$/.test(c) && verifyTotp(decrypt(u.totp_secret_enc), c)) return { ok: true };
  const h = sha256(c);
  if (c.length === 10 && u.mfa_recovery_hashes.includes(h)) {
    const left = await one('UPDATE users SET mfa_recovery_hashes=array_remove(mfa_recovery_hashes,$1) WHERE id=$2 RETURNING cardinality(mfa_recovery_hashes)::int AS n', [h, userId]);
    return { ok: true, recovery_codes_left: left.n };
  }
  return { ok: false };
}

/** Administration: a user lost their phone. They set it up again at their next sign-in (if required) or from My account. */
export async function resetFor(userId) {
  const u = await one("UPDATE users SET mfa_enabled_at=NULL, totp_secret_enc=NULL, mfa_recovery_hashes='{}', session_epoch=session_epoch+1 WHERE id=$1 RETURNING id", [userId]);
  if (!u) throw new HttpError(404, 'User not found');
}

/** Administration > Sign-in: require two-factor authentication for everyone. */
export async function saveSecurity({ require_mfa }) {
  return setSetting('security', { require_mfa: !!require_mfa });
}
