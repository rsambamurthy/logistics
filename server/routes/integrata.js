// "Sign in with Integrata": the server kit's routes (/info, /start, /link, /callback) with Quayly's sessions and rules
// (services/integrata.js). Mounted at /api/auth/integrata in index.js, behind optionalAuth (link needs the admin's session).
import { integrataRoutes } from '@integrata/server-kit';
import { issue } from '../auth.js';
import { runAsTenant, one } from '../db.js';
import { rateLimit } from '../lib/rateLimit.js';
import { logger } from '../lib/log.js';
import { appUrl } from '../services/systemMail.js';
import { integrata, linkWorkspace, staffFor } from '../services/integrata.js';

const err = (msg, status) => Object.assign(new Error(msg), { status });
// Pages inside the app only (no //host, no scheme).
const safeNext = (n) => (typeof n === 'string' && /^\/(?!\/)[\w\-/?=&.%]*$/.test(n) && !n.startsWith('/api') ? n : undefined);

export default integrataRoutes({
  client: () => integrata(),
  appBaseUrl: appUrl(), secureCookies: process.env.NODE_ENV === 'production',
  loginPath: '/login', adminPath: '/settings/users', defaultNext: '/', safeNext,
  limiter: rateLimit({ max: 30 }),
  linkRequester: (req) => {
    if (!req.user) throw err('Not signed in', 401);
    if (!req.user.perms?.includes('users.manage')) throw err('Admin only', 403);
    return `${req.tenant.id}:${req.user.id}`;
  },
  link: async (req, requester, who) => {
    const [tenantId, userId] = requester.split(':');
    if (!req.user || String(req.tenant?.id) !== tenantId || String(req.user.id) !== userId || !req.user.perms?.includes('users.manage')) {
      throw err('Sign in to Quayly as the administrator who started the link, then try again.', 403);
    }
    await runAsTenant(req.tenant, () => linkWorkspace(req.tenant, req.user, who, req.ip));
  },
  signIn: async (_req, res, who) => {
    const { tenant, user, twoStep } = await staffFor(who);
    const fresh = await runAsTenant(tenant, () => one('SELECT * FROM users WHERE id=$1', [user.id]));
    issue(res, fresh, tenant.id, { twoStep });
  },
  logger,
});
