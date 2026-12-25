/** Regression tests for defects that the independent reviews reproduced. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { openNodeDb } from '../site/src/db/node.js';
import { bootstrapSql, seedSql } from '../site/src/db/schema.js';
import { createTrace } from '../site/src/core/trace.js';
import { createFaults } from '../site/src/core/faults.js';
import { createRules } from '../site/src/model/rules.js';
import { createRun } from '../site/src/orchestrator.js';

const rules = createRules();
async function setup({ model = rules, prepare = '', options = {} } = {}) {
  const db = openNodeDb();
  await db.open();
  await db.exec(bootstrapSql());
  await db.exec(seedSql(1500));
  if (prepare) await db.exec(prepare);
  const trace = createTrace({});
  const faults = createFaults({ trace });
  const make = () => createRun({
    db, model, fallback: rules, trace, faults, runId: 'r', goal: 'test',
    options: { batchSize: 500, quietMs: 0, sampleLimit: 300, autoAnswers: { ambiguous: 'thousands', contract: true }, ...options },
  });
  return { db, trace, make, one: async (sql) => (await db.query(sql)).rows[0] };
}
/** Follows the rules but lets a test change the answers of a pretend live model. */
const twisted = (change) => ({ name: 'live', label: 'fake live', live: true, async decide(a) { return change(await rules.decide(a), a); } });
const until = async (fn) => { while (!fn()) await new Promise((r) => setTimeout(r, 10)); };

test('the new app cannot store a price the old column cannot hold, so nothing is lost later', async () => {
  const { db, make, one } = await setup({ options: { autoAnswers: { ambiguous: 'thousands' } } });
  const run = make();
  const going = run.start();
  await until(() => run.snapshot().gate?.name === 'contract');
  const before = await one('select price, price_minor, price_currency from public.products where id = 10');
  for (const [minor, currency] of [[500, "'EUR'"], [-500, "'MYR'"], [1999, 'null'], ['null', "'MYR'"]]) {
    await assert.rejects(db.query(`update public.products set price_minor = ${minor}, price_currency = ${currency} where id = 10`), { code: 'UP002' });
  }
  assert.deepEqual(await one('select price, price_minor, price_currency from public.products where id = 10'), before);
  await assert.rejects(db.query("insert into public.products(id, name, price, price_minor, price_currency) values (9001, 'x', '1.00', 999, 'MYR')"), { code: 'UP002' });
  run.approve(run.snapshot().gate.card.hash);
  assert.equal((await going).status, 'done');
  await db.close();
});

test('an old app that rewrites the same price still counts as an old writer', async () => {
  const { db, make, one } = await setup({ options: { autoAnswers: { ambiguous: 'thousands' } } });
  const run = make();
  const going = run.start();
  await until(() => run.snapshot().gate?.name === 'contract');
  await db.query('update public.products set price = price where id = 7');
  await db.query("update public.products set name = 'renamed' where id = 8");
  await db.query("update public.products set price_minor = 777, price_currency = 'MYR' where id = 9");
  assert.deepEqual(await one('select count(*)::int as n, min(id) as id from underpin.old_writes'), { n: 1, id: 7 });
  await run.stop();
  await going;
  await db.close();
});

test('a price column with attachments the drop would lose is refused before anything changes', async () => {
  const { db, make, one } = await setup({ prepare: "alter table public.products alter column price set default '0.00'; create index pidx on public.products(price); create view v as select price from public.products;" });
  const end = await make().start();
  assert.equal(end.status, 'failed');
  assert.match(end.error, /default value .*index public.pidx.*view v/);
  assert.equal((await one("select count(*)::int as n from information_schema.columns where table_name = 'products' and column_name = 'price_minor'")).n, 0);
  await db.close();
});

test('an undone run stays undone, and a second undo removes the new columns', async () => {
  const { db, make, one } = await setup();
  const first = make();
  assert.equal((await first.start()).status, 'done');
  await first.undo();
  const again = await make().start();
  assert.equal(again.status, 'failed');
  assert.match(again.error, /undone.*Undo once more/);
  await make().undo();
  const cols = await one("select string_agg(column_name, ',' order by column_name) as c from information_schema.columns where table_schema = 'public' and table_name = 'products'");
  assert.equal(cols.c, 'id,name,price,updated_at');
  await db.close();
});

test('sparse ids cost no empty batches', async () => {
  const { db, make } = await setup({ prepare: 'update public.products set id = id * 1000000000 where id > 700' });
  const end = await make().start();
  assert.equal(end.status, 'done');
  assert.deepEqual(end.batches, { done: 3, total: 3 });
  await db.close();
});

test('a live planner cannot switch the currency, and the card shows how bare prices were read', async () => {
  const model = twisted((t, a) => (a.role === 'planner' && t.action === 'finish' ? { ...t, result: { ...t.result, defaultCurrency: 'USD' } } : t));
  const { db, trace, make } = await setup({ model });
  assert.equal((await make().start()).status, 'done');
  assert.ok(trace.events.some((e) => e.type === 'kernel.refuse' && e.code === 'CURRENCY'));
  const { card } = trace.events.findLast((e) => e.type === 'approval.request' && e.gate === 'contract');
  assert.equal(card.plan.defaultCurrency, 'MYR');
  assert.ok(card.bareRows > 0 && card.currencies.some((c) => c.currency === 'MYR'));
  await db.close();
});

test('hiding ordinary transforms in askHuman does not quarantine them', async () => {
  const model = twisted((t, a) => {
    if (t.action !== 'finish') return t;
    if (a.role === 'planner') return { ...t, result: { ...t.result, transforms: ['code_prefix'], askHuman: ['point_decimal', 'code_suffix', 'comma_decimal', 'zero_word', 'grouped_integer'] } };
    if (a.role === 'reviewer') return { ...t, result: { ...t.result, verdict: 'approve' } };
    return t;
  });
  const { db, make, one } = await setup({ model });
  assert.equal((await make().start()).status, 'done');
  assert.ok((await one('select count(*)::int as n from public.products where price_minor is null')).n < 20);
  await db.close();
});

test('a wrong survey answer is asked again and then handed to the rules, not saved', async () => {
  const model = twisted((t, a) => (a.role === 'surveyor' && t.action === 'finish' ? { ...t, result: { ...t.result, column: 'name' } } : t));
  const { db, trace, make } = await setup({ model });
  assert.equal((await make().start()).status, 'done');
  assert.ok(trace.events.some((e) => e.type === 'model.fallback' && e.agent === 'surveyor'));
  await db.close();
});

test('a planner that never improves is replaced by the rules after four rounds', async () => {
  const model = twisted((t, a) => (a.role === 'planner' && t.action === 'finish' ? { ...t, result: { ...t.result, transforms: ['code_prefix'], askHuman: [] } } : t));
  const { db, trace, make } = await setup({ model });
  assert.equal((await make().start()).status, 'done');
  assert.ok(trace.events.some((e) => e.type === 'model.fallback' && e.agent === 'planner'));
  await db.close();
});

/** Loses the reply of the first transaction that matches, after it has committed, and kills the database with it. */
function dropReply(db, pattern) {
  let armed = true;
  const tx = db.tx;
  db.tx = async (statements) => {
    const out = await tx(statements);
    if (armed && statements.some((s) => pattern.test(s.sql))) {
      armed = false;
      throw Object.assign(new Error('gone'), { code: 'DB_GONE' });
    }
    return out;
  };
}

test('a kill while saving an approval cannot let it approve a later card', async () => {
  const { db, trace, make } = await setup({ options: { autoAnswers: { ambiguous: 'thousands' } } });
  const run = make();
  const going = run.start();
  await until(() => run.snapshot().gate?.name === 'contract');
  dropReply(db, /insert into underpin\.approvals/);
  await db.tx([{ sql: "select set_config('underpin.quiet', 'on', true)" }, { sql: 'update public.products set price_minor = 1 where id in (3, 4)' }]);
  run.approve(run.snapshot().gate.card.hash);
  await until(() => trace.events.filter((e) => e.type === 'approval.request' && e.gate === 'contract').length === 2);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(run.snapshot().gate?.name, 'contract', 'the person is asked again');
  assert.ok(trace.events.some((e) => e.type === 'kernel.refuse' && e.code === 'DRIFT'));
  run.approve(run.snapshot().gate.card.hash);
  assert.equal((await going).status, 'done');
  await db.close();
});

test('an undo survives a lost reply, and an impossible undo leaves the run as it was', async () => {
  const { db, trace, make } = await setup();
  const run = make();
  await assert.rejects(run.undo(), /relation|Nothing has been changed/);
  assert.equal(run.snapshot().status, 'idle');
  await run.start();
  dropReply(db, /add column price text/);
  await run.undo();
  assert.equal(run.snapshot().status, 'idle');
  assert.ok(trace.events.some((e) => e.type === 'tool.adopted' && /undo/.test(e.key)));
  await db.close();
});

test('a start during a stop runs after it', async () => {
  const { db, make } = await setup({ options: { batchDelayMs: 20 } });
  const run = make();
  run.start();
  await until(() => run.snapshot().batches.done >= 1);
  run.stop();
  assert.equal((await run.start()).status, 'done');
  await db.close();
});

test('an undo that would write a wrong old price is refused and changes nothing', async () => {
  const { db, make, one } = await setup();
  const run = make();
  await run.start();
  await db.exec("update public.products set price_minor = -1250 where id = 6; update public.products set price_minor = 5000, price_currency = 'KRW' where id = 5");
  await assert.rejects(run.undo(), /UNSUPPORTED_PRICE.*5, 6/);
  assert.equal(run.snapshot().status, 'done');
  assert.equal((await one("select count(*)::int as n from information_schema.columns where table_name = 'products' and table_schema = 'public' and column_name = 'price'")).n, 0);
  await db.close();
});

test('policies and look-alike triggers on the old column are found before the run starts', async () => {
  const { db, make } = await setup({ prepare: `create policy pp on public.products using (price is not null);
    create function audit() returns trigger language plpgsql as 'begin return new; end';
    create trigger products_price_audit after update of price on public.products for each row execute function audit();` });
  const end = await make().start();
  assert.equal(end.status, 'failed');
  assert.match(end.error, /policy pp.*trigger products_price_audit/);
  await db.close();
});

test('an identity key can be rehearsed and migrated', async () => {
  const { db, make } = await setup({ prepare: 'alter table public.products alter column id add generated always as identity (start with 5000)' });
  assert.equal((await make().start()).status, 'done');
  await db.close();
});

test('the last request wins: start, stop, start, stop ends stopped', async () => {
  const { db, make } = await setup({ options: { batchSize: 100, batchDelayMs: 20 } });
  const run = make();
  run.start();
  await until(() => run.snapshot().batches.done >= 1);
  run.stop();
  run.start();
  await run.stop();
  const { done } = run.snapshot().batches;
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(run.snapshot().status, 'idle');
  assert.equal(run.snapshot().batches.done, done);
  const [undone, started] = await Promise.all([run.undo(), run.start()]);
  assert.equal(undone.key, 'rollback:expand');
  assert.match(started.error, /undone/);
  await db.close();
});

test('a new-app write that lands the moment the columns appear is not overwritten by the backfill', async () => {
  const { db, trace, make, one } = await setup();
  const tx = db.tx;
  db.tx = async (statements) => {
    const out = await tx(statements);
    if (statements.some((s) => /alter table public\.products add column price_minor/.test(s.sql))) {
      await db.query("update public.products set price_minor = 4242, price_currency = 'MYR' where id = 900");
    }
    return out;
  };
  assert.equal((await make().start()).status, 'done');
  assert.ok(trace.events.some((e) => e.type === 'run.done'));
  assert.deepEqual(await one('select price_minor, price_currency from public.products where id = 900'), { price_minor: 4242, price_currency: 'MYR' });
  await db.close();
});
