import { check, ContractError } from './schema.js';

/** A role asked for a tool it does not hold. Never retried. */
export class ToolDenied extends Error {
  constructor(agent, tool) {
    super(`${agent} is not allowed to use ${tool}`);
    this.name = 'ToolDenied';
    this.code = 'DENIED';
  }
}

export const coded = (code, message) => Object.assign(new Error(message), { code });

const RETRYABLE = new Set(['TIMEOUT', 'INJECTED', 'LOST_ACK', 'BAD_OUTPUT', '55P03', '40001', '40P01']);
// These say something about the request or the database, not about the tool's health.
const NOT_TOOL_HEALTH = new Set(['DB_GONE', 'UP001', 'DENIED', 'CONTRACT']);

export const isRetryable = (err) => RETRYABLE.has(err?.code);

export const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Race work against a timer. The work itself is not cancelled and may still finish later. */
export function withTimeout(promise, ms, label) {
  let timer;
  const work = Promise.resolve(promise);
  work.catch(() => {}); // a late failure after the timeout has nobody left to hear it
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(coded('TIMEOUT', `${label} gave no answer in ${ms} ms`)), ms);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/**
 * Apply an armed fault around real work. `lost_ack` and `garbage` do the work first:
 * the effect is committed and only the answer is lost.
 */
export async function runWithFault(fault, work, label) {
  if (fault?.kind === 'error') throw coded('INJECTED', `Injected error in ${label}`);
  if (fault?.kind === 'hang') return new Promise(() => {});
  const value = await work();
  if (fault?.kind === 'lost_ack') throw coded('LOST_ACK', `Injected: ${label} finished but its answer was lost`);
  if (fault?.kind === 'garbage') return '\uFFFD\uFFFD{"ok":tru';
  return value;
}

function clip(value, max) {
  let text;
  try { text = JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? v.toString() : v)) ?? String(value); } catch { text = String(value); }
  return text.length > max ? `${text.slice(0, max)}...` : text;
}
const traceArgs = (args) => { const text = clip(args, 2000); return text.endsWith('...') ? { clipped: text } : args; };

/** Fit arguments to a fallback tool, which may take fewer arguments or a smaller limit. */
function fitArgs(schema, args) {
  const out = {};
  for (const [key, prop] of Object.entries(schema?.props || {})) {
    if (args[key] === undefined) continue;
    out[key] = typeof args[key] === 'number' && prop.max !== undefined ? Math.min(args[key], prop.max) : args[key];
  }
  return out;
}

/**
 * The only path from an agent to a tool.
 * permission -> input contract -> breaker -> [reconcile -> faults -> run with timeout -> output contract] with retries
 */
export function createRuntime({ db, trace, faults, tools, roles, sleep = realSleep, rng = Math.random, policy = {} }) {
  const p = { attempts: 4, baseMs: 150, timeoutMs: 4000, breakerFailures: 3, breakerMs: 3000, now: Date.now, ...policy };
  const breakers = new Map();
  const emit = (type, data) => trace?.emit(type, data);

  const breakerFor = (name) => {
    if (!breakers.has(name)) breakers.set(name, { failures: 0, open: false, until: 0 });
    return breakers.get(name);
  };
  const healthy = (name) => {
    const b = breakerFor(name);
    if (b.open) emit('breaker.close', { tool: name });
    b.failures = 0; b.open = false; b.until = 0;
  };
  const unhealthy = (name) => {
    const b = breakerFor(name);
    b.failures += 1;
    // A failed half-open probe also lands here and starts a new open period.
    if (b.failures >= p.breakerFailures) {
      b.open = true; b.until = p.now() + p.breakerMs;
      emit('breaker.open', { tool: name, forMs: p.breakerMs });
    }
  };

  async function adopt(tool, args, ctx, timeoutMs) {
    const prior = await withTimeout(tool.reconcile(args, ctx), timeoutMs, `${tool.name} ledger check`);
    if (prior === null || prior === undefined) return null;
    emit('tool.adopted', { tool: tool.name, key: prior.key ?? prior.step_key ?? prior.stepKey ?? tool.name });
    return { value: prior };
  }

  async function call(agent, toolName, args = {}, ctx = {}, isFallback = false) {
    const tool = Object.hasOwn(tools, toolName) ? tools[toolName] : null;
    if (!tool || !roles[agent]?.tools?.includes(toolName)) {
      emit('tool.denied', { agent, tool: toolName });
      throw new ToolDenied(agent, toolName);
    }
    const inputErrors = check(tool.input, args);
    if (inputErrors.length) {
      const err = new ContractError(`Bad input for ${toolName}`, inputErrors);
      emit('tool.fail', { agent, tool: toolName, error: err.message, kind: 'CONTRACT', attempt: 0 });
      throw err;
    }
    if (tool.effect && typeof tool.reconcile !== 'function') {
      throw new ContractError(`${toolName} changes data but has no reconcile step`);
    }

    const context = { db, ...ctx };
    const timeoutMs = (typeof tool.timeoutMs === 'function' ? tool.timeoutMs(args, context) : tool.timeoutMs) ?? p.timeoutMs;

    for (let attempt = 1; ; attempt += 1) {
      const breaker = breakerFor(toolName);
      if (breaker.open) {
        const fallback = !tool.effect && !isFallback && tool.fallback;
        const waitMs = breaker.until - p.now();
        if (waitMs > 0 && fallback && Object.hasOwn(tools, fallback)) {
          emit('tool.fallback', { tool: toolName, to: fallback });
          return call(agent, fallback, fitArgs(tools[fallback].input, args), ctx, true);
        }
        if (waitMs > 0) await sleep(waitMs);
      }

      const started = performance.now();
      emit('tool.start', { agent, tool: toolName, args: traceArgs(args), attempt });
      try {
        if (tool.effect) {
          const prior = await adopt(tool, args, context, timeoutMs);
          if (prior) { healthy(toolName); return prior.value; }
        }
        const fault = faults?.take(toolName, { effect: !!tool.effect });
        const value = await withTimeout(runWithFault(fault, () => tool.run(args, context), toolName), timeoutMs, toolName);
        const outputErrors = check(tool.output, value);
        if (fault?.kind === 'garbage' && !outputErrors.length) outputErrors.push('answer was garbled');
        if (outputErrors.length) throw coded('BAD_OUTPUT', `Bad output from ${toolName}: ${outputErrors.slice(0, 3).join('; ')}`);
        healthy(toolName);
        emit('tool.ok', { agent, tool: toolName, ms: Math.round(performance.now() - started), summary: clip(value, 240), attempt });
        return value;
      } catch (err) {
        const kind = err?.code || 'ERROR';
        emit('tool.fail', { agent, tool: toolName, error: String(err?.message || err), kind, attempt });
        if (!NOT_TOOL_HEALTH.has(kind)) unhealthy(toolName);
        if (kind === 'DB_GONE') throw err;

        const last = attempt >= p.attempts;
        if (!isRetryable(err) || last) {
          // An earlier attempt that timed out may have committed since, which makes this one
          // collide with it ("column already exists", "approval already used"). The ledger, not the error, is the truth.
          if (tool.effect) {
            const prior = await adopt(tool, args, context, timeoutMs).catch((e) => { if (e?.code === 'DB_GONE') throw e; return null; });
            if (prior) { healthy(toolName); return prior.value; }
          }
          throw err;
        }
        const inMs = Math.round(p.baseMs * 2 ** (attempt - 1) * (0.5 + rng() / 2));
        emit('tool.retry', { tool: toolName, inMs, attempt: attempt + 1 });
        await sleep(inMs);
      }
    }
  }

  return {
    roles,
    tools,
    faults,
    call: (agent, toolName, args, ctx) => call(agent, toolName, args, ctx),
    breakerState() {
      const out = {};
      for (const [name, b] of breakers) {
        out[name] = { state: !b.open ? 'closed' : p.now() >= b.until ? 'half-open' : 'open', failures: b.failures };
      }
      return out;
    },
  };
}
