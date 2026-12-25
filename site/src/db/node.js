import { mkdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '../../vendor/pglite/index.js';
import { createAdapter } from './base.js';
import { ops, PG_OPTIONS } from './ops.js';

/**
 * A start that dies between creating postmaster.pid and writing it leaves the file empty, and Postgres then refuses
 * to open the directory ever again. The data is fine. Only one process may use a directory, so a lock file that
 * stays empty for a while belongs to nobody.
 */
async function clearDeadLock(dir) {
  const lock = join(dir, 'postmaster.pid');
  const isEmpty = () => statSync(lock, { throwIfNoEntry: false })?.size === 0;
  if (!isEmpty()) return;
  await new Promise((r) => setTimeout(r, 250));
  if (isEmpty()) rmSync(lock);
}

/** Postgres inside this Node process. `dir` undefined keeps the data in memory, so a kill loses it. */
export function openNodeDb({ dir } = {}) {
  const connect = async () => {
    if (dir) {
      mkdirSync(dir, { recursive: true });
      await clearDeadLock(dir);
    }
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
