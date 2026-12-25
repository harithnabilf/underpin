import test from 'node:test';
import assert from 'node:assert/strict';
import { createTraffic, corruptRows } from '../site/src/traffic.js';
import { PGlite } from '../site/vendor/pglite/index.js';

const until = async (ok, ms = 5000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

async function smallDb() {
  const pg = await PGlite.create();
  await pg.exec(`create table public.products(id bigint primary key, name text not null, price text,
      updated_at timestamptz default now());
    insert into public.products(id, name, price) select g, 'item ' || g, '12.50' from generate_series(1, 20) g;`);
  const db = {
    isOpen: true,
    query: (sql, params) => pg.query(sql, params),
    tx: (list) => pg.transaction(async (t) => {
      const out = [];
      for (const s of list) out.push(await t.query(s.sql, s.params));
      return out;
    }),
  };
  return { pg, db };
}

test('traffic writes real rows, waits for the new columns and reports a dropped column', async (t) => {
  const { pg, db } = await smallDb();
  const traffic = createTraffic({ db, everyMs: 10 });
  t.after(async () => { traffic.stop(); await pg.close(); });
  traffic.setOld(true);
  traffic.setNew(true);
  traffic.start();

  await until(() => traffic.stats().old.ok >= 3);
  assert.deepEqual(traffic.stats().new, { ok: 0, failed: 0 });

  await pg.exec('alter table public.products add price_minor bigint, add price_currency text');
  await until(() => traffic.stats().new.ok >= 3);
  assert.equal(traffic.stats().old.failed, 0);

  db.isOpen = false;
  await until(() => traffic.stats().whileDbDown >= 2);
  db.isOpen = true;

  await pg.exec('alter table public.products drop column price');
  await until(() => traffic.stats().old.failed >= 1);
  assert.equal(traffic.stats().lastError.code, '42703');
  assert.ok(traffic.stats().maxGapMs > 0);
});

test('corruptRows damages exactly the rows it returns', async (t) => {
  const { pg, db } = await smallDb();
  t.after(() => pg.close());
  await pg.exec(`alter table public.products add price_minor bigint, add price_currency text;
    update public.products set price_minor = 1250, price_currency = 'MYR' where id > 5`);
  const ids = await corruptRows(db, 3);
  const { rows } = await pg.query('select id::int as id from public.products where price_minor <> 1250 order by id');
  assert.deepEqual(ids, [6, 7, 8]);
  assert.deepEqual(rows.map((r) => r.id), ids);
});
