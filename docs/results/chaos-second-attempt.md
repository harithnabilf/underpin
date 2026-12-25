# Kill test results

Kept as a record. Seed 23 failed here: a kill in the instant Postgres creates its lock file left that file empty, and the database would not open again. Fixed in `site/src/db/node.js`. The latest result is in `chaos.md`.

Written by `scripts/chaos.mjs`. Do not edit by hand.

- Command: `node scripts/chaos.mjs --runs 40`
- Started: 2026-12-25T08:22:54.838Z
- Took: 269 s
- Machine: Intel(R) Xeon(R) Processor @ 2.30GHz, 4 cores, 16 GB, linux 6.18.44-fc-v5705, Node v22.24.0
- Table: 2000 synthetic rows, batches of 100
- Agents: rule-based (no LLM). Database: PGlite on disk, one process per run
- Control: 4 uninterrupted runs side by side, slowest 9611 ms in all and 2149 ms after boot, 26 ledger steps

Each seed starts the CLI with random armed faults, kills the process with SIGKILL 1 to 4 times at random moments, then lets it finish. A run passes when the process exits 0 and the database on disk has the same final table as the control, the same ledger steps with the same row counts, and an archive equal to the original old column. About 15% of kills are timed from process start across the boot, the rest from the first engine event across the time the control needed after boot. A planned kill does not land if the process finishes first, which is common after a restart because less work is left. "boot" means the process died before it printed a phase.

## With the ledger lookup

The normal build.

| Measure | Count |
| --- | --- |
| Runs | 40 |
| Matched the control run in every check | 39 |
| Failed a check | 1 |
| SIGKILLs that landed | 81 |
| Restarts | 81 |
| Steps adopted from the ledger | 27 |

Last phase printed before each kill: rehearse 25, review 9, survey 18, verify 7, constrain 5, backfill 5, expand 3, boot 5, done 1, plan 1, approve 1, contract 1.

Faults that fired: profile_column:garbage 5, dry_run_plan:error 2, rehearse:garbage 10, model:hang 5, inspect_schema:error 3, dry_run_plan:hang 6, inspect_schema:hang 7, dry_run_plan:garbage 4, dry_run_plan:lost_ack 5, model:garbage 4, model:error 6, apply_op:hang 7, rehearse:error 8, verify_full:error 1, apply_op:garbage 9, verify_full:lost_ack 7, verify_full:garbage 5, verify_full:hang 3, apply_op:error 9, profile_column:error 6, inspect_schema:lost_ack 3, profile_column:lost_ack 5, inspect_schema:garbage 3, apply_op:lost_ack 10, profile_column:hang 5, rehearse:lost_ack 4, rehearse:hang 4, model:lost_ack 2, test_transform:garbage 1.

### Failures

- Seed 23: exit code 1: PGlite failed to initialize properly; final table cannot be compared: PGlite failed to initialize properly

## Ablation: ledger lookup switched off

The same seeds, planned kills and faults with `UNDERPIN_NO_RECONCILE=1`, so a retry no longer checks whether the step already committed. The ledger table and its primary key are still there.

| Measure | Count |
| --- | --- |
| Runs | 40 |
| Matched the control run in every check | 20 |
| Failed a check | 20 |
| SIGKILLs that landed | 73 |
| Restarts | 73 |
| Steps adopted from the ledger | 0 |

Last phase printed before each kill: rehearse 28, review 7, survey 19, expand 3, verify 4, constrain 1, boot 5, ask 1, plan 1, approve 1, backfill 3.

Faults that fired: profile_column:garbage 5, dry_run_plan:error 2, rehearse:garbage 13, inspect_schema:error 3, dry_run_plan:hang 6, inspect_schema:hang 6, model:hang 5, dry_run_plan:garbage 4, rehearse:hang 9, apply_op:hang 1, verify_full:error 1, apply_op:garbage 6, verify_full:lost_ack 7, profile_column:error 6, dry_run_plan:lost_ack 4, verify_full:garbage 2, inspect_schema:lost_ack 3, profile_column:lost_ack 5, apply_op:error 7, inspect_schema:garbage 4, rehearse:error 10, profile_column:hang 5, rehearse:lost_ack 6, model:garbage 2, apply_op:lost_ack 5, model:error 6, model:lost_ack 1, verify_full:hang 1.

### Failures

- Seed 1: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 4: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 6: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 9: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 10: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 13: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 14: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 18: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 21: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 24: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 25: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 26: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 27: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 30: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table differs from the control run; old column still there; ledger steps missing: backfill:1001-1100, backfill:101-200, backfill:1101-1200, backfill:1201-1300, backfill:1301-1400; archive differs from the original old column
- Seed 32: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 33: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 34: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 35: exit code 1: constraint "products_price_pair" for relation "products" already exists; old column still there; ledger steps missing: constrain:validate, contract:drop; archive differs from the original old column
- Seed 37: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 40: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
