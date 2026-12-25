/**
 * Times full runs in a real Chromium tab and writes docs/results/browser.json.
 * Usage: node scripts/measure.mjs [runs]   (needs Playwright with a Chromium build)
 * Each run: fresh database, 20,000 rows, both apps writing, one kill of the database worker mid backfill.
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';

const load = () => {
  for (const base of [import.meta.url, '/opt/node22/lib/node_modules/']) {
    try { return createRequire(base)('playwright'); } catch { /* try the next place */ }
  }
  throw new Error('Playwright is not installed: npm i -D playwright');
};
const { chromium } = load();
const RUNS = Number(process.argv[2] ?? 3);
const PORT = process.env.PORT ?? '4192';
const server = spawn(process.execPath, ['scripts/serve.mjs'], { env: { ...process.env, PORT }, stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 800));
const browser = await chromium.launch();
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const runs = [];
try {
  for (let i = 0; i < RUNS; i++) {
    const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
    await page.goto(`http://localhost:${PORT}/?fresh=1&delay=0`);
    const run = page.getByTestId('run');
    await run.click({ timeout: 60000 });
    const started = Date.now();
    await page.getByTestId('gate-thousands').click({ timeout: 90000 });
    await page.waitForFunction(() => window.underpin.run?.snapshot().batches?.done >= 15, null, { timeout: 90000 });
    await page.getByTestId('plug').click();
    await page.waitForTimeout(1000);
    const restored = Date.now();
    await page.getByTestId('plug').click();
    await page.waitForFunction(() => window.underpin.run.snapshot().batches.done >= 18, null, { timeout: 90000 });
    const backToWorkMs = Date.now() - restored;
    await page.getByTestId('approve').waitFor({ timeout: 120000 });
    await page.getByTestId('old-app').click();
    await page.getByTestId('approve').click();
    await page.waitForFunction(() => window.underpin.run.snapshot().status === 'done', null, { timeout: 120000 });
    const totalMs = Date.now() - started;
    const data = await page.evaluate(async () => {
      const { run, traffic, db } = window.underpin;
      const events = (run.trace ?? window.underpin.trace)?.events ?? [];
      const ledger = (await db.query("select count(*)::int as n, count(distinct step_key)::int as d from underpin.ledger where run_id not like '%rehearsal'")).rows[0];
      return { events, stats: traffic.stats(), ledger };
    });
    const ok = data.events.filter((e) => e.type === 'tool.ok' && e.tool === 'apply_op');
    const keyOf = (e) => JSON.stringify(e.summary ?? e);
    const batches = ok.filter((e) => /backfill:/.test(keyOf(e))).map((e) => e.ms);
    runs.push({
      totalMs, batchMedianMs: median(batches), batchWorstMs: Math.max(...batches), batchesTimed: batches.length,
      contractMs: ok.find((e) => /contract:drop/.test(keyOf(e)))?.ms ?? null,
      reopenMs: data.events.filter((e) => e.type === 'db.open').at(-1)?.ms ?? null,
      restoreToThreeMoreBatchesMs: backToWorkMs, apps: data.stats, ledgerRows: data.ledger.n, ledgerDistinct: data.ledger.d,
    });
    console.log(JSON.stringify(runs.at(-1)));
    await page.context().close();
  }
} finally {
  await browser.close();
  server.kill();
}
const out = {
  command: `node scripts/measure.mjs ${RUNS}`, date: new Date().toISOString(), rows: 20000,
  machine: `${os.cpus()[0].model}, ${os.cpus().length} cores, ${os.platform()}, headless Chromium`, provider: 'rules (no LLM)', runs,
};
mkdirSync('docs/results', { recursive: true });
writeFileSync('docs/results/browser.json', `${JSON.stringify(out, null, 2)}\n`);
process.exit(0);
