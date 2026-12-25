import pgModule from 'pg';
import { createAdapter } from './base.js';
import { DbGone } from './errors.js';

const INT8 = 20;
const types = {
  getTypeParser(oid, format) {
    if (oid === INT8) return (v) => (Number.isSafeInteger(Number(v)) ? Number(v) : BigInt(v));
    return pgModule.types.getTypeParser(oid, format);
  },
};
const shape = (r) => ({ rows: r.rows ?? [], affected: r.rowCount ?? 0 });

const isConnectionLoss = (e) => /^(08|57P0[123])/.test(e?.code ?? '')
  || ['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT'].includes(e?.code)
  || /connection (terminated|ended)|client has encountered a connection error/i.test(e?.message ?? '');

/** The same engine against an external Postgres server. A lost connection counts as a dead database until it can be reopened. */
export function openPg({ url, reopenEveryMs = 500, reopenTries = 120 }) {
  let closed = false;
  let reviving = false;
  const connect = async () => {
    const pool = new pgModule.Pool({ connectionString: url, max: 4, types });
    pool.on('error', () => {});
    await pool.query('select 1');
    const run = async (op, { sql, params, statements }) => {
      if (op === 'query') return shape(await pool.query(sql, params));
      if (op === 'exec') { await pool.query(sql); return null; }
      const client = await pool.connect();
      try {
        await client.query('begin');
        const out = [];
        for (const s of statements) out.push(shape(await client.query(s.sql, s.params ?? [])));
        await client.query('commit');
        return out;
      } catch (e) {
        await client.query('rollback').catch(() => {});
        throw e;
      } finally {
        client.release();
      }
    };
    const call = async (op, payload) => {
      try {
        return await run(op, payload);
      } catch (e) {
        if (!isConnectionLoss(e)) throw e;
        revive();
        throw new DbGone(e.message);
      }
    };
    return { call, kill: () => { pool.end().catch(() => {}); }, close: () => pool.end() };
  };

  const adapter = createAdapter({ kind: 'postgres', connect });
  const close = adapter.close;
  adapter.close = () => { closed = true; return close(); };

  async function revive() {
    if (reviving || closed) return;
    reviving = true;
    await adapter.kill();
    for (let i = 0; i < reopenTries && !closed && !adapter.isOpen; i += 1) {
      await new Promise((r) => setTimeout(r, reopenEveryMs));
      await adapter.open().catch(() => {});
    }
    reviving = false;
  }
  return adapter;
}
