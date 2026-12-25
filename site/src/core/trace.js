/**
 * Append-only run trace.
 * @param {{load?: object[] | (() => object[]), save?: (event: object) => any, clock?: () => number}} [opts]
 */
export function createTrace({ load, save, clock = Date.now } = {}) {
  const loaded = typeof load === 'function' ? load() : load;
  const events = Array.isArray(loaded) ? [...loaded] : [];
  const subscribers = new Set();
  let seq = events.reduce((m, e) => Math.max(m, e.seq || 0), 0);

  return {
    events,
    emit(type, data = {}) {
      const event = { ...data, seq: ++seq, t: clock(), type };
      events.push(event);
      // A full disk or a broken view must never stop the migration itself.
      try { save?.(event)?.catch?.(() => {}); } catch { /* the in-memory trace still has it */ }
      for (const fn of [...subscribers]) {
        try { fn(event); } catch (err) { console.error('trace subscriber failed', err); }
      }
      return event;
    },
    subscribe(fn) {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
    clear() { events.length = 0; },
  };
}
