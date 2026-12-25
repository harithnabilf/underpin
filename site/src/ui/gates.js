import { h, $, fmt, plural } from './dom.js';

const list = v => !v || (Array.isArray(v) && !v.length) ? null : Array.isArray(v) ? v : [v];
const word = v => typeof v === 'string' ? v : v?.name ? `${v.kind ? v.kind + ' ' : ''}${v.name}` : JSON.stringify(v);

/** Decision cards. They sit in the page above the rows they affect, never in a modal. */
export function createGates({ onAnswer, onApprove, onOldApp, isOldAppOn }) {
  const el = $('gate');
  let shown = '', put = null, busy = false;
  const btn = (text, id, fn, primary) => h('button', { class: 'btn' + (primary ? ' primary' : ''), 'data-testid': id, onclick: async () => {
    if (busy) return; busy = true;
    el.querySelectorAll('button').forEach(b => { b.disabled = true; });
    try { await fn(); } catch (e) { shown = ''; el.append(h('p', { class: 'warn' }, e.message)); } finally { busy = false; }
  } }, text);

  function ambiguous(card) {
    const n = card.rows ?? card.count ?? card.ambiguousRows ?? card.findings?.reduce?.((s, f) => s + Number(f.count || 0), 0);
    const ex = card.example ?? card.examples?.[0]?.price ?? card.examples?.[0] ?? card.findings?.[0]?.example ?? '1,250';
    return [h('h2', {}, `"${typeof ex === 'string' ? ex : '1,250'}": one thousand two hundred and fifty, or one point two five?`),
      h('p', {}, `${n != null ? plural(n, 'row is', 'rows are') : 'Some rows are'} written this way. The text alone does not say which, so the crew will not guess.`),
      h('div', { class: 'gate-row' }, btn('Read as thousands', 'gate-thousands', () => onAnswer('ambiguous', 'thousands'), true), btn('Leave for a person', 'gate-quarantine', () => onAnswer('ambiguous', 'quarantine')))];
  }
  function contract(card) {
    const r = card.rehearsal || {}, ex = list(card.quarantineExamples), dep = card.dependents;
    const deps = (Array.isArray(dep) ? dep : Object.values(dep || {}).flat()).filter(d => d && typeof d !== 'number');
    const ow = card.oldWriters || {}, sql = (list(card.sql) || []).map(s => typeof s === 'string' ? s : s.sql);
    const same = r.oldDigestBefore != null && r.oldDigestBefore === r.oldDigestAfterUndo;
    const fact = (k, ...v) => [h('dt', {}, k), h('dd', {}, ...v)];
    return [h('h2', {}, 'Drop the old text column?'),
      h('p', {}, 'This is the exact transaction the kernel will run. If the table, plan or SQL changes first, your approval stops being valid. Try "Corrupt 7 rows" before you approve.'),
      h('div', { class: 'gate-cols' },
        h('div', { class: 'gate-left' }, h('pre', { tabindex: 0 }, sql.map(s => s.trim().replace(/;?$/, ';')).join('\n')),
          h('div', { class: 'gate-row' }, btn('Approve drop', 'approve', () => onApprove(card.hash), true),
            h('button', { class: 'btn', onclick: () => { put = card.hash; shown = ''; render({ name: 'contract', card }); } }, 'Not now'),
            h('span', { id: 'gate-warn', class: 'warn', hidden: !isOldAppOn() }, 'The old app is still writing. Turn it off, or the kernel will refuse.'))),
        h('dl', { class: 'facts' },
          fact('Lock', typeof card.lock === 'string' ? card.lock : JSON.stringify(card.lock ?? 'access exclusive')),
          fact('Rows', fmt(card.rows), card.currencies?.length ? `: ${card.currencies.map(c => `${fmt(c.rows)} ${c.currency}`).join(', ')}` : ''),
          card.plan ? fact('Bare prices', `${fmt(card.bareRows)} rows had no currency and were read as ${card.plan.defaultCurrency}`) : null,
          fact('Quarantined', fmt(card.quarantined), ex ? ', such as ' + ex.slice(0, 3).map(x => typeof x === 'object' ? `#${x.id} "${x.price ?? x.old_value ?? x.value ?? x.example ?? ''}"` : `"${x}"`).join(', ') + '. Their text goes to the archive' : ''),
          fact('Dependents', deps.length ? deps.map(word).join(', ') : 'none found'),
          fact('Old app', h('span', { id: 'gate-old' }, ow.recent ? 'was writing when this card was made' : 'quiet when this card was made'), ' ', h('button', { class: 'switch', role: 'switch', id: 'gate-old-app', 'aria-checked': String(isOldAppOn()), onclick: onOldApp }, h('i'), 'Old app')),
          fact('Rehearsal', r.ok == null ? 'no evidence' : `${r.ok ? 'passed' : 'FAILED'} on a copy of ${fmt(r.rows)} rows, ${r.drift ?? 0} drifted. ` + (same ? 'Undo gave back the old column exactly.' : 'Undo did not match the old column.')),
          fact('Approval', h('code', {}, String(card.hash || '').slice(0, 12)), ', valid for 10 minutes')))];
  }
  function render(gate) {
    const key = gate ? gate.name + (gate.card?.hash || '') : '';
    if (key === shown) return;
    // Focus follows the decision when the control that had it is about to disappear, but never leaves the SQL box.
    const follow = document.activeElement === document.body || el.contains(document.activeElement);
    shown = key; el.hidden = !gate; el.classList.remove('gate-small');
    if (!gate) { put = null; return el.replaceChildren(); }
    if (gate.name === 'contract' && put === gate.card.hash) {
      el.classList.add('gate-small');
      return el.replaceChildren(h('span', {}, 'The drop is waiting for you. Both columns stay in sync until you decide.'), h('button', { class: 'btn', onclick: () => { put = null; shown = ''; render(gate); } }, 'Show the decision'));
    }
    el.replaceChildren(...(gate.name === 'ambiguous' ? ambiguous(gate.card || {}) : contract(gate.card || {})));
    el.scrollTop = 0;
    if (follow) { const title = el.querySelector('h2'); title.tabIndex = -1; title.focus({ preventScroll: true }); }
  }
  return { render, custom(...nodes) { shown = 'custom'; el.hidden = false; el.classList.remove('gate-small'); el.replaceChildren(...nodes); },
    syncOldApp(on) { $('gate-old-app')?.setAttribute('aria-checked', String(on)); if ($('gate-warn')) $('gate-warn').hidden = !on; } };
}
