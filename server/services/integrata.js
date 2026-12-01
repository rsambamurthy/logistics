// "Sign in with Integrata": staff sign in with their Integrata account (the Integrata account service, step 5).
// The workspace is linked to an Integrata company (tenants.integrata_org_id) by an administrator; each person is linked to
// their account (users.integrata_sub) the first time, by confirmed email. People are still added here (Administration >
// Users); Integrata only says who they are and for which company. The OpenID Connect work, the routes and the matching
// rules are the server kit's (integrataSignIn, integrataRoutes, matchIntegrataUser, companyToLink) — never re-written here.
import { integrataSignIn, matchIntegrataUser, companyToLink, usedTwoStep } from '@integrata/server-kit';
import { pq, pone, one, q, runAsTenant } from '../db.js';
import { getTenant, clearTenantCache } from './tenants.js';
import { getSetting, setSetting } from './settings.js';
import { mfaRequired } from './mfa.js';
import { audit } from './audit.js';
import { appUrl } from './systemMail.js';

const err = (msg, status, code) => Object.assign(new Error(msg), { status, code });

/** Configured for this installation (all three variables set). */
export const integrataOn = () => !!(process.env.INTEGRATA_ISSUER && process.env.INTEGRATA_CLIENT_ID && process.env.INTEGRATA_CLIENT_SECRET);

let client;
export function integrata() {
  if (!integrataOn()) return undefined;
  return (client ??= integrataSignIn({
    issuer: process.env.INTEGRATA_ISSUER, clientId: process.env.INTEGRATA_CLIENT_ID, clientSecret: process.env.INTEGRATA_CLIENT_SECRET,
    redirectUri: `${appUrl()}/api/auth/integrata/callback`, postLogoutRedirectUri: `${appUrl()}/login`,
    allowInsecure: process.env.NODE_ENV !== 'production',
  }));
}
/** Tests use a stand-in for the account service (the kit's OpenID Connect side is tested in the platform repo). */
export const useIntegrataClient = (c) => { client = c; };

/** Inside the tenant: may this person sign in with a password? Returns the refusal, or null. */
export async function passwordRefusal(tenant, isAdmin) {
  if (!tenant.integrata_org_id) return null;
  const rule = (await getSetting('integrata')).password_login;
  if (rule === 'everyone' || (rule === 'admins' && isAdmin)) return null;
  return err('This workspace signs in with Integrata. Use “Sign in with Integrata”.', 403, 'use_integrata');
}

/** Links the workspace to the company the administrator signed in with (runs inside the tenant). */
export async function linkWorkspace(tenant, admin, who, ip) {
  const org = companyToLink(who);
  const other = await pone('SELECT id FROM tenants WHERE integrata_org_id=$1', [org.id]);
  if (other && other.id !== tenant.id) throw err(`${org.name} is already linked to another Quayly workspace.`, 409, 'already_linked');
  await pq('UPDATE tenants SET integrata_org_id=$1 WHERE id=$2', [org.id, tenant.id]);
  clearTenantCache(tenant.id);
  const s = await getSetting('integrata');
  await setSetting('integrata', { ...s, org_name: org.name, linked_at: new Date().toISOString(), linked_by: admin.email });
  // The administrator proved both identities: link their own account too.
  await q('UPDATE users SET integrata_sub=NULL WHERE integrata_sub=$1', [who.sub]);
  await q('UPDATE users SET integrata_sub=$1 WHERE id=$2', [who.sub, admin.id]);
  await audit(admin, 'integrata.linked', { entity: 'settings', summary: `Linked to ${org.name} on Integrata`, ip });
}

export async function unlinkWorkspace(tenant, admin, ip) {
  const s = await getSetting('integrata');
  await pq('UPDATE tenants SET integrata_org_id=NULL WHERE id=$1', [tenant.id]);
  clearTenantCache(tenant.id);
  await setSetting('integrata', { password_login: 'everyone', org_name: null, linked_at: null, linked_by: null });
  await q('UPDATE users SET integrata_sub=NULL');
  await audit(admin, 'integrata.unlinked', { entity: 'settings', summary: `Unlinked from ${s.org_name || 'Integrata'}`, ip });
}

/** Administration > Sign-in: the Integrata card. */
export async function integrataView(tenant) {
  const s = await getSetting('integrata');
  const linked = !!tenant.integrata_org_id;
  const n = await one('SELECT count(*)::int AS n FROM users WHERE integrata_sub IS NOT NULL');
  return {
    available: integrataOn(), linked, company: linked ? s.org_name : null, linked_at: linked ? s.linked_at : null, linked_by: linked ? s.linked_by : null,
    password_login: linked ? s.password_login : 'everyone', linked_people: n.n,
  };
}

export async function saveIntegrata(tenant, admin, { password_login }, ip) {
  if (!tenant.integrata_org_id) throw err('Link the workspace to your Integrata company first.', 400);
  if (password_login !== 'everyone') {
    // Don't lock everyone out: whoever limits passwords must be able to sign in with Integrata themselves.
    const me = await one('SELECT integrata_sub FROM users WHERE id=$1', [admin.id]);
    if (!me?.integrata_sub) throw err('Sign in once with “Sign in with Integrata” yourself before limiting password sign-in.', 400, 'not_linked_self');
  }
  await setSetting('integrata', { ...(await getSetting('integrata')), password_login });
  await audit(admin, 'integrata.settings', { entity: 'settings', summary: `Passwords: ${password_login}`, ip });
  return integrataView(tenant);
}

/**
 * Someone signed in with Integrata: the workspace and the user (the kit's rules). Returns { tenant, user, twoStep }.
 * The user is read and linked inside the tenant's schema.
 */
export async function staffFor(who) {
  const { workspace: tenant, user } = await matchIntegrataUser(who, {
    product: 'Quayly',
    workspaceFor: async (orgId) => { const t = await pone('SELECT id FROM tenants WHERE integrata_org_id=$1', [orgId]); return t ? getTenant(t.id, { fresh: true }) : undefined; },
    userBySub: (t, sub) => runAsTenant(t, () => one('SELECT * FROM users WHERE integrata_sub=$1', [sub])),
    userByEmail: (t, email) => runAsTenant(t, () => one('SELECT * FROM users WHERE email=lower($1)', [email])),
    subOf: (u) => u.integrata_sub,
    link: (t, u, sub) => runAsTenant(t, () => q('UPDATE users SET integrata_sub=$1, email_verified_at=COALESCE(email_verified_at, now()) WHERE id=$2', [sub, u.id])),
    disabled: (u) => !!u.disabled_at,
    requiresTwoStep: (t) => runAsTenant(t, () => mfaRequired()),
    refused: (t, reason) => runAsTenant(t, () => audit(null, 'integrata.refused', { entity: 'user', summary: `${who.email}: ${reason}` })),
  });
  if (tenant.status === 'suspended') throw err('This account is suspended. Contact Integrata support.', 403);
  return runAsTenant(tenant, async () => {
    if (!user.email_verified_at) await q('UPDATE users SET email_verified_at=now() WHERE id=$1', [user.id]);
    await audit({ id: user.id, name: user.name }, 'auth.integrata', { entity: 'user', entityId: user.id, summary: `Signed in with Integrata (${who.amr.join(', ')})` });
    return { tenant, user, twoStep: usedTwoStep(who) };
  });
}
