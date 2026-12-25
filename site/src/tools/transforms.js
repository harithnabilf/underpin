/**
 * The closed set of ways a text price can be read. Agents choose ids from here;
 * they never supply a pattern or SQL of their own.
 * Patterns are written in the subset that means the same thing to Postgres and to JavaScript.
 */

/** Minor-unit exponent per currency. */
export const CURRENCIES = Object.freeze({ MYR: 2, USD: 2, SGD: 2, JPY: 0 });

const INT = '[0-9]{1,12}';
const GROUPED = '[0-9]{1,3}(,[0-9]{3}){1,3}';
const DECIMAL = `(${INT}|${INT}[.][0-9]{1,2}|${GROUPED}[.][0-9]{1,2})`;
const CODES = '(RM|MYR|USD|SGD)';
const WHOLE = `(${INT}|${GROUPED})`;
const LETTERS = 'RMYUSDGJP ';

const quote = (s) => `'${String(s).replace(/'/g, "''")}'`;

function exponentOf(currency) {
  if (!Object.hasOwn(CURRENCIES, currency)) throw new RangeError(`Unknown currency: ${currency}`);
  return CURRENCIES[currency];
}

const scaled = (numberText, exponent) => `(${numberText}::numeric * ${10 ** exponent})::bigint`;
const noCommas = (v) => `replace(${v}, ',', '')`;
const codedCurrency = (v, at) =>
  `case when ${v} like '${at('RM')}' then 'MYR' when ${v} like '${at('MYR')}' then 'MYR' when ${v} like '${at('USD')}' then 'USD' when ${v} like '${at('SGD')}' then 'SGD' else 'JPY' end`;

/**
 * `minorSql` and `currencySql` take a SQL expression that is already trimmed.
 * `patternFor` narrows the pattern when the default currency has no minor unit,
 * so `12.50` is left for a person instead of being read as 12.5 yen.
 */
export const TRANSFORMS = Object.freeze({
  point_decimal: {
    id: 'point_decimal',
    label: 'Point decimal, such as 12.50 or 1,299.00',
    ambiguous: false,
    pattern: `^${DECIMAL}$`,
    patternFor: (cur) => (exponentOf(cur) === 0 ? `^${INT}$` : `^${DECIMAL}$`),
    minorSql: (v, cur = 'MYR') => scaled(noCommas(v), exponentOf(cur)),
    currencySql: (v, cur) => quote(cur),
  },
  code_prefix: {
    id: 'code_prefix',
    label: 'Currency code first, such as RM 12.50 or JPY 500',
    ambiguous: false,
    pattern: `^(${CODES} ?${DECIMAL}|JPY ?${WHOLE})$`,
    minorSql: (v) => {
      const n = noCommas(`ltrim(${v}, '${LETTERS}')`);
      return `case when ${v} like 'JPY%' then ${n}::bigint else ${scaled(n, 2)} end`;
    },
    currencySql: (v) => codedCurrency(v, (c) => `${c}%`),
  },
  code_suffix: {
    id: 'code_suffix',
    label: 'Currency code last, such as 12.50 MYR',
    ambiguous: false,
    pattern: `^(${DECIMAL} ?${CODES}|${WHOLE} ?JPY)$`,
    minorSql: (v) => {
      const n = noCommas(`rtrim(${v}, '${LETTERS}')`);
      return `case when ${v} like '%JPY' then ${n}::bigint else ${scaled(n, 2)} end`;
    },
    currencySql: (v) => codedCurrency(v, (c) => `%${c}`),
  },
  comma_decimal: {
    id: 'comma_decimal',
    label: 'Comma decimal, such as 12,50 or 1.299,00',
    ambiguous: false,
    pattern: `^(${INT}|[0-9]{1,3}([.][0-9]{3}){1,3}),[0-9]{1,2}$`,
    patternFor: (cur) => (exponentOf(cur) === 0 ? null : TRANSFORMS.comma_decimal.pattern),
    minorSql: (v, cur = 'MYR') => scaled(`translate(${v}, ',.', '.')`, exponentOf(cur)),
    currencySql: (v, cur) => quote(cur),
  },
  zero_word: {
    id: 'zero_word',
    label: 'A word for no charge, such as free or FOC',
    ambiguous: false,
    pattern: '^([Ff][Rr][Ee][Ee]|[Ff][Oo][Cc]|[Pp][Ee][Rr][Cc][Uu][Mm][Aa])$',
    minorSql: () => '0::bigint',
    currencySql: (v, cur) => quote(cur),
  },
  grouped_integer: {
    id: 'grouped_integer',
    label: 'Comma as thousands, so 1,250 is one thousand two hundred and fifty',
    ambiguous: true,
    pattern: `^${GROUPED}$`,
    minorSql: (v, cur = 'MYR') => scaled(noCommas(v), exponentOf(cur)),
    currencySql: (v, cur) => quote(cur),
  },
});

const compiled = Object.values(TRANSFORMS).map((t) => [t.id, new RegExp(t.pattern)]);

// Postgres btrim() removes spaces only, so String.trim() would disagree on tabs and newlines.
const trimSpaces = (text) => String(text).replace(/^ +| +$/g, '');

/**
 * @param {string|null} exampleText
 * @returns {string[]} ids of transforms that could read this text
 */
export function candidatesFor(exampleText) {
  if (exampleText == null) return [];
  const v = trimSpaces(exampleText);
  return compiled.filter(([, re]) => re.test(v)).map(([id]) => id);
}

/** Digits before a separator become one 9; digits after one keep their count. */
export function shapeOf(text) {
  if (text == null) return '(null)';
  const v = trimSpaces(text);
  if (v === '') return '(empty)';
  return v.replace(/(^|[^.,0-9])[0-9]+/g, '$019').replace(/[0-9]/g, '9');
}

/** Same rule as shapeOf, as a SQL expression over a column. */
export function shapeSql(col) {
  return `case when ${col} is null then '(null)' when btrim(${col}) = '' then '(empty)' `
    + `else translate(regexp_replace(btrim(${col}), '(^|[^.,0-9])[0-9]+', '\\19', 'g'), '012345678', '999999999') end`;
}

/** @returns {string[]} one CREATE FUNCTION statement per element */
export function parseFnStatements(schema, transformIds, defaultCurrency) {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new RangeError(`Bad schema name: ${schema}`);
  exponentOf(defaultCurrency);
  const v = 'btrim($1)';
  const chosen = [...new Set(transformIds)].map((id) => {
    if (!Object.hasOwn(TRANSFORMS, id)) throw new RangeError(`Unknown transform: ${id}`);
    return TRANSFORMS[id];
  });
  const body = (type, render) => {
    const arms = chosen.flatMap((t) => {
      const pattern = t.patternFor ? t.patternFor(defaultCurrency) : t.pattern;
      return pattern ? [`    when ${v} ~ ${quote(pattern)} then ${render(t)}`] : [];
    });
    return arms.length ? `case\n${arms.join('\n')}\n    else null\n  end` : `null::${type}`;
  };
  const fn = (name, type, render) =>
    `create or replace function ${schema}.${name}(text) returns ${type}\n  language sql immutable parallel safe as $fn$\n  select ${body(type, render)}\n$fn$`;
  return [
    fn('parse_minor', 'bigint', (t) => t.minorSql(v, defaultCurrency)),
    fn('parse_currency', 'text', (t) => t.currencySql(v, defaultCurrency)),
  ];
}

/** The same two functions as one script, for `db.exec`. */
export function parseFnSql(schema, transformIds, defaultCurrency) {
  return `${parseFnStatements(schema, transformIds, defaultCurrency).join(';\n')};\n`;
}
