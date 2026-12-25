/** Regression for seed 37 of the first evaluation: a hang in the rehearsal used to wait out a fixed 60 s timeout. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { TOOLS } from '../site/src/tools/registry.js';

test('time limits follow the work, not a fixed worst case', () => {
  const batch = { op: { type: 'backfill_batch' } };
  assert.ok(TOOLS.rehearse.timeoutMs({}, { rows: 2000 }) <= 10000);
  assert.ok(TOOLS.rehearse.timeoutMs({}, { rows: 1e6 }) > 300000);
  assert.equal(TOOLS.apply_op.timeoutMs(batch, { rows: 1e6 }), 5000);
  assert.ok(TOOLS.apply_op.timeoutMs({ op: { type: 'contract' } }, { rows: 1e6 }) > 200000);
});
