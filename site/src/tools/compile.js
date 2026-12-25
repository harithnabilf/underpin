/**
 * Turns a typed operation into SQL. This is the only place that writes DDL or DML for a run.
 * DDL has no IF NOT EXISTS on purpose: the ledger row, written in the same transaction, is what makes a repeat safe.
 */
import { sha256, stableJson } from '../core/hash.js';
import { ContractError, check } from '../core/schema.js';
import { CURRENCIES, TRANSFORMS, parseFnStatements } from './transforms.js';

const IDENT = /^[a-z_][a-z0-9_]*$/;
const REHEARSAL = 'underpin_rehearsal';
const MAX_ID = Number.MAX_SAFE_INTEGER;

const id = { type: 'int', min: 0, max: MAX_ID };
const shape = (props = {}) => ({
  type: 'object',
  props: { type: { type: 'string' }, ...props },
  required: ['type', ...Object.keys(props)],
  extra: false,
});

const OP_SCHEMAS = {
  add_columns: shape(),
  create_parse_functions: shape(),
  create_sync_trigger: shape(),
  backfill_batch: shape({ from: id, to: id }),
  add_pair_check: shape(),
  validate_pair_check: shape(),
  repair_rows: shape({ ids: { type: 'array', items: id, min: 1, max: 100000 }, round: { type: 'int', min: 0, max: 1000 } }),
  contract: shape({ approvalHash: { type: 'string', max: 200 }, quietMs: { type: 'int', min: 0, max: 86400000 } }),
  undo_contract: shape(),
  rollback_expand: shape(),
};
export const OP_TYPES = Object.freeze(Object.keys(OP_SCHEMAS));

const fail = (errors) => { throw new ContractError('Operation refused', errors); };
const lit = (s) => `'${String(s).replace(/'/g, "''")}'`;

/** Checked names for one target. The rehearsal keeps its functions and archive beside its clone. */
function target(ctx) {
  const schema = ctx.schema ?? 'public';
  const table = ctx.table ?? 'products';
  for (const [what, name] of [['schema', schema], ['table', table]]) {
    if (typeof name !== 'string' || !IDENT.test(name)) fail([`${what} is not a plain identifier`]);
  }
  const rehearsal = schema === REHEARSAL;
  const fns = rehearsal ? REHEARSAL : 'underpin';
  return {
    schema, table, rehearsal, fns,
    rel: `${schema}.${table}`,
    f: (v) => `${fns}.parse_minor(${v})`,
    g: (v) => `${fns}.parse_currency(${v})`,
    trigger: `${table}_price_sync`,
    triggerFn: `${fns}.${table}_price_sync`,
    // Fires before the sync trigger (triggers run in name order), while new.price is still what the app sent.
    logTrigger: `${table}_price_log`,
    logFn: `${fns}.${table}_price_log`,
    check: `${table}_price_pair`,
    archive: `${fns}.archive`,
  };
}

/** Old-style text for a new pair, in the shape `code_prefix` reads back to the same pair. */
function formatSql(minor, currency) {
  const whole = Object.keys(CURRENCIES).filter((c) => CURRENCIES[c] === 0).map(lit).join(', ');
  return `case when ${minor} is null or ${currency} is null then null `
    + `when ${currency} in (${whole}) then ${currency} || ' ' || ${minor} `
    + `else ${currency} || ' ' || (${minor} / 100) || '.' || lpad((${minor} % 100)::text, 2, '0') end`;
}

function triggerFnSql(t) {
  const fromOld = `new.price_minor := ${t.f('new.price')};\n    new.price_currency := ${t.g('new.price')};`;
  // Half a pair, a negative amount or an unknown currency has no old text. Refusing the write is the only way not to lose it.
  const guard = `if (${t.f('new.price')}, ${t.g('new.price')}) is distinct from (new.price_minor, new.price_currency) then
      raise exception 'UNSUPPORTED_PRICE: % % cannot be kept in the old column', new.price_minor, new.price_currency using errcode = 'UP002';
    end if;`;
  const fromNew = `new.price := ${formatSql('new.price_minor', 'new.price_currency')};\n    ${guard}`;
  return `create or replace function ${t.triggerFn}() returns trigger language plpgsql as $fn$
begin
  if current_setting('underpin.quiet', true) = 'on' then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.price_minor is null and new.price_currency is null and new.price is not null then
      ${fromOld}
    elsif new.price is null and (new.price_minor is not null or new.price_currency is not null) then
      ${fromNew}
    else
      ${guard}
    end if;
  elsif new.price is distinct from old.price then
    ${fromOld}
  elsif (new.price_minor, new.price_currency) is distinct from (old.price_minor, old.price_currency) then
    ${fromNew}
  end if;
  return new;
end
$fn$`;
}

/** Logs every statement that names the old column, even when it writes the value already there, as many ORMs do. */
const logFnSql = (t) => `create or replace function ${t.logFn}() returns trigger language plpgsql as $fn$
begin
  if current_setting('underpin.quiet', true) is distinct from 'on' and (tg_op = 'UPDATE' or new.price is not null) then
    insert into underpin.old_writes (id) values (new.id);
  end if;
  return new;
end
$fn$`;

/** Rehearsal writes are not app traffic, so the clone gets no log trigger. */
const triggerSqls = (t) => [
  `create trigger ${t.trigger} before insert or update on ${t.rel} for each row execute function ${t.triggerFn}()`,
  ...(t.rehearsal ? [] : [`create trigger ${t.logTrigger} before insert or update of price on ${t.rel} for each row execute function ${t.logFn}()`]),
];
const dropTriggers = (t, ifExists = '') => [t.trigger, ...(t.rehearsal ? [] : [t.logTrigger])]
  .map((name) => plain(`drop trigger ${ifExists}${name} on ${t.rel}`));

const QUIET = { sql: "select set_config('underpin.quiet', 'on', true)", params: [] };
const plain = (sql, params = []) => ({ sql, params });

function requirePlan(ctx) {
  const plan = ctx.plan;
  const errors = [];
  if (!plan || !Array.isArray(plan.transforms) || !plan.transforms.length) errors.push('plan.transforms must be a non-empty list');
  else for (const name of plan.transforms) if (!Object.hasOwn(TRANSFORMS, name)) errors.push(`unknown transform ${name}`);
  if (!plan || !Object.hasOwn(CURRENCIES, plan.defaultCurrency)) errors.push('plan.defaultCurrency is not supported');
  if (errors.length) fail(errors);
  return plan;
}

function setPairSql(t, where) {
  return `update ${t.rel} set price_minor = ${t.f('price')}, price_currency = ${t.g('price')} `
    + `where ${where} and (price_minor, price_currency) is distinct from (${t.f('price')}, ${t.g('price')}) returning 1`;
}

const pairDrift = (t) => `(price_minor, price_currency) is distinct from (${t.f('price')}, ${t.g('price')})`;

/** Each builder returns `effect` (plain statements) and optionally `counted` (a data statement whose rows the ledger records). */
const BUILDERS = {
  add_columns: (op, ctx, t) => ({
    key: 'expand:add_columns',
    title: 'Add price_minor and price_currency',
    effect: [plain(`alter table ${t.rel} add column price_minor bigint, add column price_currency text`)],
    lock: 'ACCESS EXCLUSIVE',
    lockNote: 'Held for a moment. Both columns start empty, so Postgres changes the catalog and rewrites no rows.',
    reversible: true, risk: 'low',
  }),
  create_parse_functions: (op, ctx, t) => {
    const plan = requirePlan(ctx);
    // The sync trigger writes old text as "MYR 12.50", so that shape must always be readable.
    const ids = [...new Set([...plan.transforms, 'code_prefix'])];
    return {
      key: 'expand:functions',
      title: 'Create the price parsing functions',
      effect: parseFnStatements(t.fns, ids, plan.defaultCurrency).map((sql) => plain(sql)),
      lock: 'none', lockNote: 'Does not touch the table.',
      reversible: true, risk: 'low',
    };
  },
  create_sync_trigger: (op, ctx, t) => ({
    key: 'expand:trigger',
    title: 'Keep old and new columns in step',
    effect: [triggerFnSql(t), ...(t.rehearsal ? [] : [logFnSql(t)]), ...triggerSqls(t)].map((sql) => plain(sql)),
    lock: 'SHARE ROW EXCLUSIVE',
    lockNote: 'Writers wait for a moment while the trigger is added. Readers do not.',
    reversible: true, risk: 'medium',
  }),
  backfill_batch: (op, ctx, t) => {
    if (op.to < op.from) fail(['to must not be below from']);
    return {
      key: `backfill:${op.from}-${op.to}`,
      title: `Backfill ids ${op.from} to ${op.to}`,
      effect: [QUIET],
      counted: plain(setPairSql(t, 'id between $1::bigint and $2::bigint'), [op.from, op.to]),
      detail: { from: op.from, to: op.to },
      lock: 'ROW EXCLUSIVE', lockNote: 'Locks only the rows in this batch. Reads carry on.',
      reversible: true, risk: 'low',
    };
  },
  add_pair_check: (op, ctx, t) => ({
    key: 'constrain:add',
    title: 'Require amount and currency together',
    effect: [plain(`alter table ${t.rel} add constraint ${t.check} check ((price_minor is null) = (price_currency is null)) not valid`)],
    lock: 'ACCESS EXCLUSIVE', lockNote: 'Held for a moment. NOT VALID skips the scan of existing rows.',
    reversible: true, risk: 'low',
  }),
  validate_pair_check: (op, ctx, t) => ({
    key: 'constrain:validate',
    title: 'Check existing rows against the rule',
    effect: [plain(`alter table ${t.rel} validate constraint ${t.check}`)],
    lock: 'SHARE UPDATE EXCLUSIVE', lockNote: 'Scans the table while reads and writes carry on.',
    reversible: true, risk: 'low',
  }),
  repair_rows: (op, ctx, t) => ({
    key: `repair:${op.round}`,
    title: `Repair ${op.ids.length} ${op.ids.length === 1 ? 'row' : 'rows'}`,
    effect: [QUIET],
    counted: plain(setPairSql(t, "id = any(string_to_array($1::text, ',')::bigint[])"), [op.ids.join(',')]),
    detail: { ids: op.ids.slice(0, 20), requested: op.ids.length },
    lock: 'ROW EXCLUSIVE', lockNote: 'Locks only the rows being repaired.',
    reversible: true, risk: 'low',
  }),
  contract: (op, ctx, t) => {
    const effect = [];
    if (t.rehearsal) {
      effect.push(plain(`create table ${t.archive} (run_id text not null, id bigint not null, old_value text, primary key (run_id, id))`));
    } else {
      effect.push(plain(
        `with used as (update underpin.approvals set used_at = clock_timestamp() where run_id = $1::text and gate = 'contract' and hash = $2::text `
        + `and approved_at is not null and expires_at > clock_timestamp() and used_at is null and voided_at is null returning 1) `
        + `select underpin.assert((select count(*) from used) = 1, 'APPROVAL', 'no live approval matches this exact change')`,
        [ctx.runId, op.approvalHash],
      ));
    }
    effect.push(
      plain(`lock table ${t.rel} in access exclusive mode`),
      plain(`with drift as (select id from ${t.rel} where ${pairDrift(t)} order by id limit 10) `
        + `select underpin.assert(count(*) = 0, 'DRIFT', 'rows disagree: ' || string_agg(id::text, ', ' order by id)) from drift`),
    );
    if (!t.rehearsal) {
      effect.push(plain(
        `select underpin.assert(count(*) = 0, 'OLD_APP_ACTIVE', count(*) || ' recent writes to the old column') `
        + `from underpin.old_writes where at > clock_timestamp() - $1::int * interval '1 millisecond'`,
        [op.quietMs],
      ));
    }
    return {
      key: 'contract:drop',
      title: 'Archive and drop the old price column',
      effect,
      counted: plain(`insert into ${t.archive} (run_id, id, old_value) select $1::text, id, price from ${t.rel} returning 1`, [ctx.runId]),
      after: [...dropTriggers(t), plain(`alter table ${t.rel} drop column price`)],
      lock: 'ACCESS EXCLUSIVE',
      lockNote: 'Reads and writes wait while the old values are checked and archived. Any failed check leaves everything as it was.',
      reversible: true, risk: 'high',
    };
  },
  undo_contract: (op, ctx, t) => ({
    key: 'undo:contract',
    title: 'Bring back the old price column',
    effect: [QUIET, plain(`alter table ${t.rel} add column price text`)],
    // Rows untouched since the drop get their archived text; changed or new rows get text made from the new pair.
    counted: plain(
      `update ${t.rel} p set price = s.old_text from (select c.id, case when a.id is not null `
      + `and (c.price_minor, c.price_currency) is not distinct from (${t.f('a.old_value')}, ${t.g('a.old_value')}) then a.old_value `
      + `else ${formatSql('c.price_minor', 'c.price_currency')} end as old_text `
      + `from ${t.rel} c left join ${t.archive} a on a.run_id = $1::text and a.id = c.id) s where s.id = p.id returning 1`,
      [ctx.runId],
    ),
    after: [
      // The new app may have stored a price since the drop that the old text cannot hold. Better no undo than a wrong one.
      plain(`with drift as (select id from ${t.rel} where ${pairDrift(t)} order by id limit 10) `
        + `select underpin.assert(count(*) = 0, 'UNSUPPORTED_PRICE', 'the old column cannot hold the prices of rows ' || string_agg(id::text, ', ' order by id)) from drift`),
      ...triggerSqls(t).map((sql) => plain(sql)),
    ],
    lock: 'ACCESS EXCLUSIVE', lockNote: 'Reads and writes wait while the old text is written back.',
    reversible: false, risk: 'high',
  }),
  rollback_expand: (op, ctx, t) => ({
    key: 'rollback:expand',
    title: 'Remove everything the run added',
    effect: [
      plain(`select underpin.assert(exists (select 1 from information_schema.columns where table_schema = $1::text and table_name = $2::text and column_name = 'price'), `
        + `'NO_OLD_COLUMN', 'undo the contract step first')`, [t.schema, t.table]),
      // A rollback can start from any half-finished expand, so here the objects may be missing.
      ...dropTriggers(t, 'if exists '),
      plain(`alter table ${t.rel} drop constraint if exists ${t.check}, drop column if exists price_minor, drop column if exists price_currency`),
      plain(`drop function if exists ${t.triggerFn}()`),
      plain(`drop function if exists ${t.logFn}()`),
      plain(`drop function if exists ${t.fns}.parse_minor(text)`),
      plain(`drop function if exists ${t.fns}.parse_currency(text)`),
    ],
    lock: 'ACCESS EXCLUSIVE', lockNote: 'Held for a moment. No rows are rewritten.',
    reversible: false, risk: 'medium',
  }),
};

function opText(op, ctx) {
  const plan = ctx.plan ?? null;
  return stableJson({
    op,
    schema: ctx.schema ?? 'public',
    table: ctx.table ?? 'products',
    plan: plan && { transforms: plan.transforms, defaultCurrency: plan.defaultCurrency },
  });
}

/** The value `compileOp` stores in `ledger.op_hash`, for reconcile checks. */
export const opHash = (op, ctx) => sha256(opText(op, ctx));

/**
 * @param {{type:string}} op
 * @param {{runId:string, epoch:number, schema?:string, table?:string, plan?:object}} ctx
 */
export function compileOp(op, ctx) {
  if (!op || !Object.hasOwn(OP_SCHEMAS, op.type)) fail([`unknown operation ${op?.type}`]);
  const errors = check(OP_SCHEMAS[op.type], op, 'op');
  if (typeof ctx?.runId !== 'string' || !ctx.runId) errors.push('ctx.runId is required');
  if (!Number.isInteger(ctx?.epoch)) errors.push('ctx.epoch must be an integer');
  if (errors.length) fail(errors);

  const t = target(ctx);
  const { key, title, effect, counted, after = [], detail = null, lock, lockNote, reversible, risk } = BUILDERS[op.type](op, ctx, t);

  const statements = [
    plain("set local lock_timeout = '2s'"),
    plain('select underpin.fence($1::text, $2::int)', [ctx.runId, ctx.epoch]),
    ...effect,
  ];
  // A rehearsal shares the run id but must never look like progress on the real table, so it writes no ledger row.
  if (t.rehearsal) {
    if (counted) statements.push(counted);
  } else {
    const base = counted?.params ?? [];
    const p = (i) => `$${base.length + i}`;
    statements.push(plain(
      `${counted ? `with eff as (${counted.sql}) ` : ''}insert into underpin.ledger (run_id, step_key, op_hash, affected, detail, epoch) `
      + `select ${p(1)}::text, ${p(2)}::text, encode(sha256(convert_to(${p(3)}::text, 'UTF8')), 'hex'), `
      + `${counted ? '(select count(*) from eff)::int' : '0'}, ${p(4)}::text::jsonb, ${p(5)}::int`,
      [...base, ctx.runId, key, opText(op, ctx), detail && JSON.stringify(detail), ctx.epoch],
    ));
  }
  statements.push(...after);
  return { key, title, statements, lock, lockNote, reversible, risk };
}

/** Ids whose new pair is not what the old text parses to. */
export function driftSql(ctx) {
  const t = target(ctx);
  return `select id from ${t.rel} where ${pairDrift(t)} order by id`;
}

const rangeWhere = (from, to) => {
  if (from == null && to == null) return '';
  const errors = [...check(id, from, 'from'), ...check(id, to, 'to')];
  if (errors.length) fail(errors);
  return ` where id between ${from} and ${to}`;
};

/** One character per row, ordered by id, in column `states`. Needs both the old and the new columns. */
export function stateStringSql(ctx, from, to) {
  const t = target(ctx);
  const covered = t.rehearsal
    ? 'true'
    : `coalesce(id <@ (select range_agg(int8range((detail->>'from')::bigint, (detail->>'to')::bigint, '[]')) `
      + `from underpin.ledger where run_id = ${lit(ctx.runId)} and step_key like 'backfill:%'), false)`;
  return `select coalesce(string_agg(case `
    + `when m is not null or c is not null then case when (m, c) is not distinct from (fm, fc) then '1' else 'x' end `
    + `when not covered then '0' when fm is null and fc is null then 'q' else 'x' end, '' order by id), '') as states `
    + `from (select id, price_minor as m, price_currency as c, ${t.f('price')} as fm, ${t.g('price')} as fc, ${covered} as covered `
    + `from ${t.rel}${rangeWhere(from, to)}) s`;
}

/** The state string for whatever phase the table is in. @returns {Promise<string>} */
export async function readRowStates(db, ctx, from, to) {
  const t = target(ctx);
  const { rows } = await db.query(
    `select coalesce(bool_or(column_name = 'price'), false) as old, count(*) filter (where column_name in ('price_minor', 'price_currency'))::int as new, `
    + `to_regprocedure($3::text) is not null and to_regprocedure($4::text) is not null as fns `
    + `from information_schema.columns where table_schema = $1::text and table_name = $2::text`,
    [t.schema, t.table, `${t.fns}.parse_minor(text)`, `${t.fns}.parse_currency(text)`],
  );
  const phase = rows[0];
  let sql;
  if (phase.old && phase.new === 2 && phase.fns) sql = stateStringSql(ctx, from, to);
  else {
    const mark = phase.new === 2 && !phase.old ? "case when price_minor is null then 'q' else '1' end" : "'0'";
    sql = `select coalesce(string_agg(${mark}, '' order by id), '') as states from ${t.rel}${rangeWhere(from, to)}`;
  }
  return (await db.query(sql)).rows[0].states;
}

/** Changes whenever someone alters the table's columns, triggers or constraints. */
export async function schemaFingerprint(db, ctx) {
  const t = target(ctx);
  const { rows } = await db.query(
    `select 'column' as kind, column_name::text as name, concat_ws('|', ordinal_position, data_type, is_nullable, column_default) as def
       from information_schema.columns where table_schema = $1::text and table_name = $2::text
     union all
     select 'trigger', tgname::text, tgenabled::text || '|' || pg_get_triggerdef(oid)
       from pg_trigger where tgrelid = to_regclass($3::text) and not tgisinternal
     union all
     select 'constraint', conname::text, convalidated::text || '|' || pg_get_constraintdef(oid)
       from pg_constraint where conrelid = to_regclass($3::text)`,
    [t.schema, t.table, t.rel],
  );
  // Sorted here because text ordering in SQL depends on the database collation.
  const lines = rows.map((r) => stableJson([r.kind, r.name, r.def])).sort();
  return sha256(stableJson(lines));
}
