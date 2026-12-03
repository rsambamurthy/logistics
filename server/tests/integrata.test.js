// "Sign in with Integrata" against a real Postgres (skipped when none is reachable): linking the workspace, signing staff in
// by their Integrata account, two-step, password limits, unlinking. The account service is a stand-in here; the OpenID
// Connect side (the server kit's integrataSignIn) is tested end to end against the real one in integrata-platform.
// QUAYLY_INTEGRATA_TEST_DATABASE_URL, default …/quayly_integrata_test next to QUAYLY_TEST_DATABASE_URL (rebuilt here).
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import express from 'express';
import cookieParser from 'cookie-parser';

const URL_ = process.env.QUAYLY_INTEGRATA_TEST_DATABASE_URL || (process.env.QUAYLY_TEST_DATABASE_URL || 'postgresql://vendor:vendor@localhost:5433/quayly_test').replace(/\/[^/]+$/, '/quayly_integrata_test');
async function freshDb() {
  const admin = new pg.Client({ connectionString: URL_.replace(/\/[^/]+$/, '/postgres') });
  try { await admin.connect(); } catch { return false; }
  const name = URL_.split('/').pop();
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  return true;
}
const ok = await freshDb();
process.env.DATABASE_URL = URL_;
process.env.SIDE_EFFECTS = 'off';
process.env.APP_URL = 'https://quayly.test';
Object.assign(process.env, { INTEGRATA_ISSUER: 'https://account.test', INTEGRATA_CLIENT_ID: 'quayly', INTEGRATA_CLIENT_SECRET: 'secret-0123456789abcdef' });

const ORG = '6d1c0a6e-0000-4000-8000-000000000002';
const people = new Map();
/** Stand-in account service: start() keeps `next` in the pending value; the test decides who comes back with each code. */
const fake = {
  async start(o = {}) { return { url: `https://account.test/oidc/auth${o.switchCompany ? '?prompt=consent' : ''}`, pending: `p|${o.next ?? ''}` }; },
  async finish(url, pending) {
    const who = people.get(url.searchParams.get('code'));
    if (!pending || !who) throw Object.assign(new Error('Integrata could not confirm who you are'), { status: 401 });
    return { ...who, idToken: 't', next: pending.slice(2) || undefined };
  },
  async logoutUrl() { return 'https://account.test/oidc/session/end'; },
};
const person = (code, p) => people.set(code, { sub: `sub-${p.email}`, emailVerified: true, name: p.email.split('@')[0], org: { id: ORG, name: 'Harbour Group', role: 'MEMBER' }, amr: ['pwd'], ...p });

test('Sign in with Integrata: link, sign in, two-step, password limits, unlink', { skip: !ok && 'no Postgres for the Integrata test' }, async (t) => {
  const { migrate, runAsTenant, pool, q, pq, one } = await import('../db.js');
  const { signUp } = await import('../services/tenants.js');
  const { useIntegrataClient } = await import('../services/integrata.js');
  const { optionalAuth } = await import('../auth.js');
  const { noStore, csrfGuard, errorHandler } = await import('@integrata/server-kit');
  const api = (await import('../routes/api.js')).default;
  const integrataRouter = (await import('../routes/integrata.js')).default;
  await migrate();
  useIntegrataClient(fake);
  const { tenant, user: anita } = await signUp({ company: 'Harbour Freight', name: 'Anita', email: 'anita@harbour.test', password: 'Demo@12345' });
  await runAsTenant(tenant, () => q('UPDATE users SET email_verified_at=now()'));
  const ravi = await runAsTenant(tenant, async () => {
    const u = await one("INSERT INTO users(email,name,role,password_hash,email_verified_at) SELECT 'ravi@harbour.test','Ravi','staff',password_hash,now() FROM users WHERE id=$1 RETURNING *", [anita.id]);
    return u;
  });
  await pq('INSERT INTO accounts(email,tenant_id,user_id) VALUES($1,$2,$3)', ['ravi@harbour.test', tenant.id, ravi.id]);

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api', noStore, csrfGuard());
  app.use('/api/auth/integrata', optionalAuth, integrataRouter);
  app.use('/api', api);
  app.use(errorHandler());
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  t.after(async () => { srv.close(); await pool.end(); });

  /** A browser: keeps cookies, sends the CSRF header, never follows redirects. */
  const browser = () => {
    const jar = new Map();
    const call = async (method, path, body) => {
      const r = await fetch(`${base}${path}`, {
        method, redirect: 'manual',
        headers: { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), 'X-Requested-With': 'fetch', ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); const v = kv.slice(i + 1); if (v) jar.set(kv.slice(0, i), v); else jar.delete(kv.slice(0, i)); }
      const type = r.headers.get('content-type') || '';
      return { status: r.status, location: r.headers.get('location'), body: type.includes('json') ? await r.json() : null };
    };
    return { get: (p) => call('GET', p), post: (p, b) => call('POST', p, b ?? {}), put: (p, b) => call('PUT', p, b), del: (p) => call('DELETE', p) };
  };
  const signIn = async (b, code, start = '/api/auth/integrata/start?next=/rfqs') => {
    const s = await b.get(start);
    assert.equal(s.status, 303, JSON.stringify(s.body));
    return b.get(`/api/auth/integrata/callback?code=${code}&state=x`);
  };
  const errorOf = (loc) => new URL(loc).searchParams.get('integrataError');
  const loginAs = async (email) => { const b = browser(); const r = await b.post('/api/login', { email, password: 'Demo@12345' }); assert.equal(r.status, 200, JSON.stringify(r.body)); return b; };

  // The button shows; an unlinked company is refused in plain English.
  assert.deepEqual((await browser().get('/api/auth/integrata/info')).body, { enabled: true });
  person('c1', { email: 'anita@harbour.test' });
  let r = await signIn(browser(), 'c1');
  assert.match(r.location, /^https:\/\/quayly\.test\/login\?integrataError=/);
  assert.match(errorOf(r.location), /Harbour Group isn’t linked to a Quayly workspace yet/);

  // Linking needs an admin session, and an owner/administrator of the Integrata company.
  assert.equal((await browser().get('/api/auth/integrata/link')).status, 401);
  const admin = await loginAs('anita@harbour.test');
  person('m1', { email: 'anita@harbour.test' });
  r = await signIn(admin, 'm1', '/api/auth/integrata/link');
  assert.match(errorOf(r.location), /Only an owner or administrator of Harbour Group/);
  person('a1', { email: 'anita@harbour.test', org: { id: ORG, name: 'Harbour Group', role: 'OWNER' } });
  r = await signIn(admin, 'a1', '/api/auth/integrata/link');
  assert.equal(r.location, 'https://quayly.test/settings/users?integrata=linked');
  const view = (await admin.get('/api/settings/integrata')).body;
  assert.equal(view.linked, true);
  assert.equal(view.company, 'Harbour Group');
  assert.equal(view.linked_people, 1);

  // Staff sign in by account (no password), landing where they asked.
  const a = browser();
  r = await signIn(a, 'a1');
  assert.equal(r.location, 'https://quayly.test/rfqs');
  assert.equal((await a.get('/api/session')).body.user.email, 'anita@harbour.test');
  // Ravi: matched once by confirmed email; strangers are not created; another account can't take Ravi over.
  person('r1', { email: 'ravi@harbour.test' });
  const rb = browser();
  assert.equal((await signIn(rb, 'r1')).location, 'https://quayly.test/rfqs');
  assert.equal((await runAsTenant(tenant, () => one('SELECT integrata_sub FROM users WHERE id=$1', [ravi.id]))).integrata_sub, 'sub-ravi@harbour.test');
  person('r2', { email: 'ravi@harbour.test', sub: 'someone-else' });
  assert.match(errorOf((await signIn(browser(), 'r2')).location), /doesn’t have access/);
  person('s1', { email: 'stranger@harbour.test' });
  assert.match(errorOf((await signIn(browser(), 's1')).location), /Ask your administrator to add you/);

  // Two-step required in the workspace: only Integrata sign-ins with two-step, and no second set-up asked here.
  await runAsTenant(tenant, () => q("INSERT INTO settings(key,value) VALUES('security','{\"require_mfa\":true}') ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value"));
  assert.match(errorOf((await signIn(browser(), 'r1')).location), /requires two-step sign-in/);
  person('r3', { email: 'ravi@harbour.test', amr: ['pwd', 'otp'] });
  const r3 = browser();
  assert.equal((await signIn(r3, 'r3')).location, 'https://quayly.test/rfqs');
  const sess = (await r3.get('/api/session')).body;
  assert.equal(sess.user.mfa_setup_required, false);
  assert.notEqual((await r3.get('/api/rfqs')).body?.code, 'mfa_setup_required');
  await runAsTenant(tenant, () => q("UPDATE settings SET value='{\"require_mfa\":false}' WHERE key='security'"));

  // Passwords: administrators only (break-glass), then everyone again.
  assert.equal((await admin.put('/api/settings/integrata', { password_login: 'admins' })).status, 200);
  const refused = await browser().post('/api/login', { email: 'ravi@harbour.test', password: 'Demo@12345' });
  assert.equal(refused.status, 403);
  assert.match(refused.body.error, /signs in with Integrata/);
  await loginAs('anita@harbour.test');
  // Whoever switches passwords off must have signed in with Integrata themselves.
  await runAsTenant(tenant, () => q('UPDATE users SET integrata_sub=NULL WHERE id=$1', [anita.id]));
  assert.equal((await admin.put('/api/settings/integrata', { password_login: 'off' })).status, 400);
  assert.equal((await admin.put('/api/settings/integrata', { password_login: 'everyone' })).status, 200);

  // A company links to one workspace only.
  const { tenant: other } = await signUp({ company: 'Other Freight', name: 'Omar', email: 'omar@other.test', password: 'Demo@12345' });
  await runAsTenant(other, () => q('UPDATE users SET email_verified_at=now()'));
  const ob = await loginAs('omar@other.test');
  person('o1', { email: 'omar@other.test', org: { id: ORG, name: 'Harbour Group', role: 'OWNER' } });
  r = await signIn(ob, 'o1', '/api/auth/integrata/link');
  assert.match(errorOf(r.location), /already linked to another Quayly workspace/);

  // Unlinking forgets the company and every person's link.
  const un = await admin.del('/api/settings/integrata');
  assert.equal(un.body.linked, false);
  assert.equal(un.body.linked_people, 0);
  assert.equal((await pq('SELECT integrata_org_id FROM tenants WHERE id=$1', [tenant.id]))[0].integrata_org_id, null);
  assert.match(errorOf((await signIn(browser(), 'r3')).location), /isn’t linked/);
  const actions = (await runAsTenant(tenant, () => q('SELECT action FROM audit_log'))).map((x) => x.action);
  for (const x of ['integrata.linked', 'integrata.unlinked', 'integrata.settings', 'integrata.refused', 'auth.integrata']) assert.ok(actions.includes(x), x);
});
