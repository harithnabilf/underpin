import { check, ContractError } from '../core/schema.js';
import { sha256, stableJson } from '../core/hash.js';
import { coded, realSleep, runWithFault, withTimeout } from '../core/runtime.js';

const TURN = {
  type: 'object',
  required: ['action'],
  props: {
    thought: { type: 'string' },
    action: { type: 'string', enum: ['tool', 'finish'] },
    tool: { type: 'string', nullable: true },
    args: { type: 'object', nullable: true },
    result: { type: 'any' },
  },
};

/** Check one model turn against the contract; returns a cleaned copy. */
function checkTurn(raw, roleDef, roleName, runtime, trace, accept) {
  const errors = check(TURN, raw, 'turn');
  if (errors.length) throw new ContractError('Bad turn', errors);
  const turn = { thought: (raw.thought || '').slice(0, 800), action: raw.action };
  if (raw.usage) turn.usage = raw.usage;

  if (raw.action === 'finish') {
    const bad = check(roleDef.resultSchema, raw.result, 'result');
    if (bad.length) throw new ContractError('Bad result', bad);
    // The kernel's own objections, checked before the answer is saved, so a refused answer can be asked for again.
    const objection = accept?.(raw.result);
    if (objection) {
      trace?.emit('kernel.refuse', { code: 'RESULT', detail: objection });
      throw new ContractError('Refused by the kernel', [objection]);
    }
    return { ...turn, result: raw.result };
  }
  if (!roleDef.tools.includes(raw.tool)) {
    trace?.emit('tool.denied', { agent: roleName, tool: raw.tool ?? null });
    throw new ContractError('Tool not allowed', [`tool should be one of ${roleDef.tools.join(', ')}`]);
  }
  const args = raw.args ?? {};
  const bad = check(runtime.tools[raw.tool].input, args, 'args');
  if (bad.length) throw new ContractError('Bad tool arguments', bad);
  return { ...turn, tool: raw.tool, args };
}

/**
 * Run one agent until it finishes with a result that matches its role's schema.
 * Every turn and tool answer goes through `memo`, so a resumed run replays instead of asking again.
 */
export async function runAgent({
  role, task, context = {}, model, fallback, runtime, ctx, memo = (_key, fn) => fn(), trace, maxTurns = 6,
  accept, faults = runtime.faults, sleep = realSleep, modelTimeoutMs = 20000, modelRetries = 2,
}) {
  const roleDef = runtime.roles[role];
  if (!roleDef) throw new ContractError(`Unknown role ${role}`);
  // The key covers the question, so a later round with new findings gets new turns.
  const base = `agent:${role}:${(await sha256(stableJson({ task, context }))).slice(0, 12)}`;
  const toolList = roleDef.tools.map((name) => {
    const t = runtime.tools[name];
    return { name, description: t?.description, input: t?.input };
  });

  let active = model;
  let switched = false;
  const switchModel = (reason) => {
    if (switched || !fallback) return false;
    trace?.emit('model.fallback', { agent: role, from: active.name, to: fallback.name, reason });
    active = fallback;
    switched = true;
    return true;
  };

  /** One decision with a time limit and retries for transport failures. */
  async function ask(request) {
    for (let attempt = 0; ; attempt += 1) {
      const abort = new AbortController();
      try {
        // After a switch the injected model fault no longer applies: it stands for the broken provider.
        const fault = switched ? null : faults?.take('model');
        return await withTimeout(
          runWithFault(fault, () => active.decide({ ...request, signal: abort.signal }), 'the model'),
          modelTimeoutMs, 'The model',
        );
      } catch (err) {
        abort.abort();
        if (err?.code === 'CONTRACT') throw err;
        trace?.emit('model.fail', { agent: role, provider: active.name, error: String(err?.message || err), kind: err?.code || 'ERROR', attempt: attempt + 1 });
        if (attempt >= modelRetries || err?.final) throw err;
        await sleep(400 * 2 ** attempt);
      }
    }
  }

  async function decideTurn(history, turnNo) {
    let feedback = null;
    for (;;) {
      try {
        const raw = await ask({
          role, prompt: roleDef.prompt, task, context, turn: turnNo,
          // Failed choices are lessons for a language model; the rules only read real answers.
          history: active.live ? history : history.filter((h) => !h.output?.error),
          resultSchema: roleDef.resultSchema, tools: toolList, feedback,
        });
        return { turn: checkTurn(raw, roleDef, role, runtime, trace, accept), provider: active.name };
      } catch (err) {
        if (err?.code === 'CONTRACT' && !feedback) {
          feedback = err.errors;
          trace?.emit('model.fail', { agent: role, provider: active.name, error: err.message, kind: 'CONTRACT', attempt: 1 });
          continue;
        }
        if (!switchModel(String(err?.message || err))) throw err;
        feedback = null;
      }
    }
  }

  const history = [];
  let budget = maxTurns;
  for (let n = 1; ; n += 1) {
    if (n > budget) {
      if (!switchModel(`no result after ${maxTurns} turns`)) throw coded('MAX_TURNS', `${role} gave no result in ${maxTurns} turns`);
      budget += maxTurns;
      history.length = 0;
    }
    let fresh = false;
    const { turn, provider } = await memo(`${base}:turn${n}`, () => { fresh = true; return decideTurn([...history], n); });
    // A replayed run that had already switched must stay switched.
    if (!fresh && !switched && fallback && provider === fallback.name && provider !== model.name) { active = fallback; switched = true; }
    const replayed = fresh ? {} : { replayed: true };
    trace?.emit('agent.turn', { agent: role, turn: n, action: turn.action, tool: turn.tool ?? null, thought: turn.thought, provider, ...replayed });
    if (turn.action === 'finish') {
      trace?.emit('agent.finish', { agent: role, result: turn.result, provider, ...replayed });
      return turn.result;
    }
    const { output } = await memo(`${base}:tool${n}`, async () => {
      try {
        return { output: await runtime.call(role, turn.tool, turn.args, ctx) };
      } catch (err) {
        // A bad choice by a language model (say, a column that does not exist) is feedback for it.
        // An outage is not: the orchestrator has to see that.
        const choiceError = err?.code === 'CONTRACT' || /^(22|42)/.test(err?.code || '');
        if (switched || !active.live || !choiceError) throw err;
        return { output: { error: String(err.message).slice(0, 300) } };
      }
    });
    history.push({ tool: turn.tool, args: turn.args, output });
  }
}
