/**
 * Browser check, separate from `npm test` because it needs Playwright: node test/e2e.mjs
 * Run, answer, kill the database, reload, resume, corrupt rows, approve, undo, reload.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

let chromium;
for (const base of [import.meta.url, '/opt/node22/lib/node_modules/']) { try { ({ chromium } = createRequire(base)('playwright')); break; } catch { /* next */ } }
const PORT = process.env.PORT ?? '4193';
const SHOTS = process.env.SHOTS;
const server = spawn(process.execPath, ['scripts/serve.mjs'], { env: { ...process.env, PORT }, stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 800));
const browser = await chromium.launch();
let code = 0;
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const t = (id) => page.getByTestId(id);
  const status = (re, timeout = 60000) => page.waitForFunction(([s, f]) => new RegExp(s, f).test(document.querySelector('[data-testid=status]').textContent), [re.source, re.flags], { timeout });
  const shot = (name) => (SHOTS ? page.screenshot({ path: `${SHOTS}/${name}.png` }) : null);
  await page.goto(`http://localhost:${PORT}/?rows=4000&delay=150&fresh=1`);
  await t('run').click({ timeout: 60000 });
  await t('gate-thousands').click({ timeout: 60000 });
  await status(/batch [2-6] of/);
  await t('plug').click();
  await status(/killed/i);
  await page.reload();
  await t('resume').click({ timeout: 60000 });
  await t('approve').waitFor({ timeout: 60000 });
  assert.equal(await page.evaluate(() => document.activeElement.tagName), 'H2', 'focus follows the decision');
  const plug = await t('plug').boundingBox();
  assert.ok(plug.y + plug.height <= 720, 'the plug stays on a 720 px screen at the approval gate');
  await shot('approve-720');
  await t('corrupt').click();
  await page.waitForTimeout(300);
  await t('old-app').click();
  await t('approve').click();
  await page.waitForFunction(() => window.underpin.trace.events.some((e) => e.type === 'approval.void'), null, { timeout: 60000 });
  await t('approve').click({ timeout: 60000 });
  await status(/^Done/);
  await t('undo').click();
  await status(/^Undone/);
  await page.reload();
  await t('undo-all').waitFor({ timeout: 60000 });
  assert.equal(await t('resume').isVisible(), false);
  await shot('undone-reload');
  await t('undo-all').click();
  await status(/new columns are gone/);
  const cols = await page.evaluate(async () => (await window.underpin.db.query("select column_name from information_schema.columns where table_schema='public' and table_name='products' order by 1")).rows.map((r) => r.column_name));
  assert.deepEqual(cols, ['id', 'name', 'price', 'updated_at']);
  await shot('undone-all');
  assert.deepEqual(errors, []);
  console.log('browser check passed');
} catch (e) { console.error(e); code = 1; }
await browser.close();
server.kill();
process.exit(code);
