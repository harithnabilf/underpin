export { seedSql, resetSql } from './seed.js';

/** Control schema: everything a fresh process needs to pick up a run it has never seen. Safe to repeat. */
export function bootstrapSql() {
  return `
create schema if not exists underpin;
create table if not exists underpin.runs (
  run_id text primary key,
  goal text,
  status text,
  epoch int not null default 0,
  holder text,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp()
);
create table if not exists underpin.decisions (
  run_id text not null,
  key text not null,
  value jsonb,
  primary key (run_id, key)
);
create table if not exists underpin.ledger (
  run_id text not null,
  step_key text not null,
  op_hash text not null,
  affected int,
  detail jsonb,
  epoch int,
  applied_at timestamptz not null default clock_timestamp(),
  primary key (run_id, step_key)
);
create table if not exists underpin.approvals (
  run_id text not null,
  gate text not null,
  hash text not null,
  approved_at timestamptz,
  expires_at timestamptz,
  used_at timestamptz,
  voided_at timestamptz,
  void_reason text,
  primary key (run_id, gate, hash)
);
create table if not exists underpin.old_writes (
  at timestamptz not null default clock_timestamp(),
  id bigint
);
create index if not exists old_writes_at on underpin.old_writes (at);
create table if not exists underpin.archive (
  run_id text not null,
  id bigint not null,
  old_value text,
  primary key (run_id, id)
);
create or replace function underpin.assert(ok boolean, code text, detail text) returns boolean
  language plpgsql volatile as $fn$
begin
  if ok is not true then
    raise exception '%: %', code, coalesce(detail, '') using errcode = 'UP001';
  end if;
  return true;
end
$fn$;
create or replace function underpin.fence(run text, ep int) returns boolean
  language plpgsql volatile as $fn$
declare
  current_epoch int;
begin
  -- The share lock makes a new claimant wait until this transaction ends.
  select r.epoch into current_epoch from underpin.runs r where r.run_id = run for share;
  if current_epoch is distinct from ep then
    raise exception 'FENCED: epoch % is stale, the run is at epoch %', ep, coalesce(current_epoch::text, 'none')
      using errcode = 'UP001';
  end if;
  return true;
end
$fn$;
`;
}
