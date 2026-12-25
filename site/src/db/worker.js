import { PGlite } from '../../vendor/pglite/index.js';
import { ops, PG_OPTIONS } from './ops.js';

/** Postgres lives in this worker, so terminating the worker really kills the database process. */
let ready;

self.onmessage = async ({ data }) => {
  const { id, op, payload } = data;
  try {
    if (op === 'open') {
      ready ??= PGlite.create(payload.storage, PG_OPTIONS);
      await ready;
      self.postMessage({ id, ok: true, value: null });
      return;
    }
    const pg = await ready;
    if (op === 'close') {
      await pg.close();
      self.postMessage({ id, ok: true, value: null });
      return;
    }
    self.postMessage({ id, ok: true, value: await ops[op](pg, payload) });
  } catch (e) {
    self.postMessage({ id, ok: false, error: { message: e.message, code: e.code, detail: e.detail } });
  }
};
