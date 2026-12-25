import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openNodeDb } from '../site/src/db/node.js';
import { bootstrapSql, seedSql, resetSql } from '../site/src/db/schema.js';
import { TRANSFORMS, candidatesFor, parseFnSql, shapeOf, shapeSql } from '../site/src/tools/transforms.js';
import { compileOp, driftSql, stateStringSql, readRowStates, schemaFingerprint, opHash, OP_TYPES } from '../site/src/tools/compile.js';

const N = 600;
const plan = { transforms: ['point_decimal', 'code_prefix', 'code_suffix', 'comma_decimal', 'zero_word', 'grouped_integer'], defaultCurrency: 'MYR', batchSize: 200 };
const ctx = { runId: 'r1', epoch: 1, schema: 'public', table: 'products', plan };
const REFUSED = (code) => (err) => err.code === 'UP001' && err.message.startsWith(`${code}:`);

let db;
before(async () => { db = await openNodeDb({}); await db.open(); });
after(async () => { await db.close(); });

const apply = (op, c = ctx) => db.tx(compileOp(op, c).statements);
const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const pair = async (id) => one('select price, price_minor::int as minor, price_currency as cur from public.products where id = $1', [id]);

async function fresh(rows = N) {
  await db.exec(resetSql() + bootstrapSql() + seedSql(rows));
  await db.query("insert into underpin.runs (run_id, epoch) values ('r1', 1)");
}
async function expand() {
  for (const type of ['add_columns', 'create_parse_functions', 'create_sync_trigger']) await apply({ type });
}
async function backfill(rows = N) {
  for (let from = 1; from <= rows; from += 200) await apply({ type: 'backfill_batch', from, to: Math.min(rows, from + 199) });
}
async function ready() {
  await fresh(); await expand(); await backfill();
  await apply({ type: 'add_pair_check' });
  await apply({ type: 'validate_pair_check' });
}
const approve = (hash) => db.query("insert into underpin.approvals (run_id, gate, hash, approved_at, expires_at) values ('r1', 'contract', $1, now(), now() + interval '10 minutes')", [hash]);
const oldText = async () => (await db.query('select id::int, price from public.products order by id')).rows;
const everything = async () => ({
  rows: (await db.query('select * from public.products order by id')).rows,
  print: await schemaFingerprint(db, ctx),
  ledger: (await db.query('select step_key from underpin.ledger order by 1')).rows,
  archived: await one('select count(*)::int as n from underpin.archive'),
  used: (await db.query('select used_at from underpin.approvals')).rows,
});

test('every transform parses its examples and nothing else', async () => {
  await db.exec(`drop schema if exists t cascade; create schema t; ${parseFnSql('t', Object.keys(TRANSFORMS), 'MYR')}`);
  const cases = [
    ['12.50', 1250, 'MYR'], ['12', 1200, 'MYR'], [' 1,299.00 ', 129900, 'MYR'], ['12.5', 1250, 'MYR'],
    ['RM 12.50', 1250, 'MYR'], ['MYR 1,299.00', 129900, 'MYR'], ['USD 4.99', 499, 'USD'], ['JPY 500', 500, 'JPY'], ['JPY 500.50', null, null],
    ['12.50 MYR', 1250, 'MYR'], ['8.00 SGD', 800, 'SGD'], ['500 JPY', 500, 'JPY'],
    ['12,50', 1250, 'MYR'], ['1.299,00', 129900, 'MYR'], ['free', 0, 'MYR'], ['FOC', 0, 'MYR'], ['Percuma', 0, 'MYR'],
    ['1,250', 125000, 'MYR'], ['N/A', null, null], ['', null, null], ['call us', null, null], ['-5.00', null, null], ['12.500', null, null], [null, null, null],
  ];
  for (const [text, minor, cur] of cases) {
    assert.deepEqual(await one('select t.parse_minor($1)::int as minor, t.parse_currency($1) as cur', [text]), { minor, cur }, String(text));
    assert.equal(candidatesFor(text).length, minor === null ? 0 : 1, String(text));
    assert.equal((await one(`select ${shapeSql('v')} as s from (select $1::text as v) x`, [text])).s, shapeOf(text));
  }
  assert.deepEqual(['12,50', '1,250', 'RM 12.50', 'free', ''].map(shapeOf), ['9,99', '9,999', 'RM 9.99', 'free', '(empty)']);
  await db.exec(parseFnSql('t', Object.keys(TRANSFORMS), 'JPY'));
  assert.deepEqual(await one("select t.parse_minor('12.50') as minor, t.parse_currency('12.50') as cur"), { minor: null, cur: null });
  assert.equal((await one("select t.parse_minor('500')::int as minor")).minor, 500);
});

test('the 20,000 row seed hides the rare shapes from the first 2,000 ids', async () => {
  await fresh(20000);
  const shapes = (where) => db.query(`select price from public.products where ${where}`).then(({ rows }) => {
    const seen = {};
    for (const { price } of rows) { const k = candidatesFor(price)[0] ?? 'none'; seen[k] = (seen[k] ?? 0) + 1; }
    return seen;
  });
  assert.deepEqual(Object.keys(await shapes('id <= 2000')).sort(), ['code_prefix', 'code_suffix', 'point_decimal']);
  const all = await shapes('true');
  assert.equal(all.grouped_integer, 16);
  for (const [name, low, high] of [['comma_decimal', 300, 500], ['zero_word', 70, 130], ['none', 45, 75]]) {
    assert.ok(all[name] >= low && all[name] <= high, `${name}: ${all[name]}`);
  }
});

test('backfill fills the pair in batches and leaves the old text alone', async () => {
  await fresh();
  const old = await oldText();
  assert.equal(await readRowStates(db, ctx), '0'.repeat(N));
  await expand();
  assert.equal(await readRowStates(db, ctx), '0'.repeat(N));
  await apply({ type: 'backfill_batch', from: 1, to: 200 });
  assert.match(await readRowStates(db, ctx), /^1{200}0{400}$/);
  await apply({ type: 'backfill_batch', from: 201, to: 400 });
  await apply({ type: 'backfill_batch', from: 401, to: 600 });
  assert.deepEqual(await oldText(), old);
  assert.equal((await db.query(driftSql(ctx))).rows.length, 0);
  assert.match(await readRowStates(db, ctx), /^(?=.*q)[1q]{600}$/);
  assert.equal((await one('select count(*)::int as n from underpin.old_writes')).n, 0);
  const row = await one("select affected, op_hash, detail from underpin.ledger where step_key = 'backfill:1-200'");
  assert.equal(row.affected, 200);
  assert.deepEqual(row.detail, { from: 1, to: 200 });
  assert.equal(row.op_hash, await opHash({ type: 'backfill_batch', from: 1, to: 200 }, ctx));
});

test('the trigger syncs both ways, including yen', async () => {
  await fresh(); await expand(); await backfill();
  await db.query("update public.products set price = 'USD 7.05' where id = 1");
  assert.deepEqual(await pair(1), { price: 'USD 7.05', minor: 705, cur: 'USD' });
  await db.query("insert into public.products (id, name, price) values (9001, 'x', 'JPY 500')");
  assert.deepEqual(await pair(9001), { price: 'JPY 500', minor: 500, cur: 'JPY' });
  assert.equal((await one('select count(*)::int as n from underpin.old_writes')).n, 2);
  for (const [minor, cur, price] of [[1234, 'JPY', 'JPY 1234'], [5, 'MYR', 'MYR 0.05'], [129900, 'SGD', 'SGD 1299.00'], [null, null, null]]) {
    await db.query('update public.products set price_minor = $1, price_currency = $2 where id = 2', [minor, cur]);
    assert.deepEqual(await pair(2), { price, minor, cur });
  }
  await db.query("insert into public.products (id, name, price_minor, price_currency) values (9002, 'y', 800, 'JPY')");
  assert.equal((await pair(9002)).price, 'JPY 800');
  assert.equal((await db.query(driftSql(ctx))).rows.length, 0);
  assert.equal((await one('select count(*)::int as n from underpin.old_writes')).n, 2);
});

test('a repeated DDL step fails without the ledger', async () => {
  await fresh(); await expand();
  await db.query('delete from underpin.ledger');
  await assert.rejects(apply({ type: 'add_columns' }), { code: '42701' });
  await assert.rejects(apply({ type: 'create_sync_trigger' }), { code: '42710' });
  assert.equal((await one('select count(*)::int as n from underpin.ledger')).n, 0);
});

test('a stale epoch is fenced off and changes nothing', async () => {
  await fresh();
  await db.query('update underpin.runs set epoch = 2');
  const before = await everything();
  await assert.rejects(apply({ type: 'add_columns' }), REFUSED('FENCED'));
  assert.deepEqual(await everything(), before);
});

test('contract refuses on missing approval, drift and a live old app', async () => {
  await ready();
  const op = { type: 'contract', approvalHash: 'h1', quietMs: 5000 };
  const refuses = async (code) => {
    const before = await everything();
    await assert.rejects(apply(op), REFUSED(code));
    assert.deepEqual(await everything(), before);
  };
  await refuses('APPROVAL');
  await approve('another');
  await refuses('APPROVAL');
  await approve('h1');
  await db.tx([{ sql: "select set_config('underpin.quiet', 'on', true)" }, { sql: 'update public.products set price_minor = price_minor + 1 where id in (3, 4)' }]);
  await refuses('DRIFT');
  await assert.rejects(apply(op), /DRIFT: rows disagree: 3, 4/);
  assert.equal((await readRowStates(db, ctx, 1, 5)), '11xx1');
  await apply({ type: 'repair_rows', ids: [3, 4], round: 1 });
  await db.query("update public.products set price = '9.90' where id = 5");
  await refuses('OLD_APP_ACTIVE');
  await db.query("update underpin.old_writes set at = at - interval '1 minute'");
  await apply(op);
  assert.match(await readRowStates(db, ctx), /^[1q]{600}$/);
});

test('undo restores the old text byte for byte', async () => {
  await ready();
  const old = await oldText();
  await approve('h1');
  await apply({ type: 'contract', approvalHash: 'h1', quietMs: 5000 });
  await assert.rejects(db.query('select price from public.products'), { code: '42703' });
  await assert.rejects(apply({ type: 'rollback_expand' }), REFUSED('NO_OLD_COLUMN'));
  await db.query("update public.products set price_minor = 4200, price_currency = 'JPY' where id = 7");
  await db.query("insert into public.products (id, name, price_minor, price_currency) values (9003, 'z', 150, 'USD')");
  await apply({ type: 'undo_contract' });
  const restored = await oldText();
  assert.deepEqual(restored.filter((r) => r.id !== 7 && r.id !== 9003), old.filter((r) => r.id !== 7));
  assert.equal((await pair(7)).price, 'JPY 4200');
  assert.equal((await pair(9003)).price, 'USD 1.50');
  assert.equal((await db.query(driftSql(ctx))).rows.length, 0);
  await db.query("update public.products set price = '1.00' where id = 8");
  assert.equal((await pair(8)).minor, 100);
  await apply({ type: 'rollback_expand' });
  assert.equal(await readRowStates(db, ctx, 1, 10), '0'.repeat(10));
});

test('the same operations run on a rehearsal clone without touching the ledger', async () => {
  await fresh();
  await db.exec('create schema underpin_rehearsal; create table underpin_rehearsal.products (like public.products including all); insert into underpin_rehearsal.products select * from public.products;');
  const c = { ...ctx, schema: 'underpin_rehearsal' };
  const before = await everything();
  const ops = [{ type: 'add_columns' }, { type: 'create_parse_functions' }, { type: 'create_sync_trigger' }, { type: 'backfill_batch', from: 1, to: N },
    { type: 'add_pair_check' }, { type: 'validate_pair_check' }, { type: 'contract', approvalHash: 'none', quietMs: 0 }, { type: 'undo_contract' }];
  for (const op of ops) await apply(op, c);
  const diff = await db.query('select id from public.products p join underpin_rehearsal.products r using (id) where p.price is distinct from r.price');
  assert.equal(diff.rows.length, 0);
  assert.equal((await db.query(driftSql(c))).rows.length, 0);
  await apply({ type: 'rollback_expand' }, c);
  assert.deepEqual(await everything(), before);
});

test('operations outside the closed set are refused before any SQL exists', () => {
  assert.equal(OP_TYPES.length, 10);
  const bad = [
    [{ type: 'drop_table' }], [{ type: 'constructor' }], [{ type: 'add_columns', sql: 'x' }], [{ type: 'backfill_batch', from: 1, to: '9; drop' }],
    [{ type: 'backfill_batch', from: 9, to: 1 }], [{ type: 'add_columns' }, { ...ctx, table: 'products; drop' }], [{ type: 'add_columns' }, { ...ctx, schema: 'A' }],
    [{ type: 'create_parse_functions' }, { ...ctx, plan: { ...plan, transforms: ['guess'] } }],
  ];
  for (const [op, c = ctx] of bad) assert.throws(() => compileOp(op, c), { code: 'CONTRACT' }, JSON.stringify(op));
});

test('drift and state reads over 20,000 rows', async (t) => {
  await fresh(20000); await expand();
  await db.query('select 1');
  const timed = async (sql) => { const s = performance.now(); await db.query(sql); return performance.now() - s; };
  await apply({ type: 'backfill_batch', from: 1, to: 20000 });
  t.diagnostic(`driftSql ${(await timed(driftSql(ctx))).toFixed(0)} ms, stateStringSql ${(await timed(stateStringSql(ctx))).toFixed(0)} ms`);
  assert.match(await readRowStates(db, ctx), /^[1q]{20000}$/);
});
