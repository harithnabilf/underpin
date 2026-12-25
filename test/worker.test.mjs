import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { modelRoles, pickProvider, systemPrompt } from '../worker/index.js';
import { serve } from '../scripts/serve.mjs';

const KEY = 'test-key-not-real';
const post = (body, env, headers = {}) => worker.fetch(new Request('http://localhost/api/model', {
  method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': 'a', origin: 'http://localhost', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body),
}), env);
const good = { role: 'surveyor', messages: [{ role: 'user', content: 'hi' }] };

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

test('size cap, bad JSON, method, origin', async () => {
  const env = { GROQ_API_KEY: KEY };
  assert.equal((await post('x'.repeat(150 * 1024), env)).status, 413);
  assert.equal((await post('{', env)).status, 400);
  assert.equal((await worker.fetch(new Request('http://localhost/api/model'), env)).status, 405);
  assert.equal((await post(good, env, { origin: 'https://evil.example' })).status, 403);
  const anonymous = new Request('http://localhost/api/model', { method: 'POST', body: '{}' });
  assert.equal((await worker.fetch(anonymous, env)).status, 403);
});

test('rate limit answers 429', async () => {
  const env = { AI: { run: async () => ({ response: '{}' }) } };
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
