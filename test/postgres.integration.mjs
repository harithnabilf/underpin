/**
 * Runs the engine against a real Postgres server with several connections.
 * Usage: PG_URL=postgres://postgres@localhost:5433/postgres node test/postgres.integration.mjs
 * Set PG_CRASH_CMD to a shell command that crashes and restarts the server; it runs once in the middle of the backfill.
 * It creates and drops public.products and the underpin schema, so point it at a throwaway database.
 */
import assert from 'node:assert/strict';
import { exec } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import pg from 'pg';
import { openPg } from '../site/src/db/postgres.js';
import { bootstrapSql, resetSql, seedSql } from '../site/src/db/schema.js';
import { createTrace } from '../site/src/core/trace.js';
import { createFaults } from '../site/src/core/faults.js';
import { createRules } from '../site/src/model/rules.js';
import { createRun } from '../site/src/orchestrator.js';

const url = process.env.PG_URL;
if (!url) {
  console.log('PG_URL is not set, skipping');
  process.exit(0);
}
const ROWS = Number(process.env.ROWS ?? 20000);
const db = openPg({ url });
await db.open();
const run = async (sql) => { for (const s of [].concat(sql)) await db.exec(typeof s === 'string' ? s : s.sql); };
await run(resetSql());
await run(bootstrapSql());
await run(seedSql(ROWS));

const version = (await db.query('show server_version')).rows[0].server_version;
const trace = createTrace({});
const faults = createFaults({ trace });
const rules = createRules();
const crew = createRun({
  db, model: rules, fallback: rules, trace, faults, runId: 'pg-1', goal: 'integration test',
  options: { batchSize: 500, batchDelayMs: 20, quietMs: 500, autoAnswers: { ambiguous: 'thousands', contract: true } },
});

// A second session holds a lock on the table, as a long report would, when the first DDL arrives.
const blocker = new pg.Client({ connectionString: url });
blocker.on('error', () => {});
await blocker.connect();
let released = 0;
let blockedAt = 0;
trace.subscribe((e) => {
  if (e.type === 'run.phase' && e.phase === 'expand' && !blockedAt) {
    blockedAt = Date.now();
    blocker.query('begin').then(() => blocker.query('lock table public.products in access share mode'));
    setTimeout(() => blocker.query('commit').then(() => { released = Date.now(); }), 3500);
  }
});

// Four sessions write through the old and new columns for the whole run.
const apps = { oldOk: 0, newOk: 0, failed: 0, failedWhileServerDown: 0, maxMs: 0, errors: {} };
const acknowledged = new Map();
let writing = true;
let oldApp = true;
let crashed = false;
crew.subscribe((snap) => {
  if (process.env.PG_CRASH_CMD && !crashed && snap.batches.done >= 15) {
    crashed = true;
    exec(process.env.PG_CRASH_CMD);
  }
});
const pool = new pg.Pool({ connectionString: url, max: 4, options: '-c lock_timeout=10000' });
const hasNew = async () => pool.query("select 1 from information_schema.columns where table_schema='public' and table_name='products' and column_name='price_minor'")
  .then((r) => r.rowCount > 0, () => false);
const writer = async (n) => {
  for (let i = 0; writing; i++) {
    // Each writer owns every fourth id, so the last value it was told was saved must still be there at the end.
    const id = 1 + n + 4 * ((i * 7919) % Math.floor(ROWS / 4));
    const useNew = n % 2 === 1;
    if (useNew ? !(await hasNew()) : !oldApp) { await new Promise((r) => setTimeout(r, 20)); continue; }
    const t = Date.now();
    try {
      const minor = useNew ? 100 + (i % 5000) : (1 + (i % 90)) * 100 + 50;
      if (useNew) await pool.query("update public.products set price_minor=$1, price_currency='MYR' where id=$2", [minor, id]);
      else await pool.query('update public.products set price=$1 where id=$2', [`RM ${1 + (i % 90)}.50`, id]);
      acknowledged.set(id, minor);
      apps[useNew ? 'newOk' : 'oldOk']++;
      apps.maxMs = Math.max(apps.maxMs, Date.now() - t);
    } catch (e) {
      // A write that failed on a lost connection may or may not have committed, so its row proves nothing.
      acknowledged.delete(id);
      const down = /^(08|57P0)|ECONN|EPIPE/.test(e.code ?? '') || /connection/i.test(e.message);
      apps[down ? 'failedWhileServerDown' : 'failed']++;
      if (down) await new Promise((r) => setTimeout(r, 50));
      apps.errors[e.code ?? e.message] = (apps.errors[e.code ?? e.message] ?? 0) + 1;
    }
  }
};
pool.on('error', () => {});
const writers = [0, 1, 2, 3].map(writer);
trace.subscribe((e) => { if (e.type === 'run.phase' && e.phase === 'approve') oldApp = false; });

const started = Date.now();
await crew.start();
writing = false;
await Promise.all(writers);

const lockTimeouts = trace.events.filter((e) => e.type === 'tool.fail' && /lock timeout|55P03/i.test(`${e.error} ${e.kind}`));
const cols = (await db.query("select column_name from information_schema.columns where table_schema='public' and table_name='products' order by 1")).rows.map((r) => r.column_name);
const final = new Map((await db.query('select id, price_minor, price_currency from public.products')).rows.map((r) => [r.id, r]));
const lost = [...acknowledged].filter(([id, minor]) => final.get(id)?.price_minor !== minor || final.get(id)?.price_currency !== 'MYR');
const [{ n: dup }] = (await db.query('select count(*)::int - count(distinct step_key)::int as n from underpin.ledger where run_id=$1', ['pg-1'])).rows;
const contractMs = trace.events.filter((e) => e.type === 'tool.ok' && e.tool === 'apply_op').at(-1)?.ms;
const result = {
  date: new Date().toISOString(), server: `PostgreSQL ${version}`, rows: ROWS, status: crew.snapshot().status,
  seconds: (Date.now() - started) / 1000, connections: 'engine pool plus 4 writers plus 1 blocker',
  serverCrashes: crashed ? 1 : 0, timesTheRunSawTheDatabaseGone: trace.events.filter((e) => e.type === 'db.dead').length, epochs: crew.snapshot().epoch,
  lockTimeoutsWhileBlocked: lockTimeouts.length, blockerHeldMs: released - blockedAt,
  writes: apps, rowsCheckedForLostWrites: acknowledged.size, lostWrites: lost.length, lastOperationMs: contractMs, ledgerDuplicates: dup, finalColumns: cols,
};
console.log(JSON.stringify(result, null, 2));
assert.equal(result.status, 'done');
assert.ok(!cols.includes('price') && cols.includes('price_minor'));
assert.ok(lockTimeouts.length >= 1, 'the held lock should make at least one DDL attempt time out');
assert.equal(dup, 0);
assert.ok(acknowledged.size > 1000);
assert.deepEqual(lost.slice(0, 5), []);
mkdirSync('docs/results', { recursive: true });
writeFileSync('docs/results/postgres.json', `${JSON.stringify(result, null, 2)}\n`);
await blocker.end().catch(() => {});
await pool.end();
await db.close();
process.exit(0);
