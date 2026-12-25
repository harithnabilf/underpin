export const $ = id => document.getElementById(id);
/** Build an element. Strings become text nodes, so database text is never parsed as HTML. */
export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat().filter(k => k != null && k !== false).map(k => k instanceof Node ? k : String(k)));
  return el;
}
export const fmt = n => Number(n || 0).toLocaleString('en-US');
export const ms = n => n >= 10000 ? `${(n / 1000).toFixed(1)} s` : `${fmt(Math.round(n || 0))} ms`;
export const plural = (n, one, many = one + 's') => `${fmt(n)} ${Number(n) === 1 ? one : many}`;
export const EXP = { MYR: 2, USD: 2, SGD: 2, JPY: 0 };
export const money = (minor, cur) => minor == null ? 'none' : `${cur} ${(Number(minor) / 10 ** (EXP[cur] ?? 2)).toFixed(EXP[cur] ?? 2)}`;
