/**
 * Counts model calls for the public demo. A Durable Object owns the table (see entry.js), so the
 * limits hold across Worker instances. Kept apart from it so the same SQL runs under `npm test`.
 */
const DAY = (now) => new Date(now).toISOString().slice(0, 10);

const countOf = (sql, key, day) => sql.exec('select n from hits where k = ? and day = ?', key, day).toArray()[0]?.n ?? 0;

export function createTable(sql) {
  sql.exec('create table if not exists hits (k text primary key, n integer not null, day text not null)');
}

/** Takes one call if every limit allows it. A refused call is not counted. Days are UTC. */
export function takeCall(sql, visitor, limits, now = Date.now()) {
  const day = DAY(now);
  sql.exec('delete from hits where day <> ?', day);
  const checks = [
    ['total', limits.total, 'daily_cap'],
    [`day:${visitor}`, limits.perDay, 'visitor_cap'],
    [`minute:${Math.floor(now / 60000)}:${visitor}`, limits.perMinute, 'too_fast'],
  ];
  for (const [key, max, code] of checks) if (countOf(sql, key, day) >= max) return { ok: false, code };
  for (const [key] of checks) sql.exec('insert into hits (k, n, day) values (?, 1, ?) on conflict (k) do update set n = n + 1', key, day);
  return { ok: true };
}

/** Whether this visitor could make a call now, without taking one. */
export function isCapped(sql, visitor, limits, now = Date.now()) {
  const day = DAY(now);
  return countOf(sql, 'total', day) >= limits.total || countOf(sql, `day:${visitor}`, day) >= limits.perDay;
}

/** One home or phone line usually gets a whole IPv6 /64, so that counts as one visitor. */
export function network(ip) {
  if (!ip.includes(':') || ip.includes('.')) return ip;
  const [head, tail] = ip.toLowerCase().split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const parts = tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return `${parts.slice(0, 4).map((p) => p.replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

/** The address itself is never stored, only a short hash that changes every day. */
export async function visitorId(ip, now = Date.now()) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${DAY(now)}|${network(ip)}`)));
  return [...bytes.slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
