/**
 * Simulated app traffic. The two "apps" are simulated, the statements are real:
 * every tick issues a read and a write against the live table.
 */
const OLD_PRICES = ['12.50', 'RM 18.90', '1,299.00', '7.20', 'USD 4.99', 'SGD 8.00'];
const NEW_PRICES = [[1250, 'MYR'], [1890, 'MYR'], [499, 'USD'], [800, 'SGD'], [500, 'JPY']];
const UNDEFINED_COLUMN = '42703';

const isDbGone = (err) => err?.code === 'DB_GONE';

/**
 * @param {{db:any, trace?:any, everyMs?:number}} opts
 */
export function createTraffic({ db, trace, everyMs = 250 }) {
  const apps = {
    old: { on: false, ok: 0, failed: 0, busy: false },
    new: { on: false, ok: 0, failed: 0, busy: false, ready: false },
  };
  const subscribers = new Set();
  let whileDbDown = 0;
  let maxGapMs = 0;
  let lastOkAt = null;
  let lastError = null;
  let timer = null;
  let turn = 0;
  let ids = null;

  const stats = () => ({
    old: { ok: apps.old.ok, failed: apps.old.failed },
    new: { ok: apps.new.ok, failed: apps.new.failed },
    whileDbDown,
    maxGapMs: Math.round(maxGapMs),
    lastError,
  });
  const publish = () => { for (const fn of subscribers) fn(stats()); };

  async function pickId() {
    if (!ids) {
      const { rows } = await db.query(
        'select min(id)::int as lo, max(id)::int as hi from public.products');
      if (rows[0]?.lo == null) throw new Error('products is empty');
      ids = rows[0];
    }
    // A stride keeps the choice repeatable while still moving around the table.
    return ids.lo + ((turn++ * 7919) % (ids.hi - ids.lo + 1));
  }

  async function oldApp() {
    const id = await pickId();
    await db.query('select id, name, price from public.products where id = $1', [id]);
    await db.query('update public.products set price = $2, updated_at = now() where id = $1',
      [id, OLD_PRICES[turn % OLD_PRICES.length]]);
    return true;
  }

  async function newApp() {
    const app = apps.new;
    if (!app.ready) {
      const { rows } = await db.query(
        `select count(*)::int as n from information_schema.columns
         where table_schema = 'public' and table_name = 'products'
           and column_name in ('price_minor', 'price_currency')`);
      app.ready = rows[0].n === 2;
      if (!app.ready) return false;
    }
    const id = await pickId();
    const [minor, currency] = NEW_PRICES[turn % NEW_PRICES.length];
    await db.query(
      'select id, name, price_minor, price_currency from public.products where id = $1', [id]);
    await db.query(
      `update public.products set price_minor = $2, price_currency = $3, updated_at = now()
       where id = $1`, [id, minor, currency]);
    return true;
  }

  async function step(name, work) {
    const app = apps[name];
    if (!app.on || app.busy) return;
    if (!db.isOpen) { whileDbDown++; publish(); return; }
    app.busy = true;
    try {
      if (await work()) {
        app.ok++;
        const now = performance.now();
        if (lastOkAt !== null) maxGapMs = Math.max(maxGapMs, now - lastOkAt);
        lastOkAt = now;
      }
    } catch (err) {
      if (isDbGone(err)) whileDbDown++;
      else {
        app.failed++;
        lastError = { app: name, code: err?.code ?? null, message: String(err?.message ?? err) };
        // The columns can disappear again after a rollback.
        if (name === 'new' && err?.code === UNDEFINED_COLUMN) app.ready = false;
      }
    } finally {
      app.busy = false;
      publish();
    }
  }

  function setOn(name, on) {
    apps[name].on = Boolean(on);
    // Time with no app switched on is not an outage.
    if (!apps.old.on && !apps.new.on) lastOkAt = null;
    trace?.emit?.('traffic.toggle', { app: name, on: Boolean(on) });
    publish();
  }

  return {
    setOld: (on) => setOn('old', on),
    setNew: (on) => setOn('new', on),
    start() {
      if (timer) return;
      timer = setInterval(() => { step('old', oldApp); step('new', newApp); }, everyMs);
    },
    stop() {
      clearInterval(timer);
      timer = null;
      lastOkAt = null;
    },
    stats,
    subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn); },
  };
}

/**
 * Damages n migrated rows the way a writer that bypassed the trigger would.
 * @returns {Promise<number[]>} the damaged ids
 */
export async function corruptRows(db, n) {
  const results = await db.tx([
    { sql: "select set_config('underpin.quiet', 'on', true)", params: [] },
    {
      sql: `update public.products set price_minor = price_minor + 1
            where id in (select id from public.products
                         where price_minor is not null order by id limit $1)
            returning id`,
      params: [n],
    },
  ]);
  return results[1].rows.map((r) => Number(r.id)).sort((a, b) => a - b);
}
