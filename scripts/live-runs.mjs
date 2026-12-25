/**
 * Runs the migration with a live model a few times and compares each run with the rule-based one.
 *   node scripts/live-runs.mjs https://host/api/model [runs] [rows]
 * Writes docs/results/live.json, and the trace of the first run to docs/results/live-run.txt.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openNodeDb } from '../site/src/db/node.js';

const [endpoint, runs = '3', rows = '20000'] = process.argv.slice(2);
if (!endpoint) { console.error('Give the address of a server with a live model, for example http://localhost:4173/api/model'); process.exit(2); }

const count = (text, pattern) => (text.match(pattern) ?? []).length;

async function once(live) {
  const dir = mkdtempSync(join(tmpdir(), 'underpin-'));
  const started = Date.now();
  const args = ['bin/underpin.mjs', 'run', '--dir', dir, '--rows', rows, '--auto', ...(live ? ['--live', endpoint] : [])];
  const { stdout, status } = spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const seconds = Math.round((Date.now() - started) / 1000);
  const db = openNodeDb({ dir });
  await db.open();
  const { rows: [plan] } = await db.query("select value->'v' as v from underpin.decisions where key = 'plan:final'");
  const { rows: [table] } = await db.query("select md5(string_agg(concat_ws(':', id, price_minor, price_currency), '|' order by id)) as digest from public.products");
  await db.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  return {
    trace: stdout, digest: table.digest, plan: plan && { ...plan.v, transforms: [...plan.v.transforms].sort() },
    facts: {
      finished: status === 0, seconds,
      planningRounds: count(stdout, /== review ==/g),
      turnsByModel: count(stdout, /agent\.turn +\w+ \[live\]/g),
      turnsByRules: count(stdout, /agent\.turn +\w+ \[rules\]/g),
      failedModelCalls: count(stdout, /model\.fail /g),
      handovers: count(stdout, /model\.fallback /g),
      kernelRefusals: count(stdout, /kernel\.refuse /g),
    },
  };
}

const rules = await once(false);
const health = await (await fetch(new URL('/api/health', endpoint))).json();
const report = { at: new Date().toISOString(), provider: health.provider, model: health.model, rows: Number(rows), rulePlan: rules.plan, runs: [] };
for (let i = 1; i <= Number(runs); i += 1) {
  const run = await once(true);
  if (i === 1) writeFileSync('docs/results/live-run.txt', run.trace);
  report.runs.push({ ...run.facts, plan: run.plan, samePlanAsRules: JSON.stringify(run.plan) === JSON.stringify(rules.plan), sameTableAsRules: run.digest === rules.digest });
  console.log(`run ${i}`, JSON.stringify(report.runs.at(-1)));
}
writeFileSync('docs/results/live.json', `${JSON.stringify(report, null, 2)}\n`);
