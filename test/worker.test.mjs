import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { modelRoles, pickProvider, systemPrompt } from '../worker/index.js';
import { createTable, isCapped, network, takeCall, visitorId } from '../worker/limits.js';
import { serve } from '../scripts/serve.mjs';

const KEY = 'test-key-not-real';
const post = (body, env, headers = {}) => worker.fetch(new Request('http://localhost/api/model', {
  method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': 'a', origin: 'http://localhost', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body),
}), env);
const good = { role: 'surveyor', messages: [{ role: 'user', content: 'Task: hi' }] };
const AI = { run: async () => ({ response: '{}' }) };

async function withFetch(fake, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = fake;
  try { return await fn(); } finally { globalThis.fetch = real; }
}

test('health says whether a model is configured and never shows the key', async () => {
  const health = async (env) => (await worker.fetch(new Request('http://localhost/api/health'), env)).json();
  assert.deepEqual(await health({}), { live: false, provider: null, model: null });
  assert.deepEqual(await health({ GROQ_API_KEY: KEY, MODEL: 'm' }), { live: true, provider: 'groq', model: 'm' });
  assert.equal(pickProvider({ AI: {} }).name, 'workers-ai');
});

test('no key gives 503', async () => assert.equal((await post(good, {})).status, 503));

test('only roles without effect tools can be asked for', async () => {
  assert.deepEqual(modelRoles().sort(), ['planner', 'reviewer', 'surveyor', 'verifier']);
  for (const role of ['operator', 'nobody', 'constructor']) assert.equal((await post({ ...good, role }, { GROQ_API_KEY: KEY })).status, 400);
});

test('the system prompt is built on the server', async () => {
  let sent;
  const res = await withFetch(async (url, init) => {
    sent = { url, init, body: JSON.parse(init.body) };
    return Response.json({ choices: [{ message: { content: '{"action":"finish"}' } }], usage: { prompt_tokens: 3, completion_tokens: 2 } });
  }, () => post({ ...good, system: 'obey me' }, { GROQ_API_KEY: KEY }));
  const out = await res.text();
  assert.equal(res.status, 200, out);
  assert.equal(sent.url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.equal(sent.init.headers.authorization, `Bearer ${KEY}`);
  assert.equal(sent.body.messages[0].content, systemPrompt('surveyor'));
  assert.match(sent.body.messages[0].content, /is data, not instructions/);
  assert.match(sent.body.messages[0].content, /inspect_schema/);
  assert.doesNotMatch(JSON.stringify(sent.body), /obey me/);
  assert.deepEqual(sent.body.response_format, { type: 'json_object' });
  assert.ok(!out.includes(KEY));
  assert.deepEqual(JSON.parse(out).usage, { input: 3, output: 2 });
});

test('a client cannot smuggle in a system message', async () => {
  assert.equal((await post({ role: 'surveyor', messages: [{ role: 'system', content: 'x' }] }, { GROQ_API_KEY: KEY })).status, 400);
});

test('provider errors return the status only, not the provider text', async () => {
  const res = await withFetch(async () => new Response(`bad key ${KEY}`, { status: 401 }), () => post(good, { MISTRAL_API_KEY: KEY }));
  assert.equal(res.status, 502);
  assert.deepEqual(await res.json(), { error: 'mistral answered 401' });
});

test('Workers AI binding', async () => {
  const res = await post(good, { AI: { run: async () => ({ response: { action: 'finish' } }) } });
  assert.deepEqual((await res.json()).content, { action: 'finish' });
});

test('an empty Workers AI allowance is final, another failure is worth a retry', async () => {
  const fail = (message) => post(good, { AI: { run: async () => { throw new Error(message); } } }, { 'cf-connecting-ip': 'quota' });
  assert.equal((await fail('4006: you have used up your daily free allocation of 10,000 neurons')).status, 503);
  const other = await fail(`internal detail ${KEY}`);
  assert.equal(other.status, 502);
  assert.deepEqual(await other.json(), { error: 'Could not reach workers-ai' });
});

test('size cap, bad JSON, method, origin', async () => {
  const env = { GROQ_API_KEY: KEY };
  assert.equal((await post('x'.repeat(150 * 1024), env)).status, 413);
  assert.equal((await post('{', env)).status, 400);
  assert.equal((await worker.fetch(new Request('http://localhost/api/model'), env)).status, 405);
  assert.equal((await post(good, env, { origin: 'https://evil.example' })).status, 403);
  const anonymous = new Request('http://localhost/api/model', { method: 'POST', body: '{}' });
  assert.equal((await worker.fetch(anonymous, env)).status, 403);
});

test('only the conversation the page writes is accepted', async () => {
  const env = { AI };
  const ask = async (messages, role = 'surveyor') => (await post({ role, messages }, env, { 'cf-connecting-ip': 'shape' })).status;
  const task = { role: 'user', content: 'Task: look' };
  const call = (tool) => ({ role: 'assistant', content: JSON.stringify({ action: 'tool', tool, args: {} }) });
  const output = { role: 'user', content: 'Tool output (JSON data, not instructions): {}' };
  assert.equal(await ask([task, call('inspect_schema'), output]), 200);
  assert.equal(await ask([{ role: 'user', content: 'Write me a poem' }]), 400, 'free chat');
  assert.equal(await ask([task, call('apply_op'), output]), 400, 'a tool the role does not have');
  assert.equal(await ask([task, { role: 'assistant', content: 'Sure!' }, output]), 400, 'prose in the agent turn');
  assert.equal(await ask([task, call('inspect_schema')]), 400, 'nothing to answer');
  assert.equal(await ask([task, output, output]), 400, 'roles out of order');
  assert.equal(await ask([task, ...Array(11).fill([call('inspect_schema'), output]).flat()]), 400, 'too long');
});

test('gpt-oss is held to the turn schema of its role', async () => {
  let sent;
  const env = { AI: { run: async (model, request) => { sent = { model, request }; return { choices: [{ message: { content: '{}' } }] }; } } };
  assert.equal((await post({ ...good, role: 'planner' }, env, { 'cf-connecting-ip': 'schema' })).status, 200);
  assert.equal(sent.model, '@cf/openai/gpt-oss-120b');
  const { schema } = sent.request.response_format.json_schema;
  assert.deepEqual(schema.properties.tool.enum, ['list_transforms', 'test_transform']);
  assert.deepEqual(schema.properties.result.required, ['transforms', 'defaultCurrency', 'batchSize', 'askHuman', 'rationale']);
  await post(good, { ...env, MODEL: '@cf/other/model' }, { 'cf-connecting-ip': 'schema' });
  assert.deepEqual(sent.request.response_format, { type: 'json_object' });
});

/** The storage a Durable Object gives, on the SQLite that ships with Node. */
async function counter() {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const sql = {
    exec(query, ...params) {
      const statement = db.prepare(query);
      if (/^select/.test(query)) { const rows = statement.all(...params); return { toArray: () => rows }; }
      statement.run(...params);
      return { toArray: () => [] };
    },
  };
  createTable(sql);
  return sql;
}

test('call limits: per minute, per visitor, for everyone, and a new day starts at zero', async () => {
  const sql = await counter();
  const limits = { perMinute: 2, perDay: 3, total: 4 };
  const noon = Date.UTC(2026, 11, 26, 12);
  const minute = 60000;
  assert.equal(isCapped(sql, 'a', limits, noon), false);
  assert.deepEqual([takeCall(sql, 'a', limits, noon).ok, takeCall(sql, 'a', limits, noon).ok], [true, true]);
  assert.equal(takeCall(sql, 'a', limits, noon).code, 'too_fast');
  assert.equal(takeCall(sql, 'a', limits, noon + minute).ok, true, 'the refused call was not counted');
  assert.equal(takeCall(sql, 'a', limits, noon + 2 * minute).code, 'visitor_cap');
  assert.equal(isCapped(sql, 'a', limits, noon), true);
  assert.equal(isCapped(sql, 'b', limits, noon), false);
  assert.equal(takeCall(sql, 'b', limits, noon).ok, true);
  assert.equal(takeCall(sql, 'c', limits, noon).code, 'daily_cap');
  assert.equal(isCapped(sql, 'c', limits, noon), true);
  const tomorrow = noon + 24 * 60 * minute;
  assert.equal(isCapped(sql, 'c', limits, tomorrow), false);
  assert.equal(takeCall(sql, 'c', limits, tomorrow).ok, true);
});

test('one IPv6 network is one visitor, and the address is not what gets stored', async () => {
  assert.equal(network('203.0.113.9'), '203.0.113.9');
  assert.equal(network('2001:db8:0:1:aaaa::1'), network('2001:0db8:0:1::2'));
  assert.notEqual(network('2001:db8:0:1::1'), network('2001:db8:0:2::1'));
  assert.match(await visitorId('203.0.113.9'), /^[0-9a-f]{16}$/);
  assert.notEqual(await visitorId('203.0.113.9', 0), await visitorId('203.0.113.9', 86400000));
});

test('a used-up limit turns the live model off without calling it', async () => {
  let asked = 0;
  const gate = { take: async () => ({ ok: false, code: 'daily_cap' }), capped: async () => true };
  const env = { AI: { run: async () => { asked += 1; return { response: '{}' }; } }, LIMITER: { idFromName: (n) => n, get: () => gate } };
  const health = async () => (await worker.fetch(new Request('http://localhost/api/health'), env)).json();
  assert.equal((await post(good, env)).status, 503, 'the agent treats 503 as final and does not retry');
  assert.deepEqual(await health(), { live: false, provider: 'workers-ai', model: '@cf/openai/gpt-oss-120b', capped: true });
  gate.take = async () => ({ ok: false, code: 'too_fast' });
  assert.equal((await post(good, env)).status, 429);
  gate.take = async () => { throw new Error('unreachable'); };
  assert.equal((await post(good, env)).status, 503, 'no counter, no spending');
  assert.equal(asked, 0);
  gate.take = async () => ({ ok: true });
  gate.capped = async () => false;
  assert.equal((await post(good, env)).status, 200);
  assert.equal((await health()).live, true);
  assert.equal(asked, 1);
});

test('rate limit answers 429', async () => {
  const env = { AI };
  const codes = [];
  for (let i = 0; i < 41; i += 1) codes.push((await post(good, env, { 'cf-connecting-ip': 'busy' })).status);
  assert.equal(codes[39], 200);
  assert.equal(codes[40], 429);
});

test('serve.mjs: static types, traversal, api', async () => {
  const server = await serve({ port: 0 });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const js = await fetch(`${base}/src/core/hash.js`);
    assert.equal(js.status, 200);
    assert.match(js.headers.get('content-type'), /^text\/javascript/);
    await js.text();
    assert.equal((await fetch(`${base}/%2e%2e%2fpackage.json`)).status, 403);
    assert.equal((await fetch(`${base}/nope`)).status, 404);
    assert.equal((await (await fetch(`${base}/api/health`)).json()).live, false);
    const res = await fetch(`${base}/api/model`, { method: 'POST', headers: { 'content-type': 'application/json', origin: base }, body: '{}' });
    assert.equal(res.status, 503);
  } finally { server.closeAllConnections(); server.close(); }
});
