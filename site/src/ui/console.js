import { h, $, plural, ms } from './dom.js';
import { shapeSql } from '../tools/transforms.js';

export function initConsole(db, hasOldColumn) {
  const shape = `select ${shapeSql('price')} as shape, count(*) as rows, min(price) as example\nfrom public.products group by 1 order by 2 desc`;
  const prepared = {
    'Ledger': 'select step_key, affected, epoch, applied_at from underpin.ledger order by applied_at desc limit 50',
    'Quarantined rows': async () => await hasOldColumn()
      ? 'select id, name, price from public.products\nwhere price_minor is null order by id limit 100'
      : 'select p.id, p.name, a.old_value from public.products p\nleft join underpin.archive a on a.id = p.id where p.price_minor is null order by p.id limit 100',
    'Approvals': 'select gate, left(hash, 12) as hash, approved_at, expires_at, used_at, voided_at, void_reason from underpin.approvals',
    'Distinct shapes': async () => await hasOldColumn() ? shape : shape.replaceAll('price', 'old_value').replace('public.products', 'underpin.archive'),
  };
  const out = $('sql-out'), box = $('sql');
  async function run() {
    const t = performance.now();
    try {
      const { rows, affected } = await db.query(box.value.trim().replace(/;\s*$/, ''));
      const took = ms(performance.now() - t), cols = rows?.length ? Object.keys(rows[0]) : [];
      const cell = v => v == null ? 'null' : v instanceof Date ? v.toISOString().slice(0, 23).replace('T', ' ') : typeof v === 'object' ? JSON.stringify(v) : String(v);
      out.replaceChildren(h('p', {}, rows?.length ? `${plural(rows.length, 'row')}, ${took}${rows.length > 200 ? '. Showing the first 200' : ''}` : `No rows returned, ${plural(affected || 0, 'row')} affected, ${took}`),
        cols.length ? h('table', {}, h('thead', {}, h('tr', {}, cols.map(c => h('th', { scope: 'col' }, c)))), h('tbody', {}, rows.slice(0, 200).map(r => h('tr', {}, cols.map(c => h('td', {}, cell(r[c]))))))) : '');
    } catch (e) {
      out.replaceChildren(h('p', { class: 'warn' }, e.code === 'DB_GONE' ? 'The database is down. Restore power first.' : `${e.code ? e.code + ': ' : ''}${e.message}`));
    }
  }
  $('prepared').replaceChildren(...Object.entries(prepared).map(([name, sql]) => h('button', { type: 'button', onclick: async () => {
    try { box.value = typeof sql === 'string' ? sql : await sql(); } catch { /* the query below reports it */ }
    run();
  } }, name)));
  $('sql-form').addEventListener('submit', e => { e.preventDefault(); run(); });
  $('drawer-tab').addEventListener('click', () => {
    const body = $('drawer-body'), open = body.hidden;
    body.hidden = !open; $('drawer').classList.toggle('open', open); $('drawer-tab').setAttribute('aria-expanded', String(open));
    if (open) { $('sql').focus({ preventScroll: true }); $('drawer').scrollIntoView({ block: 'nearest' }); }
  });
}
