import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openNodeDb } from '../site/src/db/node.js';
import { seedSql } from '../site/src/db/schema.js';
import { createRun } from '../site/src/orchestrator.js';
import { createRules } from '../site/src/model/rules.js';
import { createTrace } from '../site/src/core/trace.js';
import { createFaults } from '../site/src/core/faults.js';
import { createRuntime } from '../site/src/core/runtime.js';
import { TOOLS } from '../site/src/tools/registry.js';
import { ROLES } from '../site/src/agents/roles.js';

const ROWS = 1500;
const FAST = { baseMs: 5, breakerMs: 50 };
const AUTO = { ambiguous: 'thousands', contract: true };

async function database(t, seed = seedSql(ROWS)) {
  const db = await openNodeDb({});
  await db.open();
  t.after(() => db.close());
  await db.exec(seed);
  return db;
}

const tableOf = (values) => `create table public.products (id bigint primary key, name text not null, price text, updated_at timestamptz default now());
  insert into public.products (id, name, price) select i, 'item ' || i, (array[${values.map((v) => `'${v}'`).join(',')}])[1 + (i % ${values.length})] from generate_series(1, 120) i;`;

/** Counts real decisions, so a resume that asks again is visible. */
function countingRules() {
  const rules = createRules();
  const model = { ...rules, calls: 0, decide(request) { model.calls += 1; return rules.decide(request); } };
  return model;
}

function crew(db, { model = countingRules(), runId = 'r1', auto = AUTO, options = {} } = {}) {
  const trace = createTrace({});
  const faults = createFaults({ trace });
  const run = createRun({
    db, model, fallback: createRules(), trace, faults, runId, policy: FAST,
    options: { batchSize: 100, quietMs: 0, sampleLimit: 500, autoAnswers: auto, ...options },
  });
  const seen = (type) => trace.events.filter((e) => e.type === type);
  return { run, trace, faults, model, seen, phases: () => seen('run.phase').map((e) => e.phase) };
}

const settled = (run) => run.start().then((s) => { assert.equal(s.status, 'done', s.error ?? ''); return s; });

async function until(cond, what, ms = 20000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const columns = async (db) => (await db.query(
  "select column_name as c from information_schema.columns where table_schema = 'public' and table_name = 'products'")).rows.map((r) => r.c);

test('a full run goes from survey to done with one rejected plan on the way', async (t) => {
  const db = await database(t);
  const { run, phases, seen } = crew(db);
  const end = await settled(run);
  assert.deepEqual(phases(), ['survey', 'plan', 'review', 'plan', 'review', 'ask', 'rehearse', 'expand', 'backfill', 'verify', 'constrain', 'approve', 'contract', 'done']);
  assert.deepEqual(seen('agent.finish').filter((e) => e.agent === 'reviewer').map((e) => e.result.verdict), ['reject', 'approve']);
  assert.ok(!seen('agent.finish').find((e) => e.agent === 'planner').result.transforms.includes('comma_decimal'), 'the survey should not have seen comma decimals');
  assert.ok(end.plan.transforms.includes('comma_decimal'));
  assert.ok(end.plan.transforms.includes('grouped_integer'), 'the person chose thousands');
  assert.equal(end.rehearsal.oldDigestBefore, end.rehearsal.oldDigestAfterUndo);
  assert.equal(end.verify.drift, 0);
  assert.deepEqual(end.batches, { done: 15, total: 15 });
  const cols = await columns(db);
  assert.ok(!cols.includes('price') && cols.includes('price_minor'));
  const { rows: [a] } = await db.query('select count(*)::int as c from underpin.archive');
  assert.equal(a.c, ROWS);
  const { rows } = await db.query("select 1 from pg_namespace where nspname = 'underpin_rehearsal'");
  assert.equal(rows.length, 0, 'the rehearsal copy is gone');

  await run.undo();
  assert.ok((await columns(db)).includes('price'));
  const { rows: [back] } = await db.query('select count(*)::int as c from public.products p join underpin.archive x on x.id = p.id where p.price is distinct from x.old_value');
  assert.equal(back.c, 0, 'undo restores the original text');
});

test('a new process finishes a run stopped mid backfill without repeating work or questions', async (t) => {
  const db = await database(t);
  const first = crew(db, { options: { batchDelayMs: 20 } });
  const going = first.run.start();
  await until(() => first.run.snapshot().batches.done >= 4, 'four batches');
  await first.run.stop();
  await going;
  const before = (await db.query('select step_key, epoch from underpin.ledger')).rows;
  const batches = before.filter((r) => r.step_key.startsWith('backfill:')).length;
  assert.ok(batches >= 4 && batches < 15, `${batches} batches before the stop`);

  const second = crew(db);
  await settled(second.run);
  assert.equal(second.model.calls, 2, 'only the verifier still had to decide');
  assert.equal(second.seen('run.resume').length, 1);
  assert.equal(second.seen('kernel.reconcile')[0].committed, before.length);
  const { rows } = await db.query("select step_key, epoch from underpin.ledger where step_key like 'backfill:%'");
  assert.equal(rows.length, 15);
  assert.equal(rows.filter((r) => r.epoch === 1).length, batches);
  assert.equal(second.seen('tool.fail').length, 0);
});

test('a backfill whose answer is lost is adopted from the ledger, not repeated', async (t) => {
  const db = await database(t);
  const { run, faults, seen } = crew(db);
  let armed = false;
  run.subscribe((s) => { if (!armed && s.phase === 'backfill' && s.batches.done === 2) { armed = true; faults.arm({ target: 'apply_op', kind: 'lost_ack' }); } });
  await settled(run);
  assert.equal(seen('fault.fired').length, 1);
  assert.deepEqual(seen('tool.adopted').map((e) => e.key), ['backfill:201-300']);
});

test('an injected error and a garbled answer are retried', async (t) => {
  const db = await database(t);
  const { run, faults, seen } = crew(db);
  faults.arm({ target: 'profile_column', kind: 'garbage' });
  faults.arm({ target: 'dry_run_plan', kind: 'error' });
  await settled(run);
  assert.equal(seen('tool.retry').length, 2);
});

test('rows corrupted before approval are refused, repaired and approved again', async (t) => {
  const db = await database(t);
  const { run, seen } = crew(db, { auto: { ambiguous: 'thousands' } });
  const going = settled(run);
  await until(() => run.snapshot().gate?.name === 'contract', 'the first approval request');
  await db.tx([
    { sql: "select set_config('underpin.quiet', 'on', true)", params: [] },
    { sql: 'update public.products set price_minor = price_minor + 1 where id in (3, 4, 5) and price_minor is not null', params: [] },
  ]);
  assert.throws(() => run.approve('not the hash'));
  run.approve(run.snapshot().gate.card.hash);
  await until(() => seen('approval.request').filter((e) => e.gate === 'contract').length === 2, 'a second approval request');
  assert.equal(seen('kernel.refuse')[0].code, 'DRIFT');
  assert.equal(seen('approval.void').length, 1);
  assert.ok((await columns(db)).includes('price'), 'nothing was dropped');
  assert.ok((await db.query("select 1 from underpin.ledger where step_key like 'repair:%'")).rows.length === 1);
  run.approve(run.snapshot().gate.card.hash);
  await going;
});

test('a schema change after approval voids it', async (t) => {
  const db = await database(t);
  const { run, seen } = crew(db, { auto: { ambiguous: 'thousands' }, options: { quietMs: 1500 } });
  const going = settled(run);
  await until(() => run.snapshot().gate?.name === 'contract', 'the approval request');
  const first = run.snapshot().gate.card.hash;
  // A live old writer keeps the approved change waiting, which leaves room for someone to alter the table.
  await db.query("update public.products set price = 'RM 9.90' where id = 7");
  run.approve(first);
  await until(() => seen('kernel.refuse').some((e) => e.code === 'OLD_APP_ACTIVE'), 'the refusal');
  assert.equal(seen('approval.void').length, 0, 'waiting for quiet keeps the approval');
  await db.exec('alter table public.products add column colour text');
  await until(() => run.snapshot().gate?.name === 'contract', 'a new approval request');
  assert.equal(seen('approval.void').length, 1);
  assert.notEqual(run.snapshot().gate.card.hash, first);
  run.approve(run.snapshot().gate.card.hash);
  await going;
});

test('a planner that asks for apply_op is denied', async (t) => {
  const db = await database(t);
  const trace = createTrace({});
  const runtime = createRuntime({ db, trace, faults: createFaults({ trace }), tools: TOOLS, roles: ROLES, policy: FAST });
  await assert.rejects(runtime.call('planner', 'apply_op', { op: { type: 'add_columns' } }, { db, runId: 'x', epoch: 1 }), { code: 'DENIED' });

  const rules = createRules();
  const rogue = { name: 'rogue', label: 'Test model', live: true, decide: (r) => (r.role === 'planner' ? { thought: 'Skip the queue.', action: 'tool', tool: 'apply_op', args: { op: { type: 'add_columns' } } } : rules.decide(r)) };
  const c = crew(db, { model: rogue });
  await settled(c.run);
  assert.ok(c.seen('tool.denied').every((e) => e.agent === 'planner' && e.tool === 'apply_op'));
  assert.ok(c.seen('tool.denied').length > 0 && c.seen('model.fallback').length > 0);
});

test('a database killed mid backfill is waited for, then the same run carries on', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'underpin-'));
  const db = await openNodeDb({ dir });
  await db.open();
  t.after(async () => { await db.close(); await rm(dir, { recursive: true, force: true }); });
  await db.exec(seedSql(ROWS));
  const { run, seen, model } = crew(db, { options: { batchDelayMs: 15 } });
  const going = settled(run);
  await until(() => run.snapshot().batches.done >= 3, 'three batches');
  const asked = model.calls;
  await db.kill();
  await until(() => seen('db.dead').length === 1, 'the run to notice');
  await db.open();
  const end = await going;
  assert.equal(end.epoch, 2);
  assert.equal(model.calls, asked + 2, 'only the verifier was asked after the kill');
  assert.ok(seen('kernel.reconcile')[0].committed >= 6);
  const { rows: [c] } = await db.query("select count(*)::int as c from underpin.ledger where step_key like 'backfill:%'");
  assert.equal(c.c, 15);
});

test('an older process is fenced out once another takes over', async (t) => {
  const db = await database(t);
  const old = crew(db, { options: { batchDelayMs: 40 } });
  const going = old.run.start();
  await until(() => old.run.snapshot().batches.done >= 2, 'two batches');
  await settled(crew(db).run);
  const end = await going;
  assert.equal(end.status, 'failed');
  assert.match(end.error, /Another process/);
});

test('the rules follow the data: a clean table is approved in round 1', async (t) => {
  const db = await database(t, tableOf(['12.50', '3.00', '1,299.00']));
  const { run, phases, seen } = crew(db);
  const end = await settled(run);
  assert.equal(end.rounds, 1);
  assert.ok(!phases().includes('ask'));
  assert.deepEqual([...end.plan.transforms].sort(), ['code_prefix', 'point_decimal']);
  assert.equal(seen('kernel.refuse').length, 0);
});

test('the rules follow the data: other shapes give another plan and currency', async (t) => {
  const db = await database(t, tableOf(['12,50', 'free', 'USD 4.99', 'call us']));
  const { run } = crew(db);
  const end = await settled(run);
  assert.equal(end.rounds, 1);
  assert.deepEqual([...end.plan.transforms].sort(), ['code_prefix', 'comma_decimal', 'zero_word']);
  assert.equal(end.plan.defaultCurrency, 'USD');
  assert.equal(end.verify.quarantined, 30);
});

test('quarantine leaves ambiguous rows without a price', async (t) => {
  const db = await database(t, tableOf(['12.50', '1,250']));
  const { run } = crew(db, { auto: { ambiguous: 'quarantine', contract: true } });
  const end = await settled(run);
  assert.ok(!end.plan.transforms.includes('grouped_integer'));
  assert.equal(end.verify.quarantined, 60);
});
