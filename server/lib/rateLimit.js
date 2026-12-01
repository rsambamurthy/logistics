// Rate limits come from the server kit (lifted from here into @integrata/server-kit 0.5): in memory, per instance.
import { rateLimit, failureLimit as kitFailureLimit } from '@integrata/server-kit';

export { rateLimit };

/**
 * Counts only failed attempts (e.g. wrong passwords for one account from any address), keyed from the request.
 * Use: const f = failureLimit(...); route uses f.check, and calls f.fail(req) when the attempt fails.
 */
export function failureLimit({ windowMs = 15 * 60 * 1000, max = 20, key }) {
  const f = kitFailureLimit({ windowMs, max });
  return {
    check(req, res, next) {
      if (f.blocked(key(req))) return res.status(429).json({ error: 'Too many attempts. Please wait a few minutes and try again.', code: 'RATE_LIMITED' });
      next();
    },
    fail(req) { f.fail(key(req)); },
  };
}
