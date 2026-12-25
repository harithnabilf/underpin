import { mkdirSync } from 'node:fs';
import { PGlite } from '../../vendor/pglite/index.js';
import { createAdapter } from './base.js';
import { ops, PG_OPTIONS } from './ops.js';

/** Postgres inside this Node process. `dir` undefined keeps the data in memory, so a kill loses it. */
export function openNodeDb({ dir } = {}) {
  const connect = async () => {
    if (dir) mkdirSync(dir, { recursive: true });
    const pg = await PGlite.create(dir, PG_OPTIONS);
    return {
      call: (op, payload) => ops[op](pg, payload),
      // Dropped without a checkpoint or close. A real SIGKILL is tested in test/kill9.test.mjs.
      kill() {},
      close: () => pg.close(),
    };
  };
  return createAdapter({ kind: 'pglite-node', connect });
}
