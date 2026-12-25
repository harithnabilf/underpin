import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { compare, inspect, launch, originalDigest, runSeed } from '../scripts/chaos.mjs';

test('a run killed twice with SIGKILL ends where an untouched run ends', { timeout: 180_000 }, async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'underpin-kill9-'));
  const size = { rows: 2000, batch: 100 };
  try {
    const original = await originalDigest(size.rows);
    const dir = path.join(base, 'control');
    const run = await launch({ dir, ...size });
    assert.equal(run.code, 0, run.error);
    const control = await inspect(dir);
    assert.deepEqual(compare(control, control, original), []);

    const lost = [{ target: 'apply_op', kind: 'lost_ack', count: 1 }];
    const plan = {
      seed: 0,
      kills: [0.5, 0.2].map((share) => ({ from: 'engine', ms: Math.round(run.engineMs * share) })),
      faults: [lost, lost, lost],
    };
    const result = await runSeed({ plan, ...size, control, original, base });
    assert.deepEqual(result.problems, []);
    assert.ok(result.killsLanded >= 1, 'no kill landed');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
