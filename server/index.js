import express from 'express';
import cookieParser from 'cookie-parser';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { migrate } from './db.js';
import api from './routes/api.js';
import v1 from './routes/v1.js';
import integrataRouter from './routes/integrata.js';
import { optionalAuth } from './auth.js';
import { PRODUCT } from './lib/brand.js';
import { liveSideEffects } from './lib/runtime.js';
import { securityHeaders, noStore, csrfGuard, healthHandler, errorHandler } from '@integrata/server-kit';
import { log, logger } from './lib/log.js';
import { pq } from './db.js';
import { jobs, startJobs } from './jobs.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
// Security headers and the content policy from the Integrata server kit (map tiles come from OpenStreetMap over https).
app.use(securityHeaders());
app.use(express.json({ limit: '5mb', verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(cookieParser());

// Railway / load balancer check: 200 only when the database answers. /healthz kept for older settings.
app.get('/api/health', healthHandler({ check: () => pq('SELECT 1') }));
app.get('/healthz', (req, res) => res.json({ ok: true }));
// API answers are never cached; every write must come from Quayly's own pages (X-Requested-With), except the
// Razorpay webhook, which is checked by its signature.
app.use('/api', noStore, csrfGuard({ exempt: (p) => p === '/billing/razorpay/webhook' }));
app.use('/api/v1', v1);
// Sign in with Integrata (the kit's routes); an admin's session is needed to link the workspace.
app.use('/api/auth/integrata', optionalAuth, integrataRouter);
app.use('/api', api);
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

const dist = path.join(__dirname, '..', 'client', 'dist');
if (fs.existsSync(dist)) {
  // Built files in assets/ have hashed names and can be kept a year; everything else (the page, the logo) is checked
  // each time, so an update is seen at once.
  app.use(express.static(dist, { index: false, setHeaders: (res, file) => res.setHeader('Cache-Control', /[\\/]assets[\\/]/.test(file) ? 'public, max-age=31536000, immutable' : 'no-cache') }));
  app.get('*', (req, res) => { res.setHeader('Cache-Control', 'no-cache'); res.sendFile(path.join(dist, 'index.html')); });
}

// Upload limits get Quayly's own wording; everything else goes to the kit's error handler (plain messages, no internals).
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'File too large (15 MB maximum).' });
  if (err.code === 'LIMIT_FILE_COUNT' || err.code === 'LIMIT_UNEXPECTED_FILE') return res.status(400).json({ error: 'Too many files.' });
  next(err);
});
app.use(errorHandler({ logger }));

const port = Number(process.env.PORT || 3000);

(async () => {
  if (process.env.NODE_ENV === 'production' && (!process.env.APP_SECRET || process.env.APP_SECRET.length < 32)) throw new Error('APP_SECRET must be set (32+ characters) in production');
  await migrate();
  const server = app.listen(port, () => log.info(`${PRODUCT.name} listening on ${port}`));
  // Background work (mailbox polling, reminders, tracking, delays, account emails) runs as pg-boss jobs: once per
  // schedule across all instances, never overlapping — safe with 2+ replicas. Off on test copies (see runtime.js).
  if (liveSideEffects()) await startJobs();
  else log.info('Test copy: background jobs, mailbox polling and outgoing email are switched off (SIDE_EFFECTS=on to enable).');
  const stop = async () => { server.close(); await jobs.stop().catch(() => {}); process.exit(0); };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
})().catch((e) => {
  log.error('Startup failed', e);
  process.exit(1);
});
