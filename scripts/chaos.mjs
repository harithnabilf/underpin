#!/usr/bin/env node
/**
 * Kill test. Every seed runs the real CLI as a child process with random armed
 * faults, SIGKILLs it at random moments, starts it again until it finishes, and
 * compares the result with a run nobody touched.
 *
 *   node scripts/chaos.mjs [--runs 40] [--rows 2000] [--batch 100] [--jobs 4]
 *                          [--seed 1] [--out docs/results] [--no-ablation]
 */
import { spawn } from 'node:child_process';
import { cpus, release, tmpdir, totalmem } from 'node:os';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import path from 'node:path';
import { openNodeDb } from '../site/src/db/node.js';
import { seedSql } from '../site/src/db/schema.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin/underpin.mjs');
const MAX_LAUNCH_MS = 120_000;

/** Seeded generator (mulberry32), so a failing seed can be replayed. */
export function rngFrom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (rng, list) => list[Math.floor(rng() * list.length)];

/**
 * Runs the CLI once. `kill` is null or {from, ms}: ms after the process starts
 * ('spawn') or after the engine prints its first event ('engine'). Booting
 * Postgres takes most of a run, so timing only from the start would rarely hit a phase.
 */
export function launch({ dir, rows, batch, faults = [], kill = null, noReconcile = false }) {
  return new Promise((resolve) => {
    const env = { ...process.env, UNDERPIN_FAULTS: JSON.stringify(faults) };
    delete env.UNDERPIN_NO_RECONCILE;
    if (noReconcile) env.UNDERPIN_NO_RECONCILE = '1';
    const startedAt = performance.now();
    const child = spawn(process.execPath,
      [CLI, 'run', '--dir', dir, '--rows', String(rows), '--batch', String(batch), '--auto', '--json'],
      { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let killed = false;
    let timedOut = false;
    let engineAt = null;
    let timer = null;
    const armKill = () => {
      timer = setTimeout(() => { killed = true; child.kill('SIGKILL'); }, kill.ms);
    };
    child.stdout.on('data', (d) => {
      out += d;
      if (engineAt !== null || !out.includes('"type":"run.')) return;
      engineAt = performance.now();
      if (kill?.from === 'engine') armKill();
    });
    child.stderr.on('data', (d) => { err += d; });
    if (kill?.from === 'spawn') armKill();
    const limit = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, MAX_LAUNCH_MS);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      clearTimeout(limit);
      const events = out.split('\n').flatMap((l) => {
        try { return [JSON.parse(l)]; } catch { return []; }
      });
      const count = (type) => events.filter((e) => e.type === type).length;
      resolve({
        code,
        killed: killed && signal === 'SIGKILL',
        timedOut,
        ms: Math.round(performance.now() - startedAt),
        engineMs: engineAt === null ? 0 : Math.round(performance.now() - engineAt),
        lastPhase: events.findLast((e) => e.type === 'run.phase')?.phase ?? 'boot',
        adopted: count('tool.adopted'),
        fired: events.filter((e) => e.type === 'fault.fired').map((e) => `${e.target}:${e.kind}`),
        error: err.trim().split('\n').at(-1).slice(0, 300),
      });
    });
  });
}

const TABLE_DIGEST = `select count(*)::int as n, md5(string_agg(concat_ws('|', id, name,
  coalesce(price_minor::text, '<null>'), coalesce(price_currency, '<null>')), E'\\n' order by id)) as d
  from public.products`;

/** Digest of the old column as seeded, before anything ran. */
export async function originalDigest(rows) {
  const db = await openNodeDb({});
  await db.open();
  const seed = seedSql(rows);
  if (typeof seed === 'string') await db.exec(seed);
  else for (const s of seed) {
    if (typeof s === 'string') await db.exec(s); else await db.query(s.sql, s.params ?? []);
  }
  const { rows: [r] } = await db.query(
    `select md5(string_agg(id || '|' || coalesce(price, '<null>'), E'\\n' order by id)) as d
     from public.products`);
  await db.close();
  return r.d;
}

/** Reads the finished database from disk. Never trusts what the CLI printed. */
export async function inspect(dir) {
  let db;
  try {
    db = await openNodeDb({ dir });
    await db.open();
    const one = async (sql) => (await db.query(sql)).rows;
    const ledger = await one('select step_key, affected::int as affected from underpin.ledger order by step_key');
    const [archive] = await one(
      `select count(*)::int as n, md5(string_agg(id || '|' || coalesce(old_value, '<null>'), E'\\n' order by id)) as d
       from underpin.archive`);
    const [{ old_left: oldColumn }] = await one(
      `select exists(select 1 from information_schema.columns where table_schema = 'public'
       and table_name = 'products' and column_name = 'price') as old_left`);
    const [table] = await one(TABLE_DIGEST);
    return { ledger, archive, table, oldColumn };
  } catch (err) {
    return { error: String(err?.message ?? err) };
  } finally {
    await db?.close().catch(() => {});
  }
}

/** Compares a finished database with the untouched control. Returns the problems found. */
export function compare(state, control, original) {
  if (state.error) return [`final state unreadable: ${state.error}`];
  const problems = [];
  const keys = state.ledger.map((l) => l.step_key);
  const want = control.ledger.map((l) => l.step_key);
  if (state.table.d !== control.table.d) problems.push('final table differs from the control run');
  if (state.oldColumn) problems.push('old column still there');
  if (new Set(keys).size !== keys.length) problems.push('a ledger step appears twice');
  const missing = want.filter((k) => !keys.includes(k));
  const extra = keys.filter((k) => !want.includes(k));
  if (missing.length) problems.push(`ledger steps missing: ${missing.slice(0, 5).join(', ')}`);
  if (extra.length) problems.push(`unexpected ledger steps: ${extra.slice(0, 5).join(', ')}`);
  if (!missing.length && !extra.length && !isDeepStrictEqual(state.ledger, control.ledger)) {
    problems.push('a step changed a different number of rows than in the control run');
  }
  if (state.archive.d !== original) problems.push('archive differs from the original old column');
  return problems;
}

/** The kills and faults of one seed, fixed before the run starts. */
export function planFor(seed, { bootMs, engineMs }) {
  const rng = rngFrom(seed * 7919);
  const tools = ['apply_op', 'rehearse', 'dry_run_plan', 'verify_full', 'profile_column', 'model', '*', '*effect'];
  const faultSet = () => Array.from({ length: 1 + Math.floor(rng() * 3) }, () => {
    const target = pick(rng, tools);
    return { target, kind: pick(rng, ['error', 'hang', 'lost_ack', 'garbage']), count: 1 };
  });
  const kills = 1 + Math.floor(rng() * 4);
  return {
    seed,
    // Later kills get a shorter window, because a restarted run has less left to do.
    kills: Array.from({ length: kills }, (_, i) => (rng() < 0.15
      ? { from: 'spawn', ms: Math.round(rng() * bootMs) }
      : { from: 'engine', ms: Math.round((rng() * engineMs) / (i + 1)) })),
    faults: Array.from({ length: kills + 1 }, faultSet),
  };
}

/** One seed: kill as planned, then let it finish. */
export async function runSeed({ plan, rows, batch, control, original, base, noReconcile = false }) {
  const dir = await mkdtemp(path.join(base, `seed-${plan.seed}-`));
  const launches = [];
  try {
    for (let i = 0; i <= plan.kills.length; i++) {
      const r = await launch({
        dir, rows, batch, noReconcile, faults: plan.faults[i],
        kill: plan.kills[i] ?? null,
      });
      launches.push(r);
      if (!r.killed) break;
    }
    const last = launches.at(-1);
    const problems = [];
    if (last.timedOut) problems.push(`did not finish within ${MAX_LAUNCH_MS / 1000} s`);
    else if (last.code !== 0) problems.push(`exit code ${last.code}: ${last.error}`);
    problems.push(...compare(await inspect(dir), control, original));
    return {
      seed: plan.seed,
      pass: problems.length === 0,
      problems,
      killsPlanned: plan.kills.length,
      killsLanded: launches.filter((l) => l.killed).length,
      killedIn: launches.filter((l) => l.killed).map((l) => l.lastPhase),
      restarts: launches.length - 1,
      adopted: launches.reduce((n, l) => n + l.adopted, 0),
      faultsFired: launches.flatMap((l) => l.fired),
      launchesMs: launches.map((l) => l.ms),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function pool(items, jobs, work) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, async () => {
    while (next < items.length) { const i = next++; results[i] = await work(items[i], i); }
  }));
  return results;
}

const tally = (list) => list.reduce((o, x) => ({ ...o, [x]: (o[x] ?? 0) + 1 }), {});
const sum = (list, key) => list.reduce((n, r) => n + r[key], 0);

function summarise(results) {
  return {
    runs: results.length,
    passed: results.filter((r) => r.pass).length,
    failed: results.filter((r) => !r.pass).length,
    kills: sum(results, 'killsLanded'),
    restarts: sum(results, 'restarts'),
    adoptedSteps: sum(results, 'adopted'),
    killedInPhase: tally(results.flatMap((r) => r.killedIn)),
    faultsFired: tally(results.flatMap((r) => r.faultsFired)),
  };
}

function markdown(report) {
  const part = (title, note, { summary: s, results }) => [
    `## ${title}`, '', note, '',
    '| Measure | Count |', '| --- | --- |',
    `| Runs | ${s.runs} |`, `| Matched the control run in every check | ${s.passed} |`,
    `| Failed a check | ${s.failed} |`, `| SIGKILLs that landed | ${s.kills} |`,
    `| Restarts | ${s.restarts} |`, `| Steps adopted from the ledger | ${s.adoptedSteps} |`, '',
    `Last phase printed before each kill: ${Object.entries(s.killedInPhase).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}.`, '',
    `Faults that fired: ${Object.entries(s.faultsFired).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}.`, '',
    '### Failures', '',
    ...(s.failed ? results.filter((r) => !r.pass).map((r) => `- Seed ${r.seed}: ${r.problems.join('; ')}`) : ['None.']), '',
  ];
  return [
    '# Kill test results', '',
    'Written by `scripts/chaos.mjs`. Do not edit by hand.', '',
    `- Command: \`${report.command}\``, `- Started: ${report.startedAt}`, `- Took: ${report.tookSeconds} s`,
    `- Machine: ${report.machine.cpu}, ${report.machine.cores} cores, ${report.machine.memoryGb} GB, ${report.machine.os}, Node ${report.machine.node}`,
    `- Table: ${report.rows} synthetic rows, batches of ${report.batch}`,
    '- Agents: rule-based (no LLM). Database: PGlite on disk, one process per run',
    `- Control: ${report.control.runs} uninterrupted runs side by side, slowest ${report.control.ms} ms in all and ${report.control.engineMs} ms after boot, ${report.control.ledgerSteps} ledger steps`, '',
    'Each seed starts the CLI with random armed faults, kills the process with SIGKILL 1 to 4 times at random moments, then lets it finish. A run passes when the process exits 0 and the database on disk has the same final table as the control, the same ledger steps with the same row counts, and an archive equal to the original old column. About 15% of kills are timed from process start across the boot, the rest from the first engine event across the time the control needed after boot (halved for the second kill, a third for the third, and so on). A planned kill does not land if the process finishes first. "boot" means the process died before it printed a phase.', '',
    ...part('With the ledger lookup', 'The normal build.', report.main),
    ...(report.ablation ? part('Ablation: ledger lookup switched off',
      'The same seeds, planned kills and faults with `UNDERPIN_NO_RECONCILE=1`, so a retry no longer checks whether the step already committed. The ledger table and its primary key are still there.', report.ablation) : []),
  ].join('\n');
}

async function main() {
  const { values: f } = parseArgs({ options: {
    runs: { type: 'string', default: '40' }, rows: { type: 'string', default: '2000' },
    batch: { type: 'string', default: '100' }, jobs: { type: 'string', default: String(Math.min(4, cpus().length)) },
    seed: { type: 'string', default: '1' }, out: { type: 'string', default: path.join(ROOT, 'docs/results') },
    'no-ablation': { type: 'boolean', default: false },
  } });
  const [runs, rows, batch, jobs, firstSeed] = [f.runs, f.rows, f.batch, f.jobs, f.seed].map(Number);
  const startedAt = new Date();
  const base = await mkdtemp(path.join(tmpdir(), 'underpin-chaos-'));
  try {
    const original = await originalDigest(rows);
    // As many controls as jobs, so the measured time is for the same machine load.
    const controls = await pool(Array.from({ length: jobs }, (_, i) => path.join(base, `control-${i}`)), jobs,
      async (dir) => {
        const run = await launch({ dir, rows, batch });
        if (run.code !== 0) throw new Error(`control run failed (exit ${run.code}): ${run.error}`);
        return { run, state: await inspect(dir) };
      });
    const control = controls[0].state;
    for (const c of controls) {
      const problems = compare(c.state, control, original);
      if (problems.length) throw new Error(`control run is not clean: ${problems.join('; ')}`);
    }
    const slowest = (key) => Math.max(...controls.map((c) => c.run[key]));
    const timing = { ms: slowest('ms'), engineMs: slowest('engineMs'), bootMs: Math.max(...controls.map((c) => c.run.ms - c.run.engineMs)) };
    console.log(`control: ${timing.ms} ms (${timing.engineMs} ms after boot), ${control.ledger.length} ledger steps`);

    const plans = Array.from({ length: runs }, (_, i) => planFor(firstSeed + i, timing));
    const batchOf = async (label, noReconcile) => {
      const results = await pool(plans, jobs, async (plan) => {
        const r = await runSeed({ plan, rows, batch, control, original, base, noReconcile });
        console.log(`${label} seed ${r.seed}: ${r.pass ? 'pass' : `FAIL ${r.problems.join('; ')}`} (kills ${r.killsLanded}, adopted ${r.adopted})`);
        return r;
      });
      return { summary: summarise(results), results };
    };
    const main_ = await batchOf('main', false);
    const ablation = f['no-ablation'] ? null : await batchOf('ablation', true);

    const report = {
      command: ['node', 'scripts/chaos.mjs', ...process.argv.slice(2)].join(' '),
      startedAt: startedAt.toISOString(),
      tookSeconds: Math.round((Date.now() - startedAt) / 1000),
      machine: { cpu: cpus()[0].model, cores: cpus().length, memoryGb: Math.round(totalmem() / 2 ** 30), os: `${process.platform} ${release()}`, node: process.version },
      rows, batch, jobs,
      control: { runs: jobs, ...timing, ledgerSteps: control.ledger.length, tableDigest: control.table.d, archiveDigest: original },
      main: main_, ablation, plans,
    };
    await mkdir(f.out, { recursive: true });
    await writeFile(path.join(f.out, 'chaos.json'), `${JSON.stringify(report, null, 2)}\n`);
    await writeFile(path.join(f.out, 'chaos.md'), markdown(report));
    console.log(`main ${main_.summary.passed}/${runs} passed${ablation ? `, ablation ${ablation.summary.passed}/${runs}` : ''}`);
    return main_.summary.failed ? 1 : 0;
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(1); });
}
