import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256, stableJson } from '../site/src/core/hash.js';
import { check } from '../site/src/core/schema.js';
import { createTrace } from '../site/src/core/trace.js';
import { createFaults } from '../site/src/core/faults.js';
import { createRuntime, coded } from '../site/src/core/runtime.js';
import { runAgent } from '../site/src/agents/agent.js';
import { createLive } from '../site/src/model/live.js';

const OUT = { type: 'object', props: { key: { type: 'string' }, n: { type: 'int' } }, required: ['n'] };
const IN = { type: 'object', props: { limit: { type: 'int', max: 100 } }, extra: false };

/** Fake tools over a fake ledger. */
function rig({ policy, tools: extra = {} } = {}) {
  const trace = createTrace();
  const faults = createFaults({ trace });
  const state = { ledger: null, executed: 0, reads: 0, reconciled: 0, slept: [], now: 0 };
  const commit = () => { state.executed += 1; if (state.ledger) throw coded('42701', 'column already exists'); state.ledger = { key: 'step', n: 1 }; return state.ledger; };
  const tools = {
    read: { name: 'read', input: IN, output: OUT, timeoutMs: 20, run: async () => { state.reads += 1; return { n: 7 }; } },
    effect: {
      name: 'effect', input: IN, output: OUT, effect: true, timeoutMs: 20, run: async () => commit(),
      reconcile: async () => { state.reconciled += 1; return state.ledger; },
    },
    ...(typeof extra === 'function' ? extra(state, commit) : extra),
  };
  const roles = { reader: { tools: Object.keys(tools).filter((t) => !tools[t].effect), resultSchema: OUT, prompt: '' }, op: { tools: Object.keys(tools) } };
  const runtime = createRuntime({
    db: {}, trace, faults, tools, roles, rng: () => 1, policy: { now: () => state.now, ...policy },
    sleep: async (ms) => { state.slept.push(ms); state.now += ms; await new Promise((r) => setTimeout(r, 0)); },
  });
  return { trace, faults, state, runtime, types: () => trace.events.map((e) => e.type), count: (t) => trace.events.filter((e) => e.type === t).length };
}

test('stable JSON and sha256', async () => {
  assert.equal(stableJson({ b: 1, a: [{ d: 1, c: undefined }] }), '{"a":[{"d":1}],"b":1}');
  assert.equal(await sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('schema check reports paths', () => {
  const s = { type: 'object', required: ['a'], extra: false, props: { a: { type: 'array', items: { type: 'int', min: 1 } }, b: { type: 'string', nullable: true, enum: ['x'] } } };
  assert.deepEqual(check(s, { a: [1], b: null }), []);
  assert.deepEqual(check(s, { a: [0], b: 'y', c: 1 }), ['a[0] should be at least 1', 'b should be one of x', 'c is not allowed']);
  assert.deepEqual(check(s, {}), ['a is missing']);
  assert.equal(check({ type: 'int' }, 1.5).length, 1);
});

test('trace continues its sequence after a reload and survives a failing save', () => {
  const t = createTrace({ load: () => [{ seq: 4, type: 'x' }], save: () => { throw new Error('full'); }, clock: () => 9 });
  assert.deepEqual(t.emit('y', { a: 1 }), { seq: 5, t: 9, type: 'y', a: 1 });
});

test('fault wildcards: * is any tool, *effect only effect tools, neither hits the model', () => {
  const f = createFaults();
  f.arm({ target: '*effect', kind: 'error' });
  assert.equal(f.take('read'), null);
  assert.equal(f.take('model'), null);
  assert.equal(f.take('effect', { effect: true }).kind, 'error');
  assert.deepEqual(f.list(), []);
});

test('a denied tool never runs and is not retried', async () => {
  const r = rig();
  await assert.rejects(r.runtime.call('reader', 'effect', {}), { code: 'DENIED' });
  await assert.rejects(r.runtime.call('op', 'constructor', {}), { code: 'DENIED' });
  assert.equal(r.state.executed, 0);
  assert.deepEqual(r.types(), ['tool.denied', 'tool.denied']);
});

test('bad input is refused before the tool runs', async () => {
  const r = rig();
  await assert.rejects(r.runtime.call('op', 'read', { sql: 'drop table x' }), { code: 'CONTRACT' });
  assert.equal(r.state.reads, 0);
});

test('error fault: retried with backoff', async () => {
  const r = rig();
  r.faults.arm({ target: 'read', kind: 'error', count: 2 });
  assert.deepEqual(await r.runtime.call('reader', 'read', {}), { n: 7 });
  assert.deepEqual(r.state.slept, [150, 300]);
  assert.equal(r.state.reads, 1);
});

test('lost_ack on an effect: the work is done once and then adopted from the ledger', async () => {
  const r = rig();
  r.faults.arm({ target: '*effect', kind: 'lost_ack' });
  assert.equal((await r.runtime.call('op', 'effect', {})).n, 1);
  assert.equal(r.state.executed, 1);
  assert.equal(r.trace.events.find((e) => e.type === 'tool.adopted').key, 'step');
  assert.equal(r.trace.events.find((e) => e.type === 'tool.fail').kind, 'LOST_ACK');
});

test('garbage from an effect breaks the output contract, then the ledger is adopted', async () => {
  const r = rig();
  r.faults.arm({ target: 'effect', kind: 'garbage' });
  await r.runtime.call('op', 'effect', {});
  assert.equal(r.state.executed, 1);
  assert.equal(r.trace.events.find((e) => e.type === 'tool.fail').kind, 'BAD_OUTPUT');
});

test('hang ends through the timeout and the retry succeeds', async () => {
  const r = rig();
  r.faults.arm({ target: 'read', kind: 'hang' });
  await r.runtime.call('reader', 'read', {});
  assert.equal(r.trace.events.find((e) => e.type === 'tool.fail').kind, 'TIMEOUT');
});

test('an effect that commits after its timeout is adopted, even when the retry collides with it', async () => {
  let resolveSlow;
  const slow = new Promise((r) => { resolveSlow = r; });
  let calls = 0;
  const r = rig({ tools: (state, commit) => ({
    slow: {
      name: 'slow', input: IN, output: OUT, effect: true, timeoutMs: 20,
      // The first call commits only while the second one is already past its ledger check.
      run: async () => { calls += 1; if (calls === 1) { await slow; return commit(); } resolveSlow(); await new Promise((f) => setTimeout(f, 2)); return commit(); },
      reconcile: async () => state.ledger,
    },
  }) });
  assert.equal((await r.runtime.call('op', 'slow', {})).n, 1);
  assert.deepEqual(r.trace.events.filter((e) => e.type === 'tool.fail').map((e) => e.kind), ['TIMEOUT', '42701']);
  assert.equal(r.count('tool.adopted'), 1);
});

test('DB_GONE and UP001 are rethrown at once and do not trip the breaker', async () => {
  for (const code of ['DB_GONE', 'UP001', '42703']) {
    let runs = 0;
    const r = rig({ tools: { bad: { name: 'bad', input: IN, output: OUT, run: async () => { runs += 1; throw coded(code, 'x'); } } } });
    await assert.rejects(r.runtime.call('op', 'bad', {}), { code });
    assert.equal(runs, 1);
    assert.equal(r.runtime.breakerState().bad?.failures ?? 0, code === '42703' ? 1 : 0);
  }
});

test('lock timeouts are retried', async () => {
  let runs = 0;
  const r = rig({ tools: { lock: { name: 'lock', input: IN, output: OUT, run: async () => { runs += 1; if (runs < 3) throw coded('55P03', 'lock'); return { n: 1 }; } } } });
  await r.runtime.call('op', 'lock', {});
  assert.equal(runs, 3);
});

test('breaker opens after 3 failures, waits for half-open, then closes', async () => {
  const r = rig();
  r.faults.arm({ target: 'read', kind: 'error', count: 3 });
  await r.runtime.call('reader', 'read', {});
  assert.equal(r.count('breaker.open'), 1);
  assert.equal(r.count('breaker.close'), 1);
  assert.equal(r.runtime.breakerState().read.state, 'closed');
  assert.equal(r.state.slept.at(-1), 2400); // 3000 less the 600 ms backoff
});

test('an open breaker uses the fallback tool and clamps its arguments', async () => {
  let got;
  const r = rig({ tools: {
    wide: { name: 'wide', input: { type: 'object', props: { limit: { type: 'int' } } }, output: OUT, fallback: 'narrow', run: async () => ({ n: 1 }) },
    narrow: { name: 'narrow', input: IN, output: OUT, run: async (a) => { got = a; return { n: 2 }; } },
  } });
  r.faults.arm({ target: 'wide', kind: 'error', count: 3 });
  assert.equal((await r.runtime.call('op', 'wide', { limit: 5000 })).n, 2);
  assert.deepEqual(got, { limit: 100 });
});

test('attempts run out with the last error', async () => {
  const r = rig();
  r.faults.arm({ target: 'effect', kind: 'error', count: 9 });
  await assert.rejects(r.runtime.call('op', 'effect', {}), { code: 'INJECTED' });
  assert.equal(r.state.executed, 0);
  assert.equal(r.count('tool.start'), 4);
});

// Agent loop
const scripted = (name, turns, live = false) => ({ name, live, asked: [], async decide(q) { this.asked.push(q); const t = turns[Math.min(this.asked.length, turns.length) - 1]; if (t instanceof Error) throw t; return t; } });
const useRead = { thought: 'look', action: 'tool', tool: 'read', args: {} };
const finish = { thought: 'done', action: 'finish', result: { n: 7 } };
const agentArgs = (r, extra) => ({ role: 'reader', task: 't', context: {}, runtime: r.runtime, trace: r.trace, ctx: {}, sleep: async () => {}, ...extra });

test('agent uses a tool, finishes, and a second pass replays without asking', async () => {
  const r = rig();
  const saved = new Map();
  const memo = async (k, fn) => { if (!saved.has(k)) saved.set(k, await fn()); return saved.get(k); };
  const model = scripted('m', [useRead, finish]);
  assert.deepEqual(await runAgent(agentArgs(r, { model, memo })), { n: 7 });
  assert.deepEqual(model.asked[1].history, [{ tool: 'read', args: {}, output: { n: 7 } }]);
  await runAgent(agentArgs(r, { model, memo }));
  assert.equal(model.asked.length, 2);
  assert.equal(r.state.reads, 1);
});

test('agent: a bad turn is asked again with the errors, then handed to the fallback', async () => {
  const r = rig();
  const model = scripted('live', [{ action: 'finish', result: { n: 'seven' } }], true);
  assert.deepEqual(await runAgent(agentArgs(r, { model, fallback: scripted('rules', [finish]) })), { n: 7 });
  assert.equal(model.asked.length, 2);
  assert.match(model.asked[1].feedback[0], /result\.n should be int/);
  const e = r.trace.events.find((x) => x.type === 'model.fallback');
  assert.equal(`${e.from}>${e.to}`, 'live>rules');
});

test('agent: an outage is retried twice, then the fallback answers', async () => {
  const r = rig();
  const model = scripted('live', [new Error('down')], true);
  await runAgent(agentArgs(r, { model, fallback: scripted('rules', [finish]) }));
  assert.equal(model.asked.length, 3);
});

test('agent: asking for a tool outside the role is denied', async () => {
  const r = rig();
  await runAgent(agentArgs(r, { model: scripted('live', [{ action: 'tool', tool: 'effect', args: {} }, finish], true) }));
  assert.equal(r.count('tool.denied'), 1);
  assert.equal(r.state.executed, 0);
});

test('agent: every model fault kind recovers', async () => {
  for (const kind of ['error', 'hang', 'lost_ack', 'garbage']) {
    const r = rig();
    r.faults.arm({ target: 'model', kind });
    assert.deepEqual(await runAgent(agentArgs(r, { model: scripted('m', [finish]), modelTimeoutMs: 20 })), { n: 7 });
    assert.equal(r.count('model.fail'), 1, kind);
  }
});

test('agent: a wrong choice is feedback for a live model but is hidden from the rules', async () => {
  const r = rig({ tools: { pick: { name: 'pick', input: IN, output: OUT, run: async () => { throw coded('42703', 'no such column'); } } } });
  const live = scripted('live', [{ action: 'tool', tool: 'pick', args: {} }, new Error('down')], true);
  const rules = scripted('rules', [finish]);
  await runAgent(agentArgs(r, { model: live, fallback: rules }));
  assert.deepEqual(live.asked[1].history[0].output, { error: 'no such column' });
  assert.deepEqual(rules.asked[0].history, []);
});

test('agent: a model that never finishes is stopped', async () => {
  const r = rig();
  await assert.rejects(runAgent(agentArgs(r, { model: scripted('m', [useRead]), maxTurns: 3 })), { code: 'MAX_TURNS' });
});

test('live provider parses fenced JSON, reports refusals, sends no system prompt', async () => {
  let sent;
  const reply = (status, body) => async (url, init) => { sent = { url, body: JSON.parse(init.body) }; return new Response(JSON.stringify(body), { status }); };
  const ask = { role: 'reader', task: 't', context: {}, history: [], turn: 1 };
  const ok = createLive({ endpoint: 'http://x', fetch: reply(200, { content: '```json\n{"action":"finish"}\n```' }) });
  assert.equal((await ok.decide(ask)).action, 'finish');
  assert.equal(sent.url, 'http://x/api/model');
  assert.deepEqual(Object.keys(sent.body), ['role', 'messages']);
  await assert.rejects(createLive({ fetch: reply(200, { content: 'sorry' }) }).decide(ask), { code: 'CONTRACT' });
  await assert.rejects(createLive({ fetch: reply(503, { error: 'no key' }) }).decide(ask), { code: 'MODEL_HTTP', final: true });
});
