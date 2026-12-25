# Kill test results

Written by `scripts/chaos.mjs`. Do not edit by hand.

- Command: `node scripts/chaos.mjs --runs 40`
- Started: 2026-12-25T08:04:14.107Z
- Took: 271 s
- Machine: Intel(R) Xeon(R) Processor @ 2.30GHz, 4 cores, 16 GB, linux 6.18.44-fc-v5705, Node v22.24.0
- Table: 2000 synthetic rows, batches of 100
- Agents: rule-based (no LLM). Database: PGlite on disk, one process per run
- Control: 4 uninterrupted runs side by side, slowest 7788 ms in all and 1800 ms after boot, 27 ledger steps

Each seed starts the CLI with random armed faults, kills the process with SIGKILL 1 to 4 times at random moments, then lets it finish. A run passes when the process exits 0 and the database on disk has the same final table as the control, the same ledger steps with the same row counts, and an archive equal to the original old column. About 15% of kills are timed from process start across the boot, the rest from the first engine event across the time the control needed after boot. A planned kill does not land if the process finishes first, which is common after a restart because less work is left. "boot" means the process died before it printed a phase.

## With the ledger lookup

The normal build.

| Measure | Count |
| --- | --- |
| Runs | 40 |
| Matched the control run in every check | 40 |
| Failed a check | 0 |
| SIGKILLs that landed | 80 |
| Restarts | 80 |
| Steps adopted from the ledger | 28 |

Last phase printed before each kill: backfill 9, verify 3, review 8, rehearse 19, survey 22, expand 1, approve 2, contract 4, constrain 4, boot 5, ask 2, plan 1.

Faults that fired: profile_column:garbage 5, dry_run_plan:error 4, model:hang 5, inspect_schema:error 3, dry_run_plan:hang 6, inspect_schema:hang 7, dry_run_plan:garbage 5, rehearse:garbage 7, apply_op:hang 4, verify_full:error 3, apply_op:garbage 10, verify_full:lost_ack 6, profile_column:error 6, dry_run_plan:lost_ack 3, inspect_schema:lost_ack 3, profile_column:lost_ack 5, apply_op:error 7, inspect_schema:garbage 4, apply_op:lost_ack 10, profile_column:hang 5, rehearse:error 8, rehearse:lost_ack 5, model:garbage 2, verify_full:garbage 1, model:error 7, test_transform:garbage 1, rehearse:hang 5, model:lost_ack 1, verify_full:hang 1.

### Failures

None.

## Ablation: ledger lookup switched off

The same seeds, planned kills and faults with `UNDERPIN_NO_RECONCILE=1`, so a retry no longer checks whether the step already committed. The ledger table and its primary key are still there.

| Measure | Count |
| --- | --- |
| Runs | 40 |
| Matched the control run in every check | 23 |
| Failed a check | 17 |
| SIGKILLs that landed | 87 |
| Restarts | 87 |
| Steps adopted from the ledger | 0 |

Last phase printed before each kill: backfill 7, verify 5, review 14, rehearse 27, approve 1, survey 22, expand 4, plan 1, constrain 1, boot 5.

Faults that fired: profile_column:garbage 5, dry_run_plan:error 2, model:hang 5, inspect_schema:error 3, dry_run_plan:hang 6, inspect_schema:hang 7, dry_run_plan:garbage 4, dry_run_plan:lost_ack 5, model:garbage 4, model:error 7, rehearse:garbage 13, rehearse:hang 12, rehearse:error 13, verify_full:error 2, apply_op:garbage 5, profile_column:error 6, verify_full:garbage 2, inspect_schema:lost_ack 3, profile_column:lost_ack 5, apply_op:hang 2, inspect_schema:garbage 4, apply_op:error 4, profile_column:hang 4, rehearse:lost_ack 4, apply_op:lost_ack 6, model:lost_ack 1, verify_full:lost_ack 4, verify_full:hang 1.

### Failures

- Seed 4: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 6: exit code 1: column "price_minor" of relation "products" already exists; final table differs from the control run; old column still there; ledger steps missing: backfill:1-100, backfill:1001-1100, backfill:101-200, backfill:1101-1200, backfill:1201-1300; archive differs from the original old column
- Seed 7: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 13: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 14: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 18: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 21: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 22: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table differs from the control run; old column still there; ledger steps missing: backfill:1201-1300, backfill:1301-1400, backfill:1401-1500, backfill:1501-1600, backfill:1601-1700; archive differs from the original old column
- Seed 24: exit code 1: column "price_minor" of relation "products" already exists; final table differs from the control run; old column still there; ledger steps missing: backfill:1-100, backfill:1001-1100, backfill:101-200, backfill:1101-1200, backfill:1201-1300; archive differs from the original old column
- Seed 25: exit code 1: trigger "products_price_sync" for relation "products" already exists; final table differs from the control run; old column still there; ledger steps missing: backfill:1-100, backfill:1001-1100, backfill:101-200, backfill:1101-1200, backfill:1201-1300; archive differs from the original old column
- Seed 26: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 27: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 32: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 33: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 34: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 35: exit code 1: constraint "products_price_pair" for relation "products" already exists; old column still there; ledger steps missing: constrain:validate, contract:drop; archive differs from the original old column
- Seed 40: exit code 1: column "price_minor" of relation "products" already exists; final table differs from the control run; old column still there; ledger steps missing: backfill:1-100, backfill:1001-1100, backfill:101-200, backfill:1101-1200, backfill:1201-1300; archive differs from the original old column
