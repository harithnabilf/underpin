import { DbGone } from './errors.js';

/**
 * Shared adapter behaviour: one open at a time, calls made while opening wait,
 * and a kill rejects everything in flight.
 * `connect()` returns `{ call(op, payload), kill(), close() }`.
 */
export function createAdapter({ kind, connect }) {
  let link = null;
  let opening = null;
  let generation = 0;
  let pending = new Set();

  const adapter = {
    kind,
    onState: null,
    get isOpen() { return link !== null; },

    open() {
      if (link) return Promise.resolve();
      if (opening) return opening;
      const mine = ++generation;
      adapter.onState?.('opening');
      const attempt = (async () => {
        const next = await connect();
        if (mine !== generation) {
          next.kill();
          throw new DbGone('Killed while opening');
        }
        link = next;
        adapter.onState?.('open');
      })().finally(() => { if (opening === attempt) opening = null; });
      opening = attempt;
      return attempt;
    },

    query: (sql, params = []) => send('query', { sql, params }),
    tx: (statements) => send('tx', { statements }),
    exec: (sql) => send('exec', { sql }),

    async kill() {
      generation++;
      const dead = link;
      link = null;
      opening = null;
      const waiting = pending;
      pending = new Set();
      dead?.kill();
      for (const reject of waiting) reject(new DbGone());
      adapter.onState?.('dead');
    },

    async close() {
      const old = link;
      link = null;
      generation++;
      if (old) await old.close();
      adapter.onState?.('dead');
    },
  };

  async function send(op, payload) {
    if (!link && opening) await opening.catch(() => {});
    if (!link) throw new DbGone();
    const current = link;
    let reject;
    const gone = new Promise((_, no) => { reject = no; });
    gone.catch(() => {});
    pending.add(reject);
    try {
      return await Promise.race([current.call(op, payload), gone]);
    } finally {
      pending.delete(reject);
    }
  }

  return adapter;
}
