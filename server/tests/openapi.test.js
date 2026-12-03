// The public API must not break for callers: compare /api/v1/openapi.json with the released copy in docs/openapi.json.
// After an intended, non-breaking change: UPDATE_OPENAPI=1 npm test (then commit docs/openapi.json).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { breakingChanges } from '@integrata/api-kit';

process.env.DATABASE_URL ||= 'postgresql://unused@localhost:1/unused';
const { apiDocument } = await import('../routes/v1.js');
const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../docs/openapi.json');

test('public API has no breaking change against docs/openapi.json', () => {
  if (process.env.UPDATE_OPENAPI === '1' || !fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(apiDocument(), null, 2) + '\n');
  const released = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(breakingChanges(released, apiDocument()), []);
});
