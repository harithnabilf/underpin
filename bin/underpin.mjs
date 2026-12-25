#!/usr/bin/env node
/**
 * Underpin on the command line. The same engine as the browser, on a data
 * directory (PGlite) or a Postgres server.
 */
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { bootstrapSql, seedSql } from '../site/src/db/schema.js';
import { createTrace } from '../site/src/core/trace.js';
import { createFaults } from '../site/src/core/faults.js';
import { TOOLS } from '../site/src/tools/registry.js';
import { createRules } from '../site/src/model/rules.js';
import { createRun } from '../site/src/orchestrator.js';

const USAGE = `Usage:
  underpin run    [--dir D] [--rows N] [--batch N] [--auto] [--json]
                  [--url postgres://...] [--live http://host/api/model] [--run ID]
  underpin status [--dir D | --url ...] [--run ID]
  underpin sql "select ..." [--dir D | --url ...]

Kill a run at any point and start the same command again: it resumes.
Test hooks: UNDERPIN_FAULTS='[{"target":"apply_op","kind":"lost_ack"}]'
            UNDERPIN_NO_RECONCILE=1 (switches the ledger lookup off)`;

const { values: flags, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    dir: { type: 'string', default: '.underpin-data' },
    url: { type: 'string' },
    rows: { type: 'string', default: '2000' },
    batch: { type: 'string', default: '500' },
    run: { type: 'string', default: 'run-1' },
    live: { type: 'string' },
    auto: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  },
});

function positiveInt(name) {
  const n = Number(flags[name]);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--${name} must be a whole number above 0`);
  return n;
}

async function openDb() {
  if (flags.url) {
    const { openPg } = await import('../site/src/db/postgres.js');
    const db = await openPg({ url: flags.url });
    await db.open();
    return db;
  }
  const { openNodeDb } = await import('../site/src/db/node.js');
  const db = await openNodeDb({ dir: flags.dir });
  await db.open();
  return db;
}

/** One transaction, so a kill during the seed leaves no half-filled table. */
async function ensureTable(db, rows) {
  const { rows: found } = await db.query("select to_regclass('public.products') is not null as ok");
  if (found[0].ok) return false;
  const seed = seedSql(rows);
  if (typeof seed === 'string') await db.exec(`begin;\n${seed}\n;commit;`);
  else await db.tx(seed.map((s) => (typeof s === 'string' ? { sql: s, params: [] } : s)));
  return true;
}

const clip = (v, n = 150) => {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s && s.length > n ? `${s.slice(0, n)}...` : s;
};

function line(e) {
  const { seq, t, type, ...rest } = e;
  const step = e.args?.op?.type ? ` ${e.args.op.type}` : '';
  const known = {
    'run.phase': () => `== ${e.phase} ==`,
    'agent.turn': () => `${e.agent} [${e.provider}] ${e.tool ?? e.action}: ${e.thought ?? ''}`,
    'agent.finish': () => `${e.agent} [${e.provider}] result ${clip(e.result, 400)}`,
    'tool.start': () => `${e.agent} > ${e.tool}${step} (attempt ${e.attempt})`,
    'tool.ok': () => `${e.tool} ok in ${Math.round(e.ms)} ms ${clip(e.summary ?? '', 90)}`,
    'tool.adopted': () => `${e.tool} already committed, adopted from the ledger: ${e.key}`,
    'kernel.refuse': () => `REFUSED ${e.code}: ${clip(e.detail)}`,
    'approval.request': () => `approval needed: ${e.gate}`,
  };
  return `${String(seq).padStart(4)}  ${type.padEnd(18)} ${known[type] ? known[type]() : clip(rest)}`;
}

function armFaults(faults) {
  if (!process.env.UNDERPIN_FAULTS) return;
  for (const f of JSON.parse(process.env.UNDERPIN_FAULTS)) faults.arm(f);
}

async function askPerson(run, gate, card) {
  if (!process.stdin.isTTY) {
    throw new Error(`gate "${gate}" needs an answer: use --auto or run in a terminal`);
  }
  console.log(JSON.stringify(card, null, 2));
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    if (gate === 'contract') {
      const a = await rl.question('Type "approve" to drop the old column: ');
      if (a.trim() === 'approve') await run.approve(card.hash);
    } else {
      const a = await rl.question('Read these as thousands? (thousands/quarantine): ');
      if (['thousands', 'quarantine'].includes(a.trim())) await run.answer(gate, a.trim());
    }
  } finally { rl.close(); }
}

/** Drives the run and answers its gates, from flags or from a person. */
async function drive(run) {
  let settled = false;
  const finished = run.start().finally(() => { settled = true; });
  const gates = (async () => {
    while (!settled) {
      const { status, gate } = run.snapshot();
      if (status === 'waiting' && gate) {
        const card = gate.card ?? {};
        if (!flags.auto) await askPerson(run, gate.name, card);
        else if (gate.name === 'contract') { if (card.hash) await run.approve(card.hash); }
        else await run.answer(gate.name, 'thousands');
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  })();
  await Promise.race([finished, gates]);
  await finished;
}

async function cmdRun() {
  const rows = positiveInt('rows');
  const batchSize = positiveInt('batch');
  const db = await openDb();
  const seeded = await ensureTable(db, rows);
  await db.exec(bootstrapSql());

  const trace = createTrace({});
  trace.subscribe((e) => console.log(flags.json ? JSON.stringify(e) : line(e)));
  const faults = createFaults({ trace });
  armFaults(faults);
  if (process.env.UNDERPIN_NO_RECONCILE === '1') {
    for (const t of Object.values(TOOLS)) if (t.reconcile) t.reconcile = () => null;
    console.error('Ledger lookup is switched off (UNDERPIN_NO_RECONCILE=1).');
  }

  const rules = createRules();
  let model = rules;
  if (flags.live) {
    const { createLive } = await import('../site/src/model/live.js');
    const health = await fetch(new URL('/api/health', flags.live)).then((r) => r.json(), () => null);
    if (health && !health.live) console.error('That server has no live model to offer now, so the rules will decide.');
    model = createLive({ endpoint: flags.live, fetch: globalThis.fetch, label: health?.model ? `Live model ${health.model} on ${health.provider}` : 'Live model' });
  }
  if (!flags.json) {
    console.log(`Agents: ${model.label}. ${seeded ? `Seeded ${rows} synthetic rows.` : 'Using the existing table.'}`);
  }

  const run = createRun({
    db, model, fallback: rules, trace, faults,
    runId: flags.run,
    goal: 'Change products.price from text to minor units and a currency code',
    options: { batchSize },
  });
  await drive(run);
  const s = run.snapshot();
  if (!flags.json) console.log(`\n${s.status}. ${s.error ? clip(s.error, 400) : ''}`);
  else if (s.error) console.error(clip(s.error, 400));
  await db.close();
  return s.status === 'done' ? 0 : 1;
}

async function cmdStatus() {
  const db = await openDb();
  const { rows: has } = await db.query("select to_regclass('underpin.runs') is not null as ok");
  if (!has[0].ok) console.log('No run here yet.');
  else {
    const { rows } = await db.query('select * from underpin.runs order by created_at');
    const { rows: led } = await db.query(
      `select run_id, step_key, affected, epoch, applied_at from underpin.ledger
       order by applied_at desc limit 10`);
    console.table(rows);
    console.log('Last 10 committed steps:');
    console.table(led);
  }
  await db.close();
  return 0;
}

async function cmdSql(sql) {
  if (!sql) throw new Error('sql needs a statement');
  const db = await openDb();
  const { rows, affected } = await db.query(sql);
  if (rows?.length) console.table(rows);
  else console.log(`${affected ?? 0} rows affected`);
  await db.close();
  return 0;
}

async function main() {
  const [command, arg] = positionals;
  if (flags.help || !command) { console.log(USAGE); return flags.help ? 0 : 2; }
  if (command === 'run') return cmdRun();
  if (command === 'status') return cmdStatus();
  if (command === 'sql') return cmdSql(arg);
  console.error(`Unknown command: ${command}\n${USAGE}`);
  return 2;
}

main().then(
  (code) => process.exit(code),
  (err) => { console.error(`${err?.code ? `${err.code}: ` : ''}${err?.message ?? err}`); process.exit(1); },
);
