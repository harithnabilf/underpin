import { h, fmt } from './dom.js';

export const STATES = [
  { code: '0', label: 'Not migrated', color: '#A9B7B8' },
  { code: '1', label: 'Migrated', color: '#0A6C74' },
  { code: 'q', label: 'Quarantined', color: '#E9B000' },
  { code: 'x', label: 'Drifted', color: '#D6402B' },
];
const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
const pack = ([r, g, b]) => (255 << 24 | b << 16 | g << 8 | r) >>> 0;
const grey = c => { const l = Math.round(.3 * c[0] + .59 * c[1] + .11 * c[2]); return [l, l, l]; };
const LIVE = {}, DEAD = {}, FLASH = pack([242, 245, 244]), GROUND = pack(rgb('#DCE2E3'));
for (const s of STATES) { LIVE[s.code] = pack(rgb(s.color)); DEAD[s.code] = pack(grey(rgb(s.color))); }

/** One cell per table row, drawn from the state string read out of the database. */
export function createField({ canvas, legend, card, readRow }) {
  let states = '', dead = false, geo = null, flash = null, cursor = -1, seqNo = 0, timer = 0;
  const g = canvas.getContext('2d');
  const calm = matchMedia('(prefers-reduced-motion: reduce)');

  function layout() {
    const n = states.length, r = canvas.getBoundingClientRect();
    if (!n || r.width < 10 || r.height < 10) return null;
    const dpr = Math.min(3, window.devicePixelRatio || 1), W = Math.floor(r.width * dpr), H = Math.floor(r.height * dpr);
    // Fill the whole rectangle: pick the column count whose cells are closest to square.
    const ideal = Math.max(1, Math.round(Math.sqrt(n * W / H)));
    let cols = ideal;
    // A nearby exact divisor avoids a ragged last line.
    for (let d = 0; d < ideal * .22; d++) { if (n % (ideal + d) === 0) { cols = ideal + d; break; } if (n % (ideal - d) === 0) { cols = ideal - d; break; } }
    const rows = Math.ceil(n / cols);
    return { W, H, cols, rows, dpr, cw: W / cols, ch: H / rows };
  }
  function draw() {
    geo = layout();
    if (!geo) return;
    const { W, H, cols, rows, cw, ch } = geo;
    if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; }
    const img = g.createImageData(W, H), px = new Uint32Array(img.data.buffer), pal = dead ? DEAD : LIVE;
    px.fill(GROUND);
    const gapX = Math.min(cw, ch) >= 3 ? 1 : 0, gapY = gapX;
    for (let i = 0; i < states.length; i++) {
      const c = i % cols, r = (i / cols) | 0;
      const x0 = Math.floor(c * cw), x1 = Math.max(x0 + 1, Math.floor((c + 1) * cw) - gapX);
      const y0 = Math.floor(r * ch), y1 = Math.max(y0 + 1, Math.floor((r + 1) * ch) - gapY);
      const v = flash?.has(i) ? FLASH : pal[states[i]] ?? pal[0];
      for (let y = y0; y < y1; y++) px.fill(v, y * W + x0, y * W + x1);
    }
    g.putImageData(img, 0, 0);
    if (cursor >= 0 && cursor < states.length) {
      const c = cursor % cols, r = (cursor / cols) | 0;
      g.strokeStyle = '#13211F'; g.lineWidth = 2 * geo.dpr;
      g.strokeRect(c * cw - geo.dpr, r * ch - geo.dpr, cw + geo.dpr, ch + geo.dpr);
    }
  }
  function counts() { const c = { 0: 0, 1: 0, q: 0, x: 0 }; for (const s of states) c[s] = (c[s] || 0) + 1; return c; }
  let legendText = '';
  function drawLegend() {
    const c = counts(), key = JSON.stringify(c);
    if (key === legendText) return;
    legendText = key;
    legend.replaceChildren(...STATES.map(s => h('span', {}, h('i', { style: `--c:${s.color}` }), s.label, h('b', { class: 'num' }, fmt(c[s.code])))),
      h('span', { class: 'cells' }, 'One cell is one row. Point at one to read it.'));
    canvas.setAttribute('aria-label', `${fmt(states.length)} rows. ` + STATES.map(s => `${s.label} ${fmt(c[s.code])}`).join(', ') + '. Arrow keys move between rows.');
  }
  async function show(i) {
    if (!geo || i < 0 || i >= states.length) return;
    cursor = i; draw();
    const my = ++seqNo;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      let lines;
      try { lines = await readRow(i + 1); } catch (e) { lines = [`row ${i + 1}`, e.code === 'DB_GONE' ? 'database is down' : e.message]; }
      if (my !== seqNo || cursor < 0) return;
      card.replaceChildren(h('b', {}, lines[0]), ...lines.slice(1).map(l => h('div', {}, l)));
      card.hidden = false;
      const box = canvas.getBoundingClientRect(), x = (i % geo.cols + 1) * geo.cw / geo.dpr, y = (((i / geo.cols) | 0) + 1) * geo.ch / geo.dpr;
      card.style.left = Math.max(0, Math.min(x + 8, box.width - card.offsetWidth)) + 'px';
      card.style.top = (y + 10 + card.offsetHeight > box.height ? Math.max(0, y - card.offsetHeight - 14) : y + 10) + 'px';
    }, 60);
  }
  function hide() { cursor = -1; seqNo++; clearTimeout(timer); card.hidden = true; draw(); }
  const at = e => {
    if (!geo) return -1;
    const b = canvas.getBoundingClientRect();
    return Math.min(geo.rows - 1, Math.max(0, Math.floor((e.clientY - b.top) * geo.dpr / geo.ch))) * geo.cols + Math.min(geo.cols - 1, Math.max(0, Math.floor((e.clientX - b.left) * geo.dpr / geo.cw)));
  };
  canvas.addEventListener('pointermove', e => { const i = at(e); if (i !== cursor) show(i); });
  canvas.addEventListener('pointerdown', e => show(at(e)));
  canvas.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') hide(); });
  canvas.addEventListener('blur', hide);
  canvas.addEventListener('keydown', e => {
    const d = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: geo?.cols, ArrowUp: -geo?.cols }[e.key];
    if (e.key === 'Escape') return hide();
    if (d) { e.preventDefault(); show(Math.max(0, Math.min(states.length - 1, (cursor < 0 ? 0 : cursor + d)))); }
  });
  new ResizeObserver(draw).observe(canvas);

  return {
    get states() { return states; },
    counts,
    set(next, { flashChanged = false } = {}) {
      const prev = states;
      if (next === prev && !flashChanged) return;
      states = next;
      if (flashChanged && prev.length === next.length && !calm.matches) {
        flash = new Set();
        for (let i = 0; i < next.length; i++) if (next[i] !== prev[i]) flash.add(i);
        setTimeout(() => { flash = null; draw(); }, 450);
      }
      draw(); drawLegend();
    },
    setDead(v) { if (dead !== v) { dead = v; draw(); } },
  };
}
