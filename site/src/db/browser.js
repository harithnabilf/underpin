import { createAdapter } from './base.js';
import { DbGone, dbError } from './errors.js';

/** Postgres in a Web Worker, stored in IndexedDB. PGlite flushes after every statement (strict durability). */
export function openBrowserDb({ name = 'underpin' } = {}) {
  const connect = async () => {
    const worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
    const calls = new Map();
    let nextId = 0;
    const failAll = (error) => {
      for (const { reject } of calls.values()) reject(error);
      calls.clear();
    };
    worker.onmessage = ({ data }) => {
      const call = calls.get(data.id);
      if (!call) return;
      calls.delete(data.id);
      if (data.ok) call.resolve(data.value);
      else call.reject(dbError(data.error));
    };
    worker.onerror = (e) => failAll(new DbGone(e.message || 'The database worker crashed'));
    const call = (op, payload) => new Promise((resolve, reject) => {
      const id = ++nextId;
      calls.set(id, { resolve, reject });
      worker.postMessage({ id, op, payload });
    });
    const kill = () => {
      worker.terminate();
      failAll(new DbGone());
    };
    await call('open', { storage: `idb://${name}` });
    return { call, kill, async close() { await call('close').catch(() => {}); worker.terminate(); } };
  };

  const adapter = createAdapter({ kind: 'pglite-worker', connect });
  /** Deletes the stored database. */
  adapter.wipe = async () => {
    await adapter.close();
    await new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase(`/pglite/${name}`);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('Another tab still has the database open'));
    });
  };
  return adapter;
}
