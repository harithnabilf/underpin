import { h, ms, plural } from './dom.js';

const NAMES = { surveyor: 'Surveyor', planner: 'Planner', reviewer: 'Reviewer', verifier: 'Verifier', operator: 'Operator (kernel code)', kernel: 'Kernel', you: 'You' };
const err = e => typeof e === 'string' ? e : e?.message || JSON.stringify(e ?? '');
const short = (v, n = 150) => { const s = typeof v === 'string' ? v : JSON.stringify(v) ?? ''; return s.length > n ? s.slice(0, n) + '...' : s; };
const FAULT = { error: 'error', hang: 'hang', lost_ack: 'lost acknowledgement', garbage: 'garbage reply' };

/** Tool summaries arrive as compact JSON; people read them better without the punctuation. */
const tidy = s => short(s, 400).replace(/"(digest|key)":"[^"]*"?,?/g, '').replace(/,?"driftIds":\[\]/, '').replace(/^\{"affected":0\}$/, '').replace(/\\"/g, "'").replace(/,(?=["{])/g, ', ').replace(/":(?=\S)/g, '": ').replace(/": ""/g, '": (empty)').replace(/["{}]/g, '').replace(/,\s*$/, '').slice(0, 170);
function callName(e) {
  const op = e.args?.op;
  if (!op) return e.tool;
  if (op.type === 'backfill_batch') return `backfill ${op.from}-${op.to}`;
  return `apply ${op.type}`;
}

/** Turns the flat event list into a readable log grouped by who is acting. */
export function createTraceView(root) {
  let group = null, calls = new Map(), stick = true, batch = null;
  root.addEventListener('scroll', () => { stick = root.scrollHeight - root.scrollTop - root.clientHeight < 60; });

  function open(who, provider) {
    if (group?.who === who) return group;
    const el = h('section', { class: 'grp' }, h('h3', {}, NAMES[who] || who, provider && h('small', {}, provider === 'rules' ? 'rule-based' : provider)));
    root.querySelector('.empty')?.remove();
    root.append(el);
    while (root.children.length > 160) root.firstChild.remove();
    batch = null;
    return group = { who, el };
  }
  const line = (who, text, cls = 'plain', provider) => { const g = open(who, provider); g.el.append(h('p', { class: 'note ' + cls }, text)); batch = null; };

  function startCall(e) {
    let c = calls.get(e.tool);
    if (c && !c.finished) {
      if (e.attempt !== 1) return c;
      c.finished = c.refused = true; paint(c); // refused for good earlier; this is a new call
    }
    const who = e.agent || 'operator', op = e.args?.op, isBatch = op?.type === 'backfill_batch' || !op;
    if (batch && batch.tool !== e.tool) batch = null;
    open(who);
    // A run of clean batches is one line, so incidents stay visible.
    if (isBatch && batch && !batch.incident && batch.finished) {
      c = batch; c.finished = false; c.n++; c.prevTo = c.to; c.to = op?.to; c.at = op?.from; if (op) c.name = `backfill ${c.from}-${op.to}`;
    } else {
      c = { el: h('div', { class: 'call plain' }), name: callName(e), tool: e.tool, op: !!op, n: 1, from: op?.from, to: op?.to, total: 0, incs: [], sum: '', finished: false };
      group.el.append(c.el);
    }
    batch = isBatch ? c : null;
    calls.set(e.tool, c);
    paint(c);
    return c;
  }
  function paint(c) {
    c.el.className = 'call ' + (c.incident ? 'rec' : 'plain');
    c.el.replaceChildren(h('span', { class: 't' }, c.name), h('span', { class: 'ms' }, c.finished ? (c.n > 1 ? `${c.n} ${c.op ? 'batches' : 'calls'}, ${ms(c.total)}` : c.adopted ? 'adopted' : c.refused ? 'refused' : c.cut ? 'cut off' : ms(c.total)) : 'running'),
      ...c.incs.map(([t, k]) => h('span', { class: 'inc ' + k }, t)), c.sum && (c.n === 1 || !c.op) && h('span', { class: 'sum' }, c.sum) || '');
  }
  function incident(e, text, kind) {
    const c = calls.get(e.tool);
    if (!c) return line(e.agent || 'operator', text, 'rec ' + kind);
    if (batch === c && c.n > 1 && !c.incident) { // split the failing batch out of the clean run
      c.n--; c.finished = true; if (c.op) c.name = `backfill ${c.from}-${c.prevTo}`; paint(c);
      const d = { el: h('div', { class: 'call rec' }), name: c.op ? `backfill ${c.at}-${c.to}` : c.name, tool: c.tool, op: c.op, n: 1, total: 0, incs: [], sum: '', finished: false };
      c.el.after(d.el); calls.set(e.tool, d); batch = null;
      return note(d, text, kind);
    }
    note(c, text, kind);
  }
  function note(c, text, kind) { c.incident = true; c.incs.push([text, kind]); paint(c); }

  const on = {
    'run.start': () => line('kernel', 'Run started'),
    'run.resume': e => line('kernel', `Resumed from the ledger${e.epoch ? `, epoch ${e.epoch}` : ''}`, 'rec good'),
    'run.phase': e => line('kernel', `Phase: ${e.phase}`),
    'run.wait': e => line('kernel', e.gate === 'contract' ? 'Waiting for your approval' : e.gate === 'ambiguous' ? 'Waiting for your answer' : `Waiting: ${e.gate}`),
    'run.done': () => line('kernel', 'Run finished', 'plain good'),
    'run.failed': e => line('kernel', `Run failed: ${err(e.error)}`, 'rec bad'),
    'agent.turn': e => { const g = open(e.agent, e.provider); batch = null; if (e.thought) g.el.append(h('p', { class: 'thought plain' }, e.thought)); },
    'agent.finish': e => { const r = e.result || {}; line(e.agent, r.verdict ? `Verdict: ${r.verdict}${r.note ? '. ' + r.note : ''}` : 'Finished: ' + short(r.transforms ? r.transforms.join(', ') : r.column ? `column ${r.column}, key ${r.key}, default ${r.defaultCurrency}` : r)); },
    'tool.start': e => startCall(e),
    'tool.ok': e => { const c = calls.get(e.tool) || startCall(e); c.finished = true; c.total += e.ms || 0; c.sum = e.summary ? tidy(e.summary) : ''; if (c.incident && !c.adopted) c.incs.push([`Recovered on attempt ${e.attempt ?? c.incs.length + 1}`, 'good']); paint(c); },
    'tool.fail': e => incident(e, `${e.kind === 'timeout' ? 'Timed out' : 'Failed'}: ${short(err(e.error), 200)}`, 'bad'),
    'tool.retry': e => incident(e, `Retrying in ${ms(e.inMs)}`, ''),
    'tool.adopted': e => { incident(e, `Already in the ledger (${e.key}). Adopted, not run again`, 'good'); const c = calls.get(e.tool); if (c) { c.adopted = c.finished = true; paint(c); } },
    'tool.denied': e => line(e.agent, `Refused: this role may not use ${e.tool}`, 'rec bad'),
    'tool.fallback': e => incident(e, `Using ${e.to} instead`, ''),
    'breaker.open': e => line('kernel', `Breaker open for ${e.tool} after repeated failures`, 'rec bad'),
    'breaker.close': e => line('kernel', `Breaker closed for ${e.tool}`, 'rec good'),
    'model.fail': e => line(e.agent || e.role || 'kernel', `Decision failed: ${short(err(e.error ?? e.reason ?? 'no answer'))}`, 'rec bad'),
    'model.fallback': e => line('kernel', `${e.to === e.from ? 'The backup copy of the rules decides' : `Deciding with ${e.to} instead of ${e.from}`}: ${short(err(e.reason))}`, 'rec'),
    'kernel.refuse': e => line('kernel', `Refused (${e.code}): ${short(e.detail)}`, 'rec bad'),
    'kernel.reconcile': e => line('kernel', `Read the ledger: ${plural(Array.isArray(e.committed) ? e.committed.length : e.committed, 'step')} committed. Next: ${short(e.next ?? 'nothing')}`, 'rec good'),
    'approval.request': () => {},
    'approval.granted': e => line('you', e.gate === 'contract' ? 'Approved the drop' : `Answered: ${e.gate}`),
    'approval.void': e => line('kernel', `Approval voided: ${short(e.reason)}`, 'rec bad'),
    'plug.pulled': () => line('you', 'Pulled the plug on the database', 'rec'),
    'db.dead': () => { for (const c of calls.values()) if (!c.finished) { c.finished = c.cut = true; if (!c.incident) note(c, 'Cut off when the database died', 'bad'); paint(c); } line('kernel', 'Database process is gone. Waiting for it to return', 'rec bad'); },
    'db.open': e => line('kernel', `Database is back${e.ms != null ? `, down for ${ms(e.ms)}` : ''}`, 'rec good'),
    'fault.armed': e => line('you', `Armed: ${FAULT[e.kind] || e.kind}${e.count > 1 ? ` x${e.count}` : ''}`, 'rec'),
    'fault.fired': e => { const t = e.tool || e.target; t !== 'model' && calls.get(t)?.finished === false ? incident({ tool: t }, `Your fault: ${FAULT[e.kind] || e.kind}`, 'bad') : line('you', `Your fault hit ${t === 'model' ? 'the model' : t}: ${FAULT[e.kind] || e.kind}`, 'rec bad'); },
  };
  return {
    add(e) { on[e.type]?.(e); if (stick) root.scrollTop = root.scrollHeight; },
    clear() { group = batch = null; calls.clear(); root.replaceChildren(h('p', { class: 'empty' }, 'Nothing has run yet. Each agent step, tool call, retry and recovery is written here as it happens.')); },
    only(v) { root.classList.toggle('only', v); stick = true; root.scrollTop = root.scrollHeight; },
  };
}
