import { bootstrapSql } from './db/schema.js';
import { compileOp, driftSql, schemaFingerprint } from './tools/compile.js';
import { CURRENCIES, TRANSFORMS } from './tools/transforms.js';
import { TOOLS, batchRanges } from './tools/registry.js';
import { ROLES } from './agents/roles.js';
import { runAgent } from './agents/agent.js';
import { createRuntime } from './core/runtime.js';
import { createTrace } from './core/trace.js';
import { createFaults } from './core/faults.js';
import { sha256, stableJson } from './core/hash.js';

/**
 * The kernel. Agents propose; this file decides what runs, in what order, and refuses when the data disagrees.
 * Nothing needed for a resume lives in memory: each phase is derived from the decisions and ledger tables.
 */

const SAMPLE_LIMIT = 2000;
const MAX_ROUNDS = 4;
const MAX_REPAIRS = 8;
const REPAIR_IDS = 1000;

class Stopped extends Error {}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isGone = (err) => err?.code === 'DB_GONE';

/** Kernel assertions arrive as `CODE: detail` with SQLSTATE UP001, sometimes wrapped by the runtime. */
function refusal(err) {
  for (let e = err; e; e = e.cause) {
    const m = /\b(DRIFT|OLD_APP_ACTIVE|APPROVAL|FENCED)\b:?\s*([\s\S]*)/.exec(e.message ?? '');
    if (m) return { code: m[1], detail: m[2] || m[1] };
  }
  return null;
}

export function createRun({
  db, model, fallback, trace = createTrace({}), faults = createFaults({ trace }),
  runId, goal = 'Split products.price into price_minor and price_currency', policy, options = {}, gates = {},
}) {
  const opts = { batchSize: 500, quietMs: 5000, batchDelayMs: 0, autoAnswers: null, sampleLimit: SAMPLE_LIMIT, approvalTtlMs: 600000, ...options };
  const auto = opts.autoAnswers ?? {};
  const runtime = createRuntime({ db, trace, faults, tools: TOOLS, roles: ROLES, policy });
  const listeners = new Set();
  const answers = new Map();
  const state = {
    runId, status: 'idle', phase: null, plan: null, rounds: 0, batches: { done: 0, total: 0 }, gate: null, epoch: 0,
    survey: null, review: null, verify: null, rehearsal: null, error: null,
  };
  const ctx = { db, runId, epoch: 0, schema: 'public', table: 'products', plan: null };
  let stopping = false;
  let running = null;
  let undoing = false;
  // Counts start and stop requests, so a queued start gives way to anything asked for after it.
  let request = 0;

  const snapshot = () => ({ ...state, batches: { ...state.batches }, gate: state.gate && { ...state.gate } });
  const set = (patch) => {
    Object.assign(state, patch);
    for (const fn of listeners) fn(snapshot());
  };
  const checkpoint = () => { if (stopping) throw new Stopped(); };

  // ---- saved decisions -------------------------------------------------

  async function recall(key) {
    const { rows } = await db.query('select value from underpin.decisions where run_id = $1 and key = $2', [runId, key]);
    return rows.length ? rows[0].value.v : undefined;
  }

  async function record(key, value) {
    await db.tx([
      { sql: 'select underpin.fence($1, $2)', params: [runId, ctx.epoch] },
      {
        sql: `insert into underpin.decisions (run_id, key, value) values ($1, $2, $3::jsonb)
              on conflict (run_id, key) do update set value = excluded.value`,
        params: [runId, key, JSON.stringify({ v: value ?? null })],
      },
    ]);
    return value;
  }

  /** Runs `fn` once per run and key, across restarts. */
  async function memo(key, fn) {
    checkpoint();
    const saved = await recall(key);
    if (saved !== undefined) return saved;
    const value = await fn();
    await record(key, value);
    return value;
  }

  async function ledgerKeys() {
    const { rows } = await db.query('select step_key from underpin.ledger where run_id = $1', [runId]);
    return new Set(rows.map((r) => r.step_key));
  }

  // ---- phases ----------------------------------------------------------

  async function phase(name) {
    checkpoint();
    if (state.phase === name) return;
    set({ phase: name });
    trace.emit('run.phase', { phase: name });
    await db.query('update underpin.runs set status = $2, updated_at = clock_timestamp() where run_id = $1 and epoch = $3', [runId, name, ctx.epoch]);
  }

  const agent = (role, scope, task, context, { accept, by = model } = {}) => runAgent({
    role, task, context, model: by, fallback, runtime, ctx, trace, accept, maxTurns: 10,
    memo: (key, fn) => memo(`agent:${role}:${scope}:${key}`, fn),
  });
  const operate = (op) => runtime.call('operator', 'apply_op', { op }, ctx);

  async function surveyPhase() {
    await phase('survey');
    const survey = await memo('survey', async () => {
      const { columns } = await runtime.call('surveyor', 'inspect_schema', {}, ctx);
      if (columns.some((c) => c.name === 'price_minor' || c.name === 'price_currency')) {
        throw new Error('The table already has price_minor or price_currency, perhaps from an earlier run. Remove them first');
      }
      const { dependents } = await runtime.call('reviewer', 'check_dependents', {}, ctx);
      if (dependents.length) {
        throw new Error(`The drop would lose or trip over ${dependents.map((d) => `${d.kind} ${d.name}`).join(', ')}. This kernel does not carry those over, so move them first`);
      }
      const profile = await runtime.call('surveyor', 'profile_column', { column: 'price', limit: opts.sampleLimit }, ctx);
      const decimals = profile.shapes.some((s) => /^[9,.]*[.,]99$/.test(s.shape));
      // The compiled operations are written for products(id, price); anything else is out of scope.
      const accept = (r) => {
        if (r.column !== 'price' || r.key !== 'id') return `column must be price and key must be id, not ${r.column} and ${r.key}`;
        if (decimals && CURRENCIES[r.defaultCurrency] === 0) return `bare prices have decimals, and ${r.defaultCurrency} has none`;
        return null;
      };
      const result = await agent('surveyor', '0', 'Find the price column and describe the shapes it holds.', { goal, table: 'products', column: 'price', sampleLimit: opts.sampleLimit }, { accept });
      return { ...result, sampled: profile.sampled, shapes: profile.shapes };
    });
    set({ survey });
    return survey;
  }

  /** The kernel's own reading of a dry run: rows a known transform could read but nobody has planned for. */
  const uncovered = (dry, plan) => dry.unmappedShapes
    .map((s) => ({ ...s, suggest: s.candidates.find((id) => !plan.transforms.includes(id)) ?? null }))
    .filter((s) => s.suggest && !plan.askHuman.includes(s.suggest))
    .map(({ shape, count, example, suggest }) => ({ shape, count, example, suggest, needsHuman: TRANSFORMS[suggest].ambiguous }));

  async function planPhase(survey) {
    let previousPlan = null;
    let findings = [];
    const rounds = [];
    const lastRound = model.live && fallback ? MAX_ROUNDS * 2 : MAX_ROUNDS;
    for (let round = 1; round <= lastRound; round += 1) {
      const by = round > MAX_ROUNDS ? fallback : model;
      if (round === MAX_ROUNDS + 1) {
        trace.emit('model.fallback', { agent: 'planner', from: model.name, to: fallback.name, reason: `no plan passed review in ${MAX_ROUNDS} rounds` });
        previousPlan = null;
        findings = [];
      }
      await phase('plan');
      const plan = await memo(`plan:${round}`, async () => {
        const proposed = await agent('planner', round, 'Choose the transforms for this column.', {
          goal, round, shapes: survey.shapes, concerns: survey.concerns, defaultCurrency: survey.defaultCurrency,
          batchSize: opts.batchSize, findings, previousPlan,
        }, { by });
        if (proposed.defaultCurrency !== survey.defaultCurrency) {
          trace.emit('kernel.refuse', { code: 'CURRENCY', detail: `The planner wanted bare prices in ${proposed.defaultCurrency}, but the survey says ${survey.defaultCurrency}, so that stays` });
        }
        // Policy, whatever the model said: ambiguous readings always go to a person, and code_prefix is always present.
        const all = [...new Set([...proposed.transforms, ...proposed.askHuman, 'code_prefix'])];
        const unsure = (id) => TRANSFORMS[id].ambiguous;
        return { ...proposed, defaultCurrency: survey.defaultCurrency, transforms: all.filter((id) => !unsure(id)), askHuman: all.filter(unsure) };
      });
      set({ plan });
      await phase('review');
      const review = await memo(`review:${round}`, async () => {
        const said = await agent('reviewer', round, 'Try to break this plan with a dry run over every row.', { goal, round, plan }, { by });
        const dry = await runtime.call('reviewer', 'dry_run_plan', { transforms: plan.transforms, defaultCurrency: plan.defaultCurrency }, ctx);
        const missed = uncovered(dry, plan);
        if (said.verdict === 'approve' && missed.length) {
          trace.emit('kernel.refuse', { code: 'REVIEW_OVERRIDE', detail: `The reviewer approved, but ${missed.length} shapes with a known transform are still unmapped` });
          return { ...said, verdict: 'reject', findings: missed, overridden: true, dryRun: dry };
        }
        return { ...said, dryRun: dry };
      });
      rounds.push({ round, plan, review });
      set({ review, rounds: round, history: [...rounds] });
      if (review.verdict === 'approve') return { plan, review };
      // A rejection with nothing to act on cannot improve the plan, so the dry run settles it.
      if (!uncovered(review.dryRun, plan).length && !review.findings.some((f) => f.suggest && !plan.transforms.includes(f.suggest) && !plan.askHuman.includes(f.suggest))) {
        trace.emit('kernel.refuse', { code: 'REVIEW_OVERRIDE', detail: 'The reviewer rejected, but the dry run shows no row that another transform could read' });
        return { plan, review };
      }
      previousPlan = plan;
      findings = review.findings;
    }
    throw new Error(`No plan passed review in ${MAX_ROUNDS} rounds`);
  }

  /** Waits for a person. The answer stays queued until the caller has stored it, so a crash cannot lose it. */
  async function waitFor(gate, card, autoValue) {
    if (!answers.has(gate) && autoValue !== undefined && autoValue !== null) answers.set(gate, autoValue);
    set({ status: 'waiting', gate: { name: gate, card } });
    trace.emit('approval.request', { gate, card });
    trace.emit('run.wait', { gate });
    while (!answers.has(gate)) {
      checkpoint();
      if (!db.isOpen) throw Object.assign(new Error('The database went away while waiting'), { code: 'DB_GONE' });
      await sleep(25);
    }
    set({ status: 'running', gate: null });
    return answers.get(gate);
  }

  async function askPhase(plan, review) {
    const open = plan.askHuman.filter((id) => TRANSFORMS[id].ambiguous && !plan.transforms.includes(id));
    if (!open.length) return plan;
    await phase('ask');
    let value = await recall('gate:ambiguous');
    if (value === undefined) {
      const shapes = review.dryRun.unmappedShapes.filter((s) => s.candidates.some((id) => open.includes(id)));
      value = await waitFor('ambiguous', {
        transforms: open, shapes, rows: shapes.reduce((sum, s) => sum + s.count, 0), example: shapes[0]?.example ?? null,
        question: `Does "${shapes[0]?.example ?? '1,250'}" mean one thousand two hundred and fifty, or should these rows wait for a person?`,
        options: [
          { value: 'thousands', label: 'Read the comma as a thousands separator' },
          { value: 'quarantine', label: 'Leave these rows out for a person' },
        ],
      }, gates.ambiguous ?? auto.ambiguous);
      await record('gate:ambiguous', value);
      answers.delete('ambiguous');
      trace.emit('approval.granted', { gate: 'ambiguous', value });
    }
    return value === 'thousands' ? { ...plan, transforms: [...plan.transforms, ...open] } : plan;
  }

  async function backfillPhase(done) {
    await phase('backfill');
    // Rows inserted after this point are filled by the trigger, so the batches are fixed once.
    const ranges = await memo('backfill:ranges', () => batchRanges(db, 'public.products', ctx.plan.batchSize));
    const total = ranges.length;
    const pending = ranges.filter((b) => !done.has(`backfill:${b.from}-${b.to}`));
    set({ batches: { done: total - pending.length, total } });
    for (const b of pending) {
      checkpoint();
      await operate({ type: 'backfill_batch', ...b });
      set({ batches: { done: state.batches.done + 1, total } });
      if (opts.batchDelayMs) await sleep(opts.batchDelayMs);
    }
  }

  async function verifyPhase() {
    await phase('verify');
    for (let tries = 0; tries <= MAX_REPAIRS; tries += 1) {
      const round = (await recall('verify:round')) ?? 0;
      const verdict = await memo(`verify:${round}`, async () => {
        const said = await agent('verifier', round, 'Compare every migrated row with its original text.', { goal, round });
        const facts = await runtime.call('verifier', 'verify_full', {}, ctx);
        if (said.verdict === 'pass' && facts.drift > 0) {
          trace.emit('kernel.refuse', { code: 'VERIFY_OVERRIDE', detail: `The verifier passed, but ${facts.drift} rows differ` });
        }
        return { ...said, ...facts, verdict: facts.drift > 0 ? 'repair' : 'pass' };
      });
      set({ verify: verdict });
      if (verdict.verdict === 'pass') return;
      if (tries === MAX_REPAIRS) break;
      // Saved before the repair so a retry after a crash compiles the same operation.
      const ids = await memo(`repair:${round}:ids`, async () => (await db.query(driftSql(ctx))).rows.slice(0, REPAIR_IDS).map((r) => Number(r.id)));
      if (ids.length) await operate({ type: 'repair_rows', ids, round });
      await record('verify:round', round + 1);
    }
    throw new Error(`Rows still differ after ${MAX_REPAIRS} repairs; something keeps writing wrong values`);
  }

  async function constrainPhase(done) {
    await phase('constrain');
    if (!done.has('constrain:add')) await operate({ type: 'add_pair_check' });
    if (!done.has('constrain:validate')) await operate({ type: 'validate_pair_check' });
  }

  // ---- contract --------------------------------------------------------

  async function buildCard() {
    const compiled = compileOp({ type: 'contract', approvalHash: '', quietMs: opts.quietMs }, ctx);
    const sql = compiled.statements.map((s) => s.sql);
    const fingerprint = await schemaFingerprint(db, ctx);
    const { rows: [c] } = await db.query(
      `select count(*)::int as rows, count(*) filter (where price_minor is null)::int as quarantined from public.products`);
    const currencies = await db.query('select price_currency as currency, count(*)::int as rows from public.products where price_minor is not null group by 1 order by 2 desc');
    const { rows: [bare] } = await db.query(`select count(*)::int as rows from public.products where price_minor is not null and price !~* '[a-z]'`);
    const examples = await db.query('select id, price from public.products where price_minor is null order by id limit 8');
    const { dependents } = await runtime.call('reviewer', 'check_dependents', {}, ctx);
    const oldWriters = await runtime.call('operator', 'old_writers', { quietMs: opts.quietMs }, ctx);
    const quarantined = Number(c.quarantined);
    const hash = await sha256(stableJson({ runId, sql, plan: ctx.plan, fingerprint, quarantined }));
    return {
      sql, lock: compiled.lock, lockNote: compiled.lockNote, rows: Number(c.rows), quarantined,
      quarantineExamples: examples.rows.map((r) => ({ id: Number(r.id), price: r.price })),
      plan: ctx.plan, currencies: currencies.rows, bareRows: Number(bare.rows),
      dependents, oldWriters, reversible: compiled.reversible, rehearsal: state.rehearsal, hash, fingerprint,
      note: `Drops the old column after a final check of every row. ${quarantined} rows stay without a parsed price; their text is kept in the archive.`,
    };
  }

  async function storedApproval() {
    const { rows } = await db.query(
      `select hash, expires_at <= clock_timestamp() as expired from underpin.approvals
        where run_id = $1 and gate = 'contract' and approved_at is not null and used_at is null and voided_at is null
        order by approved_at desc limit 1`, [runId]);
    return rows[0] ?? null;
  }

  async function voidApproval(hash, reason) {
    // An answer still queued in memory was for the approval that is now void.
    answers.delete('contract');
    await db.query(
      `update underpin.approvals set voided_at = clock_timestamp(), void_reason = $3
        where run_id = $1 and gate = 'contract' and hash = $2 and used_at is null`, [runId, hash, reason]);
    trace.emit('approval.void', { gate: 'contract', reason, hash });
  }

  async function storeApproval(hash) {
    await db.tx([
      { sql: 'select underpin.fence($1, $2)', params: [runId, ctx.epoch] },
      {
        sql: `insert into underpin.approvals (run_id, gate, hash, approved_at, expires_at)
              values ($1, 'contract', $2, clock_timestamp(), clock_timestamp() + $3::int * interval '1 millisecond')
              on conflict (run_id, gate, hash) do update
                set approved_at = excluded.approved_at, expires_at = excluded.expires_at, voided_at = null, void_reason = null
              where underpin.approvals.used_at is null`,
        params: [runId, hash, opts.approvalTtlMs],
      },
    ]);
  }

  async function waitForQuiet() {
    trace.emit('run.wait', { gate: 'quiet' });
    for (;;) {
      checkpoint();
      const { recent } = await runtime.call('operator', 'old_writers', { quietMs: opts.quietMs }, ctx);
      if (!recent) return;
      await sleep(Math.min(500, Math.max(50, opts.quietMs / 4)));
    }
  }

  async function contractPhases() {
    for (;;) {
      checkpoint();
      // A contract that outlived its timeout may have committed in the meantime.
      if ((await ledgerKeys()).has('contract:drop')) {
        if (await lostOwnership()) throw new Error('FENCED: another process finished this run');
        return;
      }
      const card = await buildCard();
      const approval = await storedApproval();
      if (approval) answers.delete('contract');
      if (approval && (approval.expired || approval.hash !== card.hash)) {
        await voidApproval(approval.hash, approval.expired ? 'The approval expired' : 'The table or the plan changed after approval');
        continue;
      }
      if (!approval) {
        await phase('approve');
        const hash = await waitFor('contract', card, gates.contract || auto.contract || auto.approve ? card.hash : null);
        await storeApproval(hash);
        answers.delete('contract');
        trace.emit('approval.granted', { gate: 'contract', hash });
        // Loop again so the hash is recomputed from the database as it is now, not as it was on the card.
        continue;
      }
      await phase('contract');
      try {
        await operate({ type: 'contract', approvalHash: card.hash, quietMs: opts.quietMs });
        return;
      } catch (err) {
        const no = isGone(err) ? null : refusal(err);
        if (!no || no.code === 'FENCED') throw err;
        trace.emit('kernel.refuse', no);
        if (no.code === 'OLD_APP_ACTIVE') await waitForQuiet();
        if (no.code === 'APPROVAL') await voidApproval(card.hash, 'The approval was no longer valid');
        if (no.code === 'DRIFT') {
          await voidApproval(card.hash, 'Rows changed after approval');
          await record('verify:round', ((await recall('verify:round')) ?? 0) + 1);
          await verifyPhase();
        }
      }
    }
  }

  // ---- driver ----------------------------------------------------------

  /** Takes ownership: any older process holding this run id fails its next fence check. */
  async function claim(isRestart) {
    await db.exec(bootstrapSql());
    const { rows: [row] } = await db.query(
      `insert into underpin.runs (run_id, goal, status, epoch, holder) values ($1, $2, 'survey', 1, $3)
       on conflict (run_id) do update set epoch = underpin.runs.epoch + 1, holder = excluded.holder, updated_at = clock_timestamp()
       returning epoch`, [runId, goal, crypto.randomUUID()]);
    ctx.epoch = Number(row.epoch);
    set({ epoch: ctx.epoch, status: 'running', error: null });
    const committed = await ledgerKeys();
    if (ctx.epoch === 1) trace.emit('run.start', { runId, goal, provider: model.label });
    else {
      if (!isRestart) trace.emit('run.resume', { runId, epoch: ctx.epoch, provider: model.label });
      trace.emit('kernel.reconcile', { committed: committed.size, next: nextStep(committed) });
    }
  }

  function nextStep(done) {
    if (done.has('contract:drop')) return 'done';
    if (done.has('constrain:validate')) return 'approve';
    if (done.has('constrain:add')) return 'constrain:validate';
    if (done.has('expand:trigger')) return 'backfill';
    if (done.has('expand:functions')) return 'expand:trigger';
    if (done.has('expand:add_columns')) return 'expand:functions';
    return [...done].some((k) => k.startsWith('rehearse:')) ? 'expand:add_columns' : 'survey';
  }

  async function drive() {
    const past = await ledgerKeys();
    if (past.has('rollback:expand')) throw new Error('This run was undone. Start a new run to try again');
    if (past.has('undo:contract')) throw new Error('This run was undone: the old column is back, and the new columns are still there. Undo once more to remove them before a new run');
    const survey = await surveyPhase();
    const { plan: reviewed, review } = await planPhase(survey);
    const plan = await askPhase(reviewed, review);
    ctx.plan = { transforms: plan.transforms, defaultCurrency: plan.defaultCurrency, batchSize: plan.batchSize };
    set({ plan });
    await memo('plan:final', async () => ctx.plan);
    let done = await ledgerKeys();
    ctx.rows = Number((await db.query('select count(*)::int as n from public.products')).rows[0].n);
    if (!done.has('expand:add_columns')) await phase('rehearse');
    const rehearsal = await memo('rehearsal', () => runtime.call('operator', 'rehearse', ctx.plan, ctx));
    set({ rehearsal });
    if (!rehearsal.ok) throw new Error(`The rehearsal did not come back clean: ${rehearsal.drift} rows differed`);
    if (!done.has('contract:drop')) {
      if (!done.has('expand:trigger')) {
        await phase('expand');
        for (const [key, type] of [['expand:add_columns', 'add_columns'], ['expand:functions', 'create_parse_functions'], ['expand:trigger', 'create_sync_trigger']]) {
          checkpoint();
          if (!done.has(key)) await operate({ type });
        }
      }
      await backfillPhase(done);
      await verifyPhase();
      done = await ledgerKeys();
      await constrainPhase(done);
      await contractPhases();
    } else {
      const total = (await recall('backfill:ranges'))?.length ?? 0;
      set({ batches: { done: total, total }, verify: (await recall(`verify:${(await recall('verify:round')) ?? 0}`)) ?? null });
    }
    await phase('done');
    set({ status: 'done', gate: null });
    trace.emit('run.done', { runId, epoch: ctx.epoch });
  }

  async function lostOwnership() {
    try {
      const { rows } = await db.query('select epoch from underpin.runs where run_id = $1', [runId]);
      return rows.length > 0 && Number(rows[0].epoch) !== ctx.epoch;
    } catch {
      return false;
    }
  }

  async function loop() {
    stopping = false;
    let restart = false;
    for (;;) {
      try {
        checkpoint();
        await claim(restart);
        set({ phase: null });
        await drive();
        return snapshot();
      } catch (err) {
        if (err instanceof Stopped || (stopping && isGone(err))) {
          set({ status: 'idle', gate: null });
          return snapshot();
        }
        if (!isGone(err)) {
          // Reads are not fenced, so an outdated process can also fail on a table the new owner has moved on.
          const fenced = refusal(err)?.code === 'FENCED' || await lostOwnership();
          const message = fenced ? 'Another process took over this run, so this one stopped' : err.message;
          if (fenced) trace.emit('kernel.refuse', { code: 'FENCED', detail: message });
          set({ status: 'failed', gate: null, error: message });
          trace.emit('run.failed', { error: message });
          return snapshot();
        }
        await waitForDb();
        restart = true;
      }
    }
  }

  const waitForDb = async () => {
    set({ status: 'dead', gate: null });
    trace.emit('db.dead', {});
    const since = Date.now();
    while (!db.isOpen && !stopping) await sleep(100);
    if (!stopping) trace.emit('db.open', { ms: Date.now() - since });
  };

  /** Same recovery as a run: a kill in the middle is waited for, and the ledger decides whether the undo already happened. */
  async function undoLoop() {
    stopping = false;
    const before = state.status;
    let type = null;
    for (;;) {
      try {
        const done = await ledgerKeys();
        if (!done.has('expand:add_columns')) throw new Error('Nothing has been changed yet, so there is nothing to undo');
        // A second undo, after the old column is back, also takes the new columns away.
        type ??= done.has('contract:drop') && !done.has('undo:contract') ? 'undo_contract' : 'rollback_expand';
        await claim(true);
        ctx.plan ??= (await recall('plan:final')) ?? null;
        const result = await operate({ type });
        await db.query("update underpin.runs set status = 'undone', updated_at = clock_timestamp() where run_id = $1 and epoch = $2", [runId, ctx.epoch]);
        set({ status: 'idle', undone: type });
        return result;
      } catch (err) {
        if (!isGone(err)) {
          set({ status: before, error: err.message });
          throw err;
        }
        await waitForDb();
        if (stopping) throw err;
      }
    }
  }

  function occupy(work) {
    const slot = work.finally(() => { if (running === slot) running = null; });
    running = slot;
    return slot;
  }

  /** One activity at a time: a start during a stop or an undo waits for it to finish. */
  function start() {
    if (running && !stopping && !undoing) return running;
    request += 1;
    const mine = request;
    if (running) return running.catch(() => {}).then(() => (mine === request ? start() : snapshot()));
    return occupy(loop());
  }

  return {
    start,
    /** Stops at the next safe point and resolves once nothing is in flight. */
    async stop() {
      request += 1;
      stopping = true;
      while (running) await running.catch(() => {});
      return snapshot();
    },
    snapshot,
    answer(gate, value) {
      if (gate === 'contract') return this.approve(value);
      if (gate !== 'ambiguous' || !['thousands', 'quarantine'].includes(value)) throw new Error(`Not a valid answer for ${gate}: ${value}`);
      if (state.gate?.name !== gate) throw new Error('Nothing is waiting for that answer');
      answers.set(gate, value);
      return undefined;
    },
    approve(hash) {
      const card = state.gate?.name === 'contract' ? state.gate.card : null;
      if (!card || hash !== card.hash) throw new Error('That approval does not match the change now on the table');
      answers.set('contract', hash);
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    /** Puts the old column back from the archive after a contract, or removes the new columns before one. */
    undo() {
      if (undoing) return running;
      undoing = true;
      request += 1;
      stopping = true;
      const before = running;
      return occupy((async () => {
        await before?.catch(() => {});
        try { return await undoLoop(); } finally { undoing = false; }
      })());
    },
  };
}
