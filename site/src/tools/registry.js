import { TRANSFORMS, candidatesFor, shapeSql } from './transforms.js';
import { compileOp, driftSql, opHash } from './compile.js';
import { sha256, stableJson } from '../core/hash.js';

/**
 * Every tool an agent or the operator can use, with typed input and output.
 * Effect tools carry `reconcile`, which looks for a committed ledger row before each attempt.
 */

const IDS = Object.keys(TRANSFORMS);
const ident = { type: 'string', pattern: '^[a-z_][a-z0-9_]*$', max: 63 };
const int = { type: 'int', min: 0 };
const str = { type: 'string' };
const transformId = { type: 'string', enum: IDS };
const transformList = { type: 'array', items: transformId, min: 1, max: IDS.length };
const currency = { type: 'string', enum: ['MYR', 'USD', 'SGD', 'JPY'] };
const nullable = (s) => ({ ...s, nullable: true });
const list = (items, more = {}) => ({ type: 'array', items, ...more });
const obj = (props, optional = []) => ({ type: 'object', props, required: Object.keys(props).filter((k) => !optional.includes(k)) });

const shapeRow = obj({ shape: str, count: int, example: nullable(str), candidates: list(transformId) });
const profile = obj({ sampled: int, shapes: list(shapeRow) });

const REHEARSAL = 'underpin_rehearsal';
const table = (ctx) => `${ctx.schema ?? 'public'}.${ctx.table ?? 'products'}`;
const fnSchema = (ctx) => ((ctx.schema ?? 'public') === 'public' ? 'underpin' : ctx.schema);
const num = (v) => (v === null || v === undefined ? null : Number(v));
const toShape = (r) => ({
  shape: r.shape ?? '(null)',
  count: num(r.count),
  example: r.example ?? null,
  candidates: r.example === null || r.example === undefined ? [] : candidatesFor(r.example),
});

async function shapesOf(ctx, column, limit) {
  const { rows } = await ctx.db.query(
    `select ${shapeSql('v')} as shape, count(*)::int as count, min(v) as example
       from (select "${column}" as v from ${table(ctx)} order by id limit $1) s
      group by 1 order by 2 desc, 1`, [limit]);
  const shapes = rows.map(toShape);
  return { sampled: shapes.reduce((sum, s) => sum + s.count, 0), shapes };
}

const digestSql = (t) => `select md5(coalesce(string_agg(id || ':' || coalesce(price, '<null>'), '|' order by id), '')) as digest from ${t}`;

/** SQL test for "this transform reads this text". Some patterns depend on the default currency's exponent. */
function readable(id, cur, col) {
  const t = TRANSFORMS[id];
  const pattern = t.patternFor ? t.patternFor(cur) : t.pattern;
  return pattern ? `btrim(${col}) ~ '${pattern.replaceAll("'", "''")}'` : 'false';
}

/** Ledger lookup shared by all effect tools. The hash check stops a reused key hiding a different operation. */
async function findLedger(ctx, key, hash) {
  const { rows } = await ctx.db.query(
    'select op_hash, affected, detail from underpin.ledger where run_id = $1 and step_key = $2', [ctx.runId, key]);
  if (!rows.length) return null;
  if (hash && rows[0].op_hash !== hash) {
    throw Object.assign(new Error(`LEDGER_MISMATCH: ${key} was committed with different contents`), { code: 'UP001' });
  }
  return rows[0];
}

/** Batches that follow the rows that exist, so gaps in the ids cost nothing. */
export async function batchRanges(db, rel, size) {
  const { rows } = await db.query(
    `select min(id) as lo, max(id) as hi from (select id, (row_number() over (order by id) - 1) / $1::int as b from ${rel}) s group by b order by b`, [size]);
  return rows.map((r) => ({ from: Number(r.lo), to: Number(r.hi) }));
}

const planHash = async (args) => (await sha256(stableJson(args))).slice(0, 16);

/** Full migration and undo on a copy. Compiled against the rehearsal schema, so no step can touch the real table or ledger. */
async function runRehearsal(args, ctx) {
  const { db } = ctx;
  const started = Date.now();
  const rctx = { ...ctx, schema: REHEARSAL, plan: { ...args } };
  const step = (op) => db.tx(compileOp(op, rctx).statements);
  const clone = `${REHEARSAL}.${ctx.table ?? 'products'}`;
  const fence = { sql: 'select underpin.fence($1::text, $2::int)', params: [ctx.runId, ctx.epoch] };
  // Drops what an interrupted attempt left behind, so every attempt starts from the live data.
  await db.tx([
    fence,
    { sql: `drop schema if exists ${REHEARSAL} cascade`, params: [] },
    { sql: `create schema ${REHEARSAL}`, params: [] },
    { sql: `create table ${clone} (like ${table(ctx)} including all)`, params: [] },
    { sql: `insert into ${clone} select * from ${table(ctx)}`, params: [] },
  ]);
  const digest = async () => (await db.query(digestSql(clone))).rows[0].digest;
  const { rows: [span] } = await db.query(`select count(*)::int as rows from ${clone}`);
  const oldDigestBefore = await digest();
  for (const type of ['add_columns', 'create_parse_functions', 'create_sync_trigger']) await step({ type });
  for (const { from, to } of await batchRanges(db, clone, Math.max(args.batchSize, 5000))) {
    await step({ type: 'backfill_batch', from, to });
  }
  const drift = (await db.query(driftSql(rctx))).rows.length;
  await step({ type: 'add_pair_check' });
  await step({ type: 'validate_pair_check' });
  await step({ type: 'contract', approvalHash: 'rehearsal', quietMs: 0 });
  await step({ type: 'undo_contract' });
  const oldDigestAfterUndo = await digest();
  const result = {
    ok: drift === 0 && oldDigestBefore === oldDigestAfterUndo,
    rows: span.rows, ms: Date.now() - started, oldDigestBefore, oldDigestAfterUndo, drift,
  };
  const hash = await planHash(args);
  await db.tx([
    fence,
    { sql: `drop schema ${REHEARSAL} cascade`, params: [] },
    {
      sql: `insert into underpin.ledger (run_id, step_key, op_hash, affected, detail, epoch)
            values ($1::text, $2::text, $3::text, $4::int, $5::text::jsonb, $6::int)`,
      params: [ctx.runId, `rehearse:${hash}`, hash, span.rows, JSON.stringify(result), ctx.epoch],
    },
  ]);
  return result;
}

const define = (tools) => Object.fromEntries(tools.map((t) => [t.name, t]));

export const TOOLS = define([
  {
    name: 'inspect_schema',
    description: 'Columns, types, primary key and row count of the table.',
    input: obj({}),
    output: obj({ table: str, key: nullable(str), columns: list(obj({ name: str, type: str, nullable: { type: 'boolean' } })), rowCount: int }),
    timeoutMs: 4000,
    async run(_args, ctx) {
      const params = [ctx.schema ?? 'public', ctx.table ?? 'products'];
      const cols = await ctx.db.query(
        `select column_name as name, data_type as type, is_nullable = 'YES' as nullable
           from information_schema.columns where table_schema = $1 and table_name = $2 order by ordinal_position`, params);
      const key = await ctx.db.query(
        `select a.attname::text as name from pg_index i
           join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
          where i.indisprimary and i.indrelid = ($1 || '.' || $2)::regclass limit 1`, params);
      const count = await ctx.db.query(`select count(*)::int as c from ${table(ctx)}`);
      return { table: table(ctx), key: key.rows[0]?.name ?? null, columns: cols.rows, rowCount: num(count.rows[0].c) };
    },
  },
  {
    name: 'profile_column',
    description: 'Groups the first `limit` values of a text column by shape, with counts, an example and the transforms that could read it.',
    input: obj({ column: ident, limit: { type: 'int', min: 1, max: 5000 } }),
    output: profile,
    timeoutMs: 6000,
    fallback: 'sample_rows',
    run: (args, ctx) => shapesOf(ctx, args.column, args.limit),
  },
  {
    name: 'sample_rows',
    description: 'Same output as profile_column from at most 200 rows. Cheaper and less complete.',
    input: obj({ column: ident, limit: { type: 'int', min: 1, max: 5000 } }),
    output: profile,
    timeoutMs: 4000,
    run: (args, ctx) => shapesOf(ctx, args.column, Math.min(args.limit, 200)),
  },
  {
    name: 'list_transforms',
    description: 'The closed set of transforms a plan may use.',
    input: obj({}),
    output: obj({ transforms: list(obj({ id: transformId, label: str, ambiguous: { type: 'boolean' } })) }),
    timeoutMs: 2000,
    run: async () => ({ transforms: Object.values(TRANSFORMS).map(({ id, label, ambiguous }) => ({ id, label, ambiguous: !!ambiguous })) }),
  },
  {
    name: 'test_transform',
    description: 'Runs one transform on example texts in Postgres. minor is null when the transform does not read the text.',
    input: obj({ transform: transformId, examples: list({ type: 'string', max: 200 }, { min: 1, max: 20 }), defaultCurrency: currency }),
    output: obj({ results: list(obj({ input: str, minor: nullable({ type: 'int' }), currency: nullable(str) })) }),
    timeoutMs: 4000,
    async run(args, ctx) {
      const t = TRANSFORMS[args.transform];
      const pattern = readable(args.transform, args.defaultCurrency, 'x');
      const { rows } = await ctx.db.query(
        `select x as input,
                case when ${pattern} then (${t.minorSql('btrim(x)', args.defaultCurrency)})::bigint end as minor,
                case when ${pattern} then (${t.currencySql('btrim(x)', args.defaultCurrency)})::text end as currency
           from jsonb_array_elements_text($1::jsonb) with ordinality e(x, i) order by i`, [JSON.stringify(args.examples)]);
      return { results: rows.map((r) => ({ input: r.input, minor: num(r.minor), currency: r.currency ?? null })) };
    },
  },
  {
    name: 'dry_run_plan',
    description: 'Checks a plan against every row and writes nothing. Reports each shape the plan cannot read.',
    input: obj({ transforms: transformList, defaultCurrency: currency }),
    output: obj({ rows: int, mapped: int, unmapped: int, unmappedShapes: list(shapeRow), ambiguousRows: int }),
    timeoutMs: 15000,
    async run(args, ctx) {
      const hit = (ids) => ids.map((id) => readable(id, args.defaultCurrency, 'price')).join(' or ') || 'false';
      const mapped = `coalesce(${hit(args.transforms)}, false)`;
      const { rows: [total] } = await ctx.db.query(
        `select count(*)::int as rows, count(*) filter (where ${mapped})::int as mapped,
                count(*) filter (where ${hit(IDS.filter((id) => TRANSFORMS[id].ambiguous))})::int as ambiguous from ${table(ctx)}`);
      const { rows } = await ctx.db.query(
        `select ${shapeSql('price')} as shape, count(*)::int as count, min(price) as example
           from ${table(ctx)} where not ${mapped} group by 1 order by 2 desc, 1 limit 200`);
      return {
        rows: num(total.rows), mapped: num(total.mapped), unmapped: num(total.rows) - num(total.mapped),
        unmappedShapes: rows.map(toShape), ambiguousRows: num(total.ambiguous),
      };
    },
  },
  {
    name: 'verify_full',
    description: 'Compares every row of the new columns with the old text.',
    input: obj({}),
    output: obj({ rows: int, drift: int, driftIds: list({ type: 'int' }, { max: 20 }), quarantined: int, digest: str }),
    timeoutMs: 15000,
    async run(_args, ctx) {
      const f = fnSchema(ctx);
      const differs = `(price_minor, price_currency) is distinct from (${f}.parse_minor(price), ${f}.parse_currency(price))`;
      const { rows: [r] } = await ctx.db.query(
        `select count(*)::int as rows, count(*) filter (where ${differs})::int as drift,
                count(*) filter (where price_minor is null and price_currency is null and ${f}.parse_minor(price) is null)::int as quarantined,
                md5(coalesce(string_agg(id || ':' || coalesce(price_minor::text, '-') || coalesce(price_currency, '-'), '|' order by id), '')) as digest
           from ${table(ctx)}`);
      const ids = num(r.drift) ? (await ctx.db.query(`select id from ${table(ctx)} where ${differs} order by id limit 20`)).rows : [];
      return { rows: num(r.rows), drift: num(r.drift), driftIds: ids.map((x) => Number(x.id)), quarantined: num(r.quarantined), digest: r.digest };
    },
  },
  {
    name: 'check_dependents',
    description: 'Everything attached to the old column that a drop would lose or trip over: views, functions, indexes, constraints, defaults, triggers.',
    input: obj({}),
    output: obj({ dependents: list(obj({ kind: str, name: str })) }),
    timeoutMs: 4000,
    async run(_args, ctx) {
      const own = `${ctx.table ?? 'products'}_price_`;
      const { rows } = await ctx.db.query(
        `with col as (select attrelid, attnum, attnotnull from pg_attribute where attrelid = $1::regclass and attname = 'price' and not attisdropped)
         select distinct kind, name from (
           select case when v.oid is not null then 'view' when p.oid is not null then 'function' else 'index' end as kind,
                  coalesce(v.oid::regclass::text, p.oid::regprocedure::text, i.oid::regclass::text) as name
             from pg_depend d
             join col on col.attrelid = d.refobjid and col.attnum = d.refobjsubid
             left join pg_rewrite w on d.classid = 'pg_rewrite'::regclass and w.oid = d.objid
             left join pg_class v on v.oid = w.ev_class
             left join pg_proc p on d.classid = 'pg_proc'::regclass and p.oid = d.objid
             left join pg_class i on d.classid = 'pg_class'::regclass and i.oid = d.objid and i.relkind = 'i'
            where d.refclassid = 'pg_class'::regclass and coalesce(v.oid, p.oid, i.oid) is not null
           union all
           select 'constraint', c.conname::text from pg_constraint c join col on c.conrelid = col.attrelid and col.attnum = any(c.conkey) where c.contype <> 'n'
           union all
           select 'default', pg_get_expr(ad.adbin, ad.adrelid) from pg_attrdef ad join col on ad.adrelid = col.attrelid and ad.adnum = col.attnum
           union all
           select 'not null rule', 'price' from col where attnotnull
           union all
           select 'trigger', g.tgname::text from pg_trigger g join col on g.tgrelid = col.attrelid and col.attnum = any(g.tgattr::int2[])
            where not g.tgisinternal and not starts_with(g.tgname::text, $2::text)
         ) s order by 1, 2`, [table(ctx), own]);
      return { dependents: rows };
    },
  },
  {
    name: 'old_writers',
    description: 'How many writes to the old column landed within the quiet window.',
    input: obj({ quietMs: int }),
    output: obj({ recent: int, lastWriteMsAgo: nullable({ type: 'number', min: 0 }) }),
    timeoutMs: 4000,
    async run(args, ctx) {
      const { rows: [r] } = await ctx.db.query(
        `select count(*) filter (where at > clock_timestamp() - $1::int * interval '1 millisecond')::int as recent,
                greatest(0, round(extract(epoch from clock_timestamp() - max(at)) * 1000))::float8 as ago
           from underpin.old_writes`, [args.quietMs]);
      return { recent: num(r.recent), lastWriteMsAgo: num(r.ago) };
    },
  },
  {
    name: 'rehearse',
    description: 'Runs the whole migration and its undo on a copy of the table, then compares the old column before and after.',
    input: obj({ transforms: transformList, defaultCurrency: currency, batchSize: { type: 'int', min: 1, max: 5000 } }),
    output: obj({ ok: { type: 'boolean' }, rows: int, ms: { type: 'number', min: 0 }, oldDigestBefore: str, oldDigestAfterUndo: str, drift: int }),
    effect: true,
    timeoutMs: 60000,
    run: runRehearsal,
    async reconcile(args, ctx) {
      const hash = await planHash(args);
      const row = await findLedger(ctx, `rehearse:${hash}`, hash);
      return row ? row.detail : null;
    },
  },
  {
    name: 'apply_op',
    description: 'Compiles one typed operation and commits it together with its ledger row.',
    input: obj({ op: { type: 'any' } }),
    output: obj({ key: str, affected: nullable(int) }),
    effect: true,
    timeoutMs: 12000,
    async run(args, ctx) {
      const compiled = compileOp(args.op, ctx);
      await ctx.db.tx(compiled.statements);
      const row = await findLedger(ctx, compiled.key);
      return { key: compiled.key, affected: num(row?.affected) };
    },
    async reconcile(args, ctx) {
      const compiled = compileOp(args.op, ctx);
      const row = await findLedger(ctx, compiled.key, await opHash(args.op, ctx));
      return row ? { key: compiled.key, affected: num(row.affected) } : null;
    },
  },
]);
