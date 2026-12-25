import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

export const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '../..');
export const OUT = process.env.VIDEO_TMP || '/tmp/claude-0/s/448880549621/scratchpad/video';
// 4190 is on the browsers' blocked port list.
export const PORT = process.env.PORT || '4191';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(OUT, { recursive: true });

export function loadPlaywright() {
  try { return createRequire(import.meta.url)('playwright'); }
  catch { return createRequire('/opt/node22/lib/node_modules/')('playwright'); }
}

/** Fill {{chaos}} from the evaluation's own JSON. Never supplies a number itself. */
export function loadScenes() {
  const spec = JSON.parse(fs.readFileSync(path.join(HERE, 'scenes.json'), 'utf8'));
  let chaos = spec.chaosFallback;
  const file = path.join(ROOT, 'docs/results/chaos.json');
  if (!fs.existsSync(file)) console.warn('docs/results/chaos.json is missing: the closing line will carry no numbers');
  else {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    chaos = spec.chaosTemplate.replace(/\{([\w.]+)\}/g, (_, p) => {
      const v = p.split('.').reduce((o, k) => o?.[k], data);
      if (v === undefined) throw new Error(`chaos.json has no ${p}`);
      return typeof v === 'number' ? v.toLocaleString('en-US') : String(v);
    });
  }
  const fill = (s) => s.replace('{{chaos}}', chaos);
  spec.scenes = spec.scenes.map((s) => ({ ...s, say: s.say.map(fill), caption: (s.caption || s.say).map(fill) }));
  return spec;
}

export async function serve() {
  const child = spawn('node', [path.join(ROOT, 'scripts/serve.mjs')], { cwd: ROOT, env: { ...process.env, PORT }, stdio: 'inherit' });
  const url = `http://127.0.0.1:${PORT}/`;
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(url)).ok) return { url, stop: () => child.kill() }; } catch { /* not up yet */ }
    await sleep(200);
  }
  child.kill();
  throw new Error('server did not start');
}

/** Drives the real page through its data-testid hooks. */
export function driver(page) {
  const t = (id) => page.getByTestId(id).first();
  const text = (id) => t(id).innerText().catch(() => '');
  return {
    t, text,
    async ready(id, ms = 60000) {
      await t(id).waitFor({ state: 'visible', timeout: ms });
      const end = Date.now() + ms;
      while (!(await t(id).isEnabled().catch(() => false))) {
        if (Date.now() > end) throw new Error(`${id} stayed disabled; status: ${await text('status')}`);
        await sleep(60);
      }
    },
    async click(id, ms) { await this.ready(id, ms); await t(id).click(); },
    /** Resolves when any of the ids shows text matching re. */
    async see(re, ids = ['status', 'trace'], ms = 60000) {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        for (const id of ids) if (re.test(await text(id))) return id;
        await sleep(80);
      }
      throw new Error(`never saw ${re}; status: ${await text('status')}\ntrace: ${(await text('trace')).slice(-1500)}`);
    },
    async count(re) { return ((await text('trace')).match(new RegExp(re.source, 'gi')) || []).length; },
    async more(re, before, ms = 60000) {
      const end = Date.now() + ms;
      while (Date.now() < end) { if (await this.count(re) > before) return; await sleep(80); }
      throw new Error(`no new ${re}; status: ${await text('status')}\ntrace: ${(await text('trace')).slice(-1500)}`);
    },
  };
}
