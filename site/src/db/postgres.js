import pgModule from 'pg';
import { createAdapter } from './base.js';

const INT8 = 20;
const types = {
  getTypeParser(oid, format) {
    if (oid === INT8) return (v) => (Number.isSafeInteger(Number(v)) ? Number(v) : BigInt(v));
    return pgModule.types.getTypeParser(oid, format);
  },
};
const shape = (r) => ({ rows: r.rows ?? [], affected: r.rowCount ?? 0 });

/** The same engine against an external Postgres server. */
export function openPg({ url }) {
  const connect = async () => {
    const pool = new pgModule.Pool({ connectionString: url, max: 4, types });
    pool.on('error', () => {});
    await pool.query('select 1');
    const call = async (op, { sql, params, statements }) => {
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
    return { call, kill: () => { pool.end().catch(() => {}); }, close: () => pool.end() };
  };
  return createAdapter({ kind: 'postgres', connect });
}
