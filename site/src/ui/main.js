import { $, h, fmt, ms, plural, money } from './dom.js';
import { createField } from './field.js';
import { createTraceView } from './trace.js';
import { createGates } from './gates.js';
import { initConsole } from './console.js';
import { openBrowserDb } from '../db/browser.js';
import { bootstrapSql, seedSql, resetSql } from '../db/schema.js';
import { createTrace } from '../core/trace.js';
import { createFaults } from '../core/faults.js';
import { createRules } from '../model/rules.js';
import { createLive } from '../model/live.js';
import { createRun } from '../orchestrator.js';
import { createTraffic, corruptRows } from '../traffic.js';
import { readRowStates } from '../tools/compile.js';

const GOAL = 'Change products.price from text to price_minor + price_currency while the shop keeps writing';
const PHASES = ['survey', 'plan', 'review', 'rehearse', 'expand', 'backfill', 'verify', 'approve', 'contract'];
const PHASE_ALIAS = { ask: 'review', constrain: 'verify' };
const DB_NAME = 'underpin', KEY_RUN = 'underpin.runId', KEY_TRACE = 'underpin.trace', KEY_LIVE = 'underpin.live', TRACE_CAP = 800;
const q = new URLSearchParams(location.search);
const intParam = (k, d, lo, hi) => { const v = parseInt(q.get(k), 10); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
const ROWS = intParam('rows', 20000, 50, 200000), DELAY = intParam('delay', 120, 0, 5000);

const store = { get(k) { try { return localStorage.getItem(k); } catch { return null; } }, set(k, v) { try { localStorage.setItem(k, v); } catch { /* storage full or blocked */ } }, del(k) { try { localStorage.removeItem(k); } catch { /* same */ } } };
const status = t => { if ($('status').textContent !== t) $('status').textContent = t; };
const say = t => { $('break-say').textContent = t; };

let db, run = null, unsub = null, runId, provider, live = null, liveCapped = false, pgVersion = '', snap = { status: 'idle' }, reviving = false, ready = false, resultShown = false, storedPlan = null;
const rules = createRules();
provider = rules;

// Trace events outlive the tab, so a reload shows what happened before it.
let saved = [];
try { saved = JSON.parse(store.get(KEY_TRACE) || '[]'); } catch { saved = []; }
let saveTimer = 0;
const flush = () => { clearTimeout(saveTimer); saveTimer = 0; store.set(KEY_TRACE, JSON.stringify(saved)); };
addEventListener('pagehide', flush);
const trace = createTrace({ load: () => saved.slice(), save: e => { saved.push(e); if (saved.length > TRACE_CAP) saved.splice(0, saved.length - TRACE_CAP); saveTimer ||= setTimeout(flush, 200); } });
const faults = createFaults({ trace });
const traceView = createTraceView($('trace'));
traceView.clear();
for (const e of trace.events) traceView.add(e);
trace.subscribe(e => { traceView.add(e); if (e?.type === 'tool.ok' && e.tool === 'apply_op') repaint(); });
// The chip names whoever made the latest decision, so a handover to the rules shows there too.
trace.subscribe(e => { if (e?.type === 'agent.turn' && provider.live) $('provider').textContent = e.provider === 'rules' ? 'Rule-based agents took over' : provider.label; });
$('only-rec').addEventListener('change', e => traceView.only(e.target.checked));

const rowCtx = () => ({ runId, epoch: snap.epoch ?? 0, plan: snap.plan || storedPlan || { transforms: [], defaultCurrency: 'MYR', batchSize: 500 }, schema: 'public', table: 'products' });
const hasOldColumn = async () => (await db.query("select 1 as x from information_schema.columns where table_schema='public' and table_name='products' and column_name='price'")).rows.length > 0;
const hasNewColumns = async () => (await db.query("select 1 as x from information_schema.columns where table_schema='public' and table_name='products' and column_name='price_minor'")).rows.length > 0;

const field = createField({ canvas: $('field'), legend: $('legend'), card: $('cell'), readRow: async id => {
  const r = (await db.query('select * from public.products where id = $1', [id])).rows[0];
  if (!r) return [`row ${id}`, 'no such row'];
  let old = r.price, from = 'price';
  if (!('price' in r)) { old = (await db.query('select old_value from underpin.archive where id = $1 limit 1', [id])).rows[0]?.old_value; from = 'archived price'; }
  return [`row ${id}, ${r.name}`, `${from}: ${old == null ? 'null' : JSON.stringify(old)}`, 'price_minor' in r ? (r.price_minor == null ? 'new pair: empty' : `new pair: ${r.price_minor} ${r.price_currency} (${money(r.price_minor, r.price_currency)})`) : 'new pair: columns do not exist yet'];
} });

let painting = null, again = false, nextPaint = 0, paintTimer = 0;
function repaint(flashChanged = false) {
  if (!db?.isOpen) return Promise.resolve();
  if (painting) { again = true; return painting; }
  // Reading every row competes with the migration for one database, so it takes at most a quarter of the time.
  const wait = nextPaint - performance.now();
  if (wait > 0 && !flashChanged) { paintTimer ||= setTimeout(() => { paintTimer = 0; repaint(); }, wait); return Promise.resolve(); }
  const t0 = performance.now();
  return painting = (async () => {
    try {
      const s = await readRowStates(db, rowCtx());
      field.set(typeof s === 'string' ? s : Array.isArray(s) ? s.join('') : s.states, { flashChanged });
    } catch (e) { if (e.code !== 'DB_GONE') console.warn('row states', e); }
    finally { painting = null; nextPaint = performance.now() + Math.max(200, 3 * (performance.now() - t0)); if (again) { again = false; repaint(); } }
  })();
}
setInterval(() => { if (ready && !document.hidden) repaint(); }, 600);

function paintPhases(phase, state) {
  const at = state === 'done' || phase === 'done' ? PHASES.length : PHASES.indexOf(PHASE_ALIAS[phase] || phase);
  const b = snap.batches;
  $('phases').replaceChildren(...PHASES.map((p, i) => h('li', { class: i < at ? 'past' : i === at ? 'now' : '', 'aria-current': i === at ? 'step' : null }, p[0].toUpperCase() + p.slice(1), p === 'backfill' && i === at && b?.total ? h('span', {}, ` ${b.done}/${b.total}`) : '')));
}

let busyStart = false;
function describe() {
  const s = snap;
  if (!db.isOpen) return reviving ? 'Reopening Postgres on the same files' : 'Database process killed. The run is waiting for it to come back';
  if (s.status === 'waiting') return s.gate?.name === 'ambiguous' ? 'Waiting for you: how should these prices be read?' : 'Waiting for you: approve or hold the drop';
  if (s.status === 'done') return 'Done. The old column is gone and can still be brought back';
  if (s.status === 'failed') return `Stopped: ${s.error?.message || s.error || 'unknown error'}`;
  const slow = provider.live ? '. The live model takes a few seconds per turn' : '';
  if (s.status === 'running') return ({ survey: 'Reading the table' + slow, plan: 'Choosing how to read each price shape' + slow, review: 'Dry run of the plan over every row' + slow, ask: 'Checking what needs a person', rehearse: 'Rehearsing the whole change on a copy, undo included', expand: 'Adding the new columns and the sync trigger', backfill: `Backfilling${s.batches?.total ? `, batch ${s.batches.done} of ${s.batches.total}` : ''}`, verify: 'Comparing every row', constrain: 'Adding the pair check', approve: 'Preparing the approval card', contract: apps.old ? 'The old app is still writing, so the kernel holds the drop. Turn it off to continue' : 'Checking every row, then dropping the old column', done: 'Finishing' })[s.phase] || 'Running';
  return null;
}
function update() {
  if (!run || !db) return;
  snap = run.snapshot();
  document.body.dataset.state = snap.status;
  document.body.dataset.phase = snap.phase || '';
  const t = describe(); if (t) status(t);
  paintPhases(snap.phase, snap.status);
  const active = busyStart || ['running', 'waiting', 'dead'].includes(snap.status);
  $('live-toggle').disabled = active || liveCapped;
  if (active) { $('run').hidden = true; $('resume').hidden = true; $('over').hidden = true; }
  if (snap.status === 'failed') { $('resume').hidden = false; $('over').hidden = false; }
  if (snap.status === 'done') { $('run').hidden = true; $('resume').hidden = true; $('over').hidden = false; if (!resultShown) { resultShown = true; showResult(); } }
  else if (snap.status !== 'idle') { resultShown = false; gates.render(snap.gate); }
}

const gates = createGates({
  onAnswer: async (g, v) => { await run.answer(g, v); update(); },
  onApprove: async hash => { await run.approve(hash); update(); },
  onOldApp: () => toggle('old'), isOldAppOn: () => apps.old,
});

async function showResult() {
  try {
    const one = async (sql, p = [runId]) => (await db.query(sql, p)).rows[0];
    if (!(await hasNewColumns())) {
      gates.custom(h('h2', {}, 'The table is as it was before the run'), h('p', {}, 'The old column is back, and the new columns, trigger and functions are gone. Start over for a fresh table.'));
      return;
    }
    const t = await one('select count(*) as n, count(price_minor) as m from public.products', []);
    const l = await one('select count(*) as steps, count(distinct epoch) as epochs from underpin.ledger where run_id=$1');
    const b = await one("select count(*) as n, coalesce(sum(affected),0) as rows from underpin.ledger where run_id=$1 and step_key like 'backfill:%'");
    const a = await one('select count(*) as n from underpin.archive where run_id=$1');
    const n = type => trace.events.filter(e => e.type === type).length;
    const gone = !(await hasOldColumn());
    const fact = (k, v) => [h('dt', {}, k), h('dd', {}, v)];
    gates.custom(h('h2', {}, gone ? 'Migration finished' : 'The old column is back'),
      h('dl', { class: 'facts' },
        fact('Rows', `${fmt(t.n)} in the table, ${fmt(t.m)} with a price pair, ${fmt(t.n - t.m)} left for a person`),
        fact('Ledger', `${plural(l.steps, 'step')}, one entry each. ${plural(b.n, 'backfill batch', 'backfill batches')} changed ${plural(b.rows, 'row')}`),
        fact('Interruptions', `${plural(n('plug.pulled'), 'database kill')}, ${plural(n('tool.adopted'), 'committed step')} adopted instead of run twice, ${n('tool.retry') === 1 ? '1 retry' : fmt(n('tool.retry')) + ' retries'} (from the saved trace)`),
        fact('Archive', `${plural(a.n, 'old value')} kept`)),
      gone ? h('div', { class: 'gate-row' }, h('button', { class: 'btn', 'data-testid': 'undo', onclick: async e => {
        e.currentTarget.disabled = true;
        try { await run.undo(); await repaint(true); await showResult(); status('Undone. The old column is back, rebuilt from the archive and the new pair'); }
        catch (err) { status(`Undo failed: ${err.message}`); showResult(); }
      } }, 'Undo the drop')) : (await hasNewColumns()) ? h('div', { class: 'gate-row' }, h('button', { class: 'btn', 'data-testid': 'undo-all', onclick: async e => {
        e.currentTarget.disabled = true;
        try { await run.undo(); await repaint(true); await showResult(); status('The new columns are gone too. The table is as it was before the run'); }
        catch (err) { status(`Undo failed: ${err.message}`); showResult(); }
      } }, 'Remove the new columns too')) : '');
  } catch (e) { if (e.code !== 'DB_GONE') { console.warn('result', e); status(`Could not read the result: ${e.message}`); } else resultShown = false; }
}

function makeRun() {
  unsub?.();
  run = createRun({ db, model: provider, fallback: rules, trace, faults, runId, goal: GOAL, options: { batchSize: 500, quietMs: 5000, batchDelayMs: DELAY, autoAnswers: null } });
  unsub = run.subscribe(() => update());
  if (window.underpin) window.underpin.run = run;
}
async function go() {
  store.set(KEY_RUN, runId); store.set(KEY_LIVE, provider.live ? '1' : '0');
  busyStart = true; update(); status('Starting');
  gates.render(null);
  const p = run.start(); busyStart = false; update();
  try { await p; } catch (e) { console.warn('run', e); trace.emit('run.failed', { error: e.message }); status(`Stopped: ${e.message}`); $('resume').hidden = false; $('over').hidden = false; return; }
  update(); repaint();
}
async function startOver() {
  $('over').disabled = true; status('Wiping this run');
  try { await run?.stop?.(); } catch { /* it is being thrown away */ }
  const u = new URL(location.href); u.searchParams.set('fresh', '1'); location.href = u.href;
}

// App traffic
let traffic; const apps = { old: false, new: false };
function toggle(which, on = !apps[which]) {
  apps[which] = on;
  which === 'old' ? traffic.setOld(on) : traffic.setNew(on);
  $(which + '-app').setAttribute('aria-checked', String(on));
  if (which === 'old') gates.syncOldApp(on);
}
function paintTraffic(s) {
  $('old-stats').textContent = `${fmt(s.old.ok)} ok, ${fmt(s.old.failed)} failed`;
  $('new-stats').textContent = !apps.new && !s.new.ok ? 'off' : apps.new && !s.new.ok && !s.new.failed ? 'waiting for columns' : `${fmt(s.new.ok)} ok, ${fmt(s.new.failed)} failed`;
  $('gap-stats').textContent = ms(s.maxGapMs || 0);
  $('traffic-note').textContent = s.lastError ? `Last error (${s.lastError.app || 'app'} app): ${s.lastError.message || s.lastError}` : s.whileDbDown ? `${plural(s.whileDbDown, 'request')} could not run while the database was down` : 'Simulated shop traffic, real writes to this database';
}

// Break it
function onDbState(state) {
  document.body.dataset.db = state;
  const dead = state === 'dead';
  field.setDead(dead); $('field-dead').hidden = !dead;
  $('plug-label').textContent = dead ? 'Restore power' : 'Pull the plug';
  $('plug-note').textContent = dead ? 'Reopens Postgres on the files left behind.' : 'Terminates the Postgres worker. No flush.';
  $('dbstate').textContent = `${pgVersion || 'Postgres'} ${({ open: 'open', opening: 'opening', dead: 'killed' })[state] || state}`;
  for (const b of document.querySelectorAll('[data-fault=corrupt]')) b.disabled = dead || !ready;
  if (ready) update();
}
async function plug() {
  const b = $('plug');
  if (db.isOpen) { trace.emit('plug.pulled'); await db.kill(); say('The database process was terminated in the middle of whatever it was doing.'); return; }
  b.disabled = true; reviving = true; update();
  try {
    const t = performance.now(); await db.open();
    say(`Postgres came back in ${ms(performance.now() - t)} and replayed its own log. The kernel reads the ledger to see what had committed.`);
    await repaint(true);
  } catch (e) { say(`Could not reopen: ${e.message}`); }
  finally { reviving = false; b.disabled = false; update(); }
}
const idleNote = () => ['running', 'waiting'].includes(snap.status) ? '' : ' It stays armed until the crew runs.';
const FAULTS = {
  lost_ack: () => { faults.arm({ target: '*effect', kind: 'lost_ack' }); say('Armed. The next write will commit, but the crew will not hear back.' + idleNote()); },
  hang: () => { faults.arm({ target: '*', kind: 'hang' }); say('Armed. The next tool call will hang until its timeout.' + idleNote()); },
  garbage: () => { faults.arm({ target: '*', kind: 'garbage' }); say('Armed. The next tool reply will be nonsense and must be rejected.' + idleNote()); },
  model: () => { faults.arm({ target: 'model', kind: 'error', count: 3 }); say('Armed. The next agent decision will fail three times, then the backup rules decide.' + idleNote()); },
  corrupt: async () => {
    try { const ids = await corruptRows(db, 7); say(ids.length ? `Wrote wrong prices to rows ${ids.join(', ')}. The sync trigger did not see it.` : 'No migrated rows to corrupt yet. Try again once the backfill has started.'); repaint(); }
    catch (e) { say(e.code === '42703' ? 'No migrated rows to corrupt yet. Try again once the backfill has started.' : `Could not corrupt rows: ${e.message}`); }
  },
};

async function detectLive() {
  try {
    const r = await fetch('api/health', { signal: AbortSignal.timeout(4000) });
    const j = r.ok ? await r.json() : null;
    if (j?.capped) {
      liveCapped = true; $('live-wrap').hidden = false; $('live-wrap').lastChild.textContent = ' Live model used up for today'; $('live-toggle').disabled = true;
      return;
    }
    if (!j?.live) return;
    live = createLive({ endpoint: 'api/model', fetch: window.fetch.bind(window), label: `Live model: ${String(j.model || j.provider).split('/').pop()}` });
    $('live-wrap').hidden = false;
    $('live-toggle').addEventListener('change', e => { provider = e.target.checked ? live : rules; $('provider').textContent = provider.label; if (ready) { makeRun(); } });
    // Live is the default when it exists. An unfinished run keeps the kind of agents it was started with.
    const same = !$('resume').hidden && store.get(KEY_LIVE) === '1';
    if (['idle', undefined].includes(snap.status) && ($('run').hidden === false || same)) { $('live-toggle').checked = true; provider = live; $('provider').textContent = live.label; if (ready) makeRun(); }
  } catch { /* no server: rules decide, and the chip already says so */ }
}

async function script(sql) {
  if (typeof sql === 'string') return db.exec(sql);
  for (const s of sql) typeof s === 'string' ? await db.exec(s) : await db.query(s.sql, s.params || []);
}

async function boot() {
  const t0 = performance.now();
  db = openBrowserDb({ name: DB_NAME }); if (db.then) db = await db;
  db.onState = onDbState;
  if (q.get('fresh') === '1') {
    status('Wiping the previous database');
    await db.wipe(); store.del(KEY_RUN); trace.clear(); saved = []; flush(); traceView.clear();
    const u = new URL(location.href); u.searchParams.delete('fresh'); history.replaceState(null, '', u.href);
  }
  status('Starting Postgres in this tab');
  await db.open();
  pgVersion = 'Postgres ' + String((await db.query('show server_version')).rows[0].server_version).split(' ')[0];
  onDbState('open');
  const exists = (await db.query("select to_regclass('public.products') is not null as t")).rows[0].t;
  await script(bootstrapSql());
  if (!exists) { status(`Writing ${fmt(ROWS)} sample products`); await script(seedSql(ROWS)); }
  const last = (await db.query('select run_id, status, epoch from underpin.runs order by created_at desc limit 1')).rows[0];
  runId = last?.run_id || store.get(KEY_RUN) || 'run-' + Date.now().toString(36);
  if (last) storedPlan = (await db.query("select value from underpin.decisions where run_id = $1 and key = 'plan:final'", [runId])).rows[0]?.value?.v ?? null;
  traffic = createTraffic({ db, trace, everyMs: 250 });
  traffic.subscribe(paintTraffic);
  makeRun();
  window.underpin = { db, run, faults, traffic, trace };
  const old = await hasOldColumn();
  toggle('old', old); toggle('new', true); traffic.start(); paintTraffic(traffic.stats());
  initConsole(db, hasOldColumn);
  paintPhases(null, 'idle');
  ready = true;
  await repaint();
  for (const b of document.querySelectorAll('.break button')) b.disabled = false;
  if (last?.status === 'done') {
    $('run').hidden = true; $('over').hidden = false; document.body.dataset.state = 'done';
    status('This run finished earlier. Everything below is read from the database'); paintPhases('done', 'done'); resultShown = true; await showResult();
  } else if (last?.status === 'undone') {
    $('run').hidden = true; $('over').hidden = false; document.body.dataset.state = 'done';
    status('This run was undone earlier. Start over to run it again'); resultShown = true; await showResult();
  } else if (last) {
    $('run').hidden = true; $('resume').hidden = false; $('over').hidden = false; document.body.dataset.state = 'unfinished';
    status('Unfinished run found in the database');
  } else {
    $('run').disabled = false; document.body.dataset.state = 'idle';
    status(`Ready. ${fmt(field.states.length)} rows in Postgres, started in ${ms(performance.now() - t0)}`);
  }
  detectLive();
}

$('run').addEventListener('click', go);
$('resume').addEventListener('click', go);
$('over').addEventListener('click', startOver);
$('plug').addEventListener('click', plug);
$('old-app').addEventListener('click', () => traffic && toggle('old'));
$('new-app').addEventListener('click', () => traffic && toggle('new'));
for (const b of document.querySelectorAll('[data-fault]')) b.addEventListener('click', () => FAULTS[b.dataset.fault]());
paintPhases(null, 'idle');

const guarded = () => boot().catch(e => { console.error(e); document.body.dataset.state = 'boot-failed'; status(`Could not start Postgres in this browser: ${e.message}`); $('over').hidden = false; });
// Two tabs writing one IndexedDB store would corrupt it, so only the lock holder opens it.
if (navigator.locks) {
  navigator.locks.request('underpin-db', { ifAvailable: true }, lock => {
    if (!lock) {
      status('Another tab is driving this database. This tab takes over when that one closes');
      navigator.locks.request('underpin-db', () => { guarded(); return new Promise(() => {}); });
      return;
    }
    guarded();
    return new Promise(() => {});
  });
} else guarded();
