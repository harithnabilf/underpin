/** Query, transaction and script calls shared by the Node and worker PGlite adapters. */
const INT8 = 20;

const int8 = (text) => {
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : BigInt(text);
};

export const PG_OPTIONS = { parsers: { [INT8]: int8 } };

const shape = (r) => ({ rows: r.rows ?? [], affected: r.affectedRows ?? r.rows?.length ?? 0 });

export const ops = {
  async query(pg, { sql, params = [] }) {
    return shape(await pg.query(sql, params));
  },
  async tx(pg, { statements }) {
    return pg.transaction(async (t) => {
      const out = [];
      for (const s of statements) out.push(shape(await t.query(s.sql, s.params ?? [])));
      return out;
    });
  },
  async exec(pg, { sql }) {
    await pg.exec(sql);
    return null;
  },
};
