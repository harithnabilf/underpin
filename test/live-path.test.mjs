/**
 * The live path end to end: live.js -> worker/index.js -> provider HTTP call -> agent loop -> database.
 * Only the provider's HTTP answer is stubbed, so this shows the wiring works. It says nothing about how well a real model decides.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { openNodeDb } from '../site/src/db/node.js';
import { bootstrapSql, seedSql } from '../site/src/db/schema.js';
import { createTrace } from '../site/src/core/trace.js';
import { createFaults } from '../site/src/core/faults.js';
import { createRules } from '../site/src/model/rules.js';
import { createLive } from '../site/src/model/live.js';
import { createRun } from '../site/src/orchestrator.js';
import worker from '../worker/index.js';

async function crewWith(answer) {
  const db = openNodeDb();
  await db.open();
  await db.exec(bootstrapSql());
  await db.exec(seedSql(1500));
  const rules = createRules();
  let turn = null;
  const sent = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    sent.push({ url: String(url), auth: new Headers(init.headers).get('authorization'), body });
    const content = await answer(() => rules.decide(turn));
    return Response.json({ choices: [{ message: { content } }], usage: { total_tokens: 1 } });
  };
  const env = { GROQ_API_KEY: 'test-key' };
  let ip = 0;
  const live = createLive({
    endpoint: 'http://local.test',
    fetch: (url, init) => worker.fetch(new Request(url, { ...init, headers: { ...init.headers, 'cf-connecting-ip': `10.0.0.${ip++ % 250}` } }), env, {}),
  });
  const model = { ...live, decide: (args) => { turn = args; return live.decide(args); } };
  const trace = createTrace({});
  const run = createRun({
    db, model, fallback: rules, trace, faults: createFaults({ trace }), runId: 'live-1', goal: 'test',
    options: { batchSize: 500, quietMs: 0, sampleLimit: 300, autoAnswers: { ambiguous: 'thousands', contract: true } },
  });
  try { await run.start(); } finally { globalThis.fetch = realFetch; }
  await db.close();
  return { trace, run, sent };
}

test('a run driven through the server file finishes and every turn is marked live', async () => {
  const { trace, run, sent } = await crewWith(async (decide) => `\`\`\`json\n${JSON.stringify(await decide())}\n\`\`\``);
  assert.equal(run.snapshot().status, 'done');
  assert.ok(sent.length >= 8);
  assert.ok(sent.every((s) => s.url.startsWith('https://api.groq.com/') && s.auth === 'Bearer test-key'));
  assert.ok(trace.events.filter((e) => e.type === 'agent.finish').every((e) => e.provider === 'live'));
  assert.equal(trace.events.filter((e) => e.type === 'model.fallback').length, 0);
});

test('two slips with one reading are read: the tool name as the action, and a result without its turn', async () => {
  const { trace, run } = await crewWith(async (decide) => {
    const { action, tool, args, result } = await decide();
    return JSON.stringify(action === 'finish' ? result : { action: tool, args });
  });
  assert.equal(run.snapshot().status, 'done');
  assert.equal(trace.events.filter((e) => ['model.fail', 'model.fallback'].includes(e.type)).length, 0);
});

test('a bare object that is not a full result is still refused', async () => {
  const { trace } = await crewWith(async (decide) => {
    const { action, result, ...rest } = await decide();
    return JSON.stringify(action === 'finish' ? { verdict: 'approve' } : { action, ...rest });
  });
  assert.ok(trace.events.some((e) => e.type === 'model.fail' && /action is missing/.test(e.error)));
  assert.ok(trace.events.some((e) => e.type === 'model.fallback'));
});

test('a model that only talks nonsense is replaced by the rules and the run still finishes', async () => {
  const { trace, run } = await crewWith(async () => 'Sure! Here is SQL: DROP TABLE products;');
  assert.equal(run.snapshot().status, 'done');
  assert.ok(trace.events.some((e) => e.type === 'model.fallback' && e.to === 'rules'));
});
