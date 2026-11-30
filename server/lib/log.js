// Structured logs (pino, from the Integrata server kit). `log.error('what', e.message)` keeps the old console style;
// an Error passed in is logged with its stack.
import { logger } from '@integrata/server-kit';

const text = (args) => args.map((a) => (a instanceof Error ? a.message : a && typeof a === 'object' ? JSON.stringify(a) : String(a))).join(' ');
const write = (level) => (...args) => {
  const err = args.find((a) => a instanceof Error);
  if (err) logger[level]({ err }, text(args.filter((a) => a !== err)) || err.message);
  else logger[level](text(args));
};

export const log = { info: write('info'), warn: write('warn'), error: write('error') };
export { logger };
