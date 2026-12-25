export const FAULT_KINDS = ['error', 'hang', 'lost_ack', 'garbage'];

/** Faults a person can arm while the crew is running. */
export function createFaults({ trace } = {}) {
  let armed = [];
  return {
    arm({ target, kind, count = 1 }) {
      if (!FAULT_KINDS.includes(kind)) throw new Error(`Unknown fault kind ${kind}`);
      if (!target) throw new Error('A fault needs a target');
      const fault = { target, kind, count: Math.max(1, Math.trunc(count) || 1) };
      armed.push(fault);
      trace?.emit('fault.armed', { ...fault });
      return { ...fault };
    },
    /**
     * Use up one matching fault, oldest first.
     * Wildcards cover tools only: a model call never matches '*'.
     */
    take(target, { effect = false } = {}) {
      const fault = armed.find((f) => f.target === target
        || (target !== 'model' && (f.target === '*' || (f.target === '*effect' && effect))));
      if (!fault) return null;
      fault.count -= 1;
      if (fault.count <= 0) armed = armed.filter((f) => f !== fault);
      trace?.emit('fault.fired', { target, armedAs: fault.target, kind: fault.kind, left: fault.count });
      return { target, kind: fault.kind };
    },
    list: () => armed.map((f) => ({ ...f })),
    clear() { armed = []; },
  };
}
