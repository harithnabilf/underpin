/** Thrown when a value does not match its declared contract. */
export class ContractError extends Error {
  /** @param {string} message @param {string[]} [errors] */
  constructor(message, errors = []) {
    super(errors.length ? `${message}: ${errors.slice(0, 5).join('; ')}` : message);
    this.name = 'ContractError';
    this.code = 'CONTRACT';
    this.errors = errors.length ? errors : [message];
  }
}

const typeName = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

/**
 * Validate a value against the small schema language used by every tool and agent.
 * @returns {string[]} problems; empty means valid
 */
export function check(schema, value, path = '') {
  const at = path || 'value';
  if (!schema || schema.type === undefined || schema.type === 'any') return [];
  if (value === null && schema.nullable) return [];
  const wrong = () => [`${at} should be ${schema.type}, got ${typeName(value)}`];

  switch (schema.type) {
    case 'object': {
      if (typeName(value) !== 'object') return wrong();
      const props = schema.props || {};
      const errors = [];
      for (const key of schema.required || []) {
        if (!Object.hasOwn(value, key) || value[key] === undefined) errors.push(`${path ? `${path}.` : ''}${key} is missing`);
      }
      for (const key of Object.keys(value)) {
        const sub = path ? `${path}.${key}` : key;
        if (Object.hasOwn(props, key)) {
          if (value[key] !== undefined) errors.push(...check(props[key], value[key], sub));
        } else if (schema.extra === false) errors.push(`${sub} is not allowed`);
      }
      return errors;
    }
    case 'array': {
      if (!Array.isArray(value)) return wrong();
      const errors = [];
      if (schema.min !== undefined && value.length < schema.min) errors.push(`${at} needs at least ${schema.min} items`);
      if (schema.max !== undefined && value.length > schema.max) errors.push(`${at} allows at most ${schema.max} items`);
      if (schema.items) value.forEach((item, i) => errors.push(...check(schema.items, item, `${path}[${i}]`)));
      return errors;
    }
    case 'string':
      if (typeof value !== 'string') return wrong();
      if (schema.enum && !schema.enum.includes(value)) return [`${at} should be one of ${schema.enum.join(', ')}`];
      if (schema.max !== undefined && value.length > schema.max) return [`${at} is longer than ${schema.max} characters`];
      if (schema.pattern && !new RegExp(schema.pattern).test(value)) return [`${at} does not match ${schema.pattern}`];
      return [];
    case 'int':
    case 'number':
      if (schema.type === 'int' ? !Number.isSafeInteger(value) : !Number.isFinite(value)) return wrong();
      if (schema.min !== undefined && value < schema.min) return [`${at} should be at least ${schema.min}`];
      if (schema.max !== undefined && value > schema.max) return [`${at} should be at most ${schema.max}`];
      return [];
    case 'boolean':
      return typeof value === 'boolean' ? [] : wrong();
    default:
      return [`${at} has an unknown schema type ${schema.type}`];
  }
}
