// Records the real product. Frames come from a CDP screencast with their own
// timestamps, so the video keeps real time. The bottom 100 px is left for captions.
import fs from 'node:fs';
import { loadPlaywright, serve, driver, sleep, OUT } from './lib.mjs';

const { chromium } = loadPlaywright();
const { scenes } = JSON.parse(fs.readFileSync(`${OUT}/scenes.filled.json`, 'utf8'));
const durations = JSON.parse(fs.readFileSync(`${OUT}/durations.json`, 'utf8'));
const GAP = 0.25;
// Slower batches than the default 120 ms, so a viewer can follow the backfill.
const DELAY = process.env.DELAY || '450';
const server = await serve();
const browser = await chromium.launch();
const context = await browser.newContext({ viewport: { width: 1920, height: 980 } });
const page = await context.newPage();
page.on('pageerror', (e) => console.error('page error:', e.message));
const d = driver(page);

const frames = [];
const dir = `${OUT}/frames`;
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir, { recursive: true });
await page.goto(`${server.url}?delay=${DELAY}`);
await d.ready('run');
const cdp = await context.newCDPSession(page);
cdp.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
  cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
  const file = `${dir}/${String(frames.length).padStart(6, '0')}.jpg`;
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  frames.push({ file, t: metadata.timestamp });
});

const at = (s, i) => durations[s.id].slice(0, i).reduce((a, b) => a + b + GAP, 0) * 1000;
const isOn = async (id) => (await d.t(id).getAttribute('aria-pressed')) === 'true' || (await d.t(id).getAttribute('aria-checked')) === 'true' || await d.t(id).isChecked().catch(() => false);
let refusals = 0;

const actions = {
  async open() {},
  async run() { await d.click('run'); await d.ready('gate-thousands'); },
  async answer(s) { await sleep(at(s, 1) + 2200); await d.click('gate-thousands'); },
  async backfill() { await d.see(/batch ([6-9]|\d\d) of/, ['status']); },
  async plug() { await d.click('plug'); await d.see(/process killed/i, ['status']); },
  async resume(s) {
    await sleep(at(s, 1) - 900);
    await page.reload();
    await d.ready('resume');
    const wait = at(s, 1) + 300 - (Date.now() - s.t0);
    if (wait > 0) await sleep(wait);
    await d.click('resume');
    await d.see(/Resumed from the ledger|Read the ledger/, ['trace']);
  },
  async ack() { const n = await d.count(/Adopted, not run again/); await d.click('lost-ack'); await d.more(/Adopted, not run again/, n); },
  async corrupt(s) {
    await d.ready('approve', 120000);
    if (!await isOn('old-app')) await d.click('old-app');
    const wait = at(s, 1) - (Date.now() - s.t0);
    if (wait > 0) await sleep(wait);
    await d.click('corrupt');
    await sleep(1500);
    refusals = await d.count(/Refused \(DRIFT/);
    await d.click('approve');
    await d.more(/Refused \(DRIFT/, refusals);
    await sleep(500);
    await d.ready('approve', 120000);
  },
  async gate(s) {
    refusals = await d.count(/Refused \(OLD_APP/);
    await d.click('approve');
    await d.more(/Refused \(OLD_APP/, refusals);
    const wait = at(s, 1) + 500 - (Date.now() - s.t0);
    if (wait > 0) await sleep(wait);
    await d.click('old-app');
    await d.ready('undo', 60000);
  },
  async undo() { await sleep(1200); await d.click('undo'); await d.see(/Undone/, ['status']); },
  async close() {},
};

const log = [];
let start, failed;
try {
  await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 92, maxWidth: 1920, maxHeight: 980, everyNthFrame: 1 });
  await sleep(300);
  start = Date.now() / 1000;
  for (const s of scenes) {
    s.t0 = Date.now();
    log.push({ id: s.id, start: s.t0 / 1000 - start });
    console.log(s.id, log.at(-1).start.toFixed(2), await d.text('status').then((x) => x.replace(/\s+/g, ' ').slice(0, 100)));
    const hold = (durations[s.id].reduce((a, b) => a + b + GAP, 0) + 0.15) * 1000;
    await Promise.all([actions[s.action](s), sleep(hold)]);
  }
  await sleep(500);
} catch (e) {
  failed = e;
  await page.screenshot({ path: `${OUT}/failed.png` });
}
const end = Date.now() / 1000;
await cdp.send('Page.stopScreencast').catch(() => {});
await browser.close();
server.stop();
if (failed) { console.error(failed); process.exit(1); }

const inside = frames.filter((f, i) => (frames[i + 1]?.t ?? end) > start && f.t < end);
let list = 'ffconcat version 1.0\n';
inside.forEach((f, i) => {
  const from = Math.max(f.t, start);
  const to = inside[i + 1]?.t ?? end;
  list += `file '${f.file}'\nduration ${Math.max(0.001, to - from).toFixed(4)}\n`;
});
list += `file '${inside.at(-1).file}'\n`;
fs.writeFileSync(`${OUT}/frames.ffconcat`, list);
fs.writeFileSync(`${OUT}/timeline.json`, JSON.stringify({ gap: GAP, length: end - start, scenes: log }, null, 1));
console.log(`${inside.length} frames, ${(end - start).toFixed(1)} s`);
process.exit(0);
