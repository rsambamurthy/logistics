import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import express from 'express';
import { csrfGuard, noStore, validate } from '@integrata/server-kit';
import { LoginBody, MailboxBody, NewUser, CodeBody } from '../lib/schemas.js';
import { decode, MFA_SETUP_PATHS } from '../auth.js';
import { ROUTES } from '../lib/access.js';

test('writes without the X-Requested-With header are refused (CSRF); the payment webhook is exempt', async () => {
  const app = express();
  app.use('/api', noStore, csrfGuard({ exempt: (p) => p === '/billing/razorpay/webhook' }));
  app.post('/api/*', (req, res) => res.json({ ok: true }));
  const srv = app.listen(0);
  const url = (p) => `http://127.0.0.1:${srv.address().port}/api${p}`;
  try {
    assert.equal((await fetch(url('/rfqs'), { method: 'POST' })).status, 403);
    assert.equal((await fetch(url('/rfqs'), { method: 'POST', headers: { 'X-Requested-With': 'fetch' } })).status, 200);
    assert.equal((await fetch(url('/billing/razorpay/webhook'), { method: 'POST' })).status, 200);
  } finally { srv.close(); }
});

test('input checks: bad sign-in, user and mailbox bodies list what is wrong', () => {
  assert.throws(() => validate(LoginBody, { email: 5 }), (e) => e.status === 400 && e.details.length === 2);
  assert.throws(() => validate(NewUser, { email: 'not-an-email' }), /valid email/);
  assert.throws(() => validate(MailboxBody, { smtp_port: 70000 }), (e) => e.status === 400);
  assert.equal(validate(MailboxBody, { smtp_port: '587', is_default: true }).smtp_port, 587);
  assert.throws(() => validate(CodeBody, { code: '12' }), /6-digit/);
});

test('a half-finished two-factor authentication is never accepted as a session', () => {
  const secret = process.env.APP_SECRET || 'dev-only-secret-change-me';
  const pending = jwt.sign({ id: 1, tid: 1, ep: 0, mfa: 1 }, secret);
  const full = jwt.sign({ id: 1, tid: 1, ep: 0 }, secret);
  assert.equal(decode({ cookies: { aq_session: pending } }), null);
  assert.equal(decode({ cookies: { aq_session: full } }).id, 1);
});

test('until two-factor authentication is set up (when required), only the set-up calls are open, and each has an access rule', () => {
  for (const p of ['/session', '/logout', '/account/security', '/account/mfa/setup', '/account/mfa/enable']) assert.ok(MFA_SETUP_PATHS.test(p), p);
  for (const p of ['/rfqs', '/account/mfa/disable', '/users', '/settings/security']) assert.ok(!MFA_SETUP_PATHS.test(p), p);
  for (const r of ['GET /account/security', 'POST /account/mfa/setup', 'POST /account/mfa/enable', 'POST /account/mfa/disable', 'POST /users/:id/reset-mfa', 'PUT /settings/security']) assert.ok(ROUTES[r], r);
  assert.equal(ROUTES['PUT /settings/security'].perm, 'users.manage');
});
