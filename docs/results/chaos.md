# Kill test results

Written by `scripts/chaos.mjs`. Do not edit by hand.

- Command: `node scripts/chaos.mjs --runs 40`
- Started: 2026-12-25T08:28:40.901Z
- Took: 191 s
- Machine: Intel(R) Xeon(R) Processor @ 2.30GHz, 4 cores, 16 GB, linux 6.18.44-fc-v5705, Node v22.24.0
- Table: 2000 synthetic rows, batches of 100
- Agents: rule-based (no LLM). Database: PGlite on disk, one process per run
- Control: 4 uninterrupted runs side by side, slowest 5470 ms in all and 1269 ms after boot, 26 ledger steps

Each seed starts the CLI with random armed faults, kills the process with SIGKILL 1 to 4 times at random moments, then lets it finish. A run passes when the process exits 0 and the database on disk has the same final table as the control, the same ledger steps with the same row counts, and an archive equal to the original old column. About 15% of kills are timed from process start across the boot, the rest from the first engine event across the time the control needed after boot. A planned kill does not land if the process finishes first, which is common after a restart because less work is left. "boot" means the process died before it printed a phase.

## With the ledger lookup

The normal build.

| Measure | Count |
| --- | --- |
| Runs | 40 |
| Matched the control run in every check | 40 |
| Failed a check | 0 |
| SIGKILLs that landed | 91 |
| Restarts | 91 |
| Steps adopted from the ledger | 27 |

Last phase printed before each kill: rehearse 25, review 11, ask 4, survey 22, verify 7, approve 2, contract 2, constrain 2, done 1, backfill 6, expand 3, boot 6.

Faults that fired: profile_column:garbage 5, dry_run_plan:error 2, rehearse:garbage 10, model:hang 6, inspect_schema:error 3, dry_run_plan:hang 6, inspect_schema:hang 7, dry_run_plan:garbage 5, rehearse:lost_ack 7, model:garbage 4, model:error 8, apply_op:hang 3, rehearse:error 10, verify_full:error 2, apply_op:garbage 11, verify_full:lost_ack 10, verify_full:garbage 1, verify_full:hang 2, apply_op:error 9, profile_column:error 7, dry_run_plan:lost_ack 4, inspect_schema:lost_ack 3, profile_column:lost_ack 5, check_dependents:error 1, inspect_schema:garbage 4, apply_op:lost_ack 6, check_dependents:hang 1, profile_column:hang 5, rehearse:hang 3, model:lost_ack 2.

### Failures

None.

## Ablation: ledger lookup switched off

The same seeds, planned kills and faults with `UNDERPIN_NO_RECONCILE=1`, so a retry no longer checks whether the step already committed. The ledger table and its primary key are still there.

| Measure | Count |
| --- | --- |
| Runs | 40 |
| Matched the control run in every check | 23 |
| Failed a check | 17 |
| SIGKILLs that landed | 80 |
| Restarts | 80 |
| Steps adopted from the ledger | 0 |

Last phase printed before each kill: rehearse 27, review 10, backfill 5, survey 18, verify 4, constrain 3, approve 4, boot 6, plan 1, expand 1, ask 1.

Faults that fired: profile_column:garbage 5, dry_run_plan:error 2, rehearse:garbage 12, inspect_schema:error 3, dry_run_plan:hang 6, inspect_schema:hang 7, model:hang 4, dry_run_plan:garbage 4, apply_op:lost_ack 5, rehearse:hang 7, rehearse:error 11, verify_full:error 3, apply_op:garbage 5, verify_full:lost_ack 4, apply_op:hang 2, profile_column:error 6, dry_run_plan:lost_ack 4, inspect_schema:lost_ack 3, profile_column:lost_ack 5, model:garbage 3, apply_op:error 6, inspect_schema:garbage 4, profile_column:hang 4, rehearse:lost_ack 6, verify_full:garbage 1, model:error 4, model:lost_ack 2, verify_full:hang 1.

### Failures

- Seed 1: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 3: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table differs from the control run; old column still there; ledger steps missing: backfill:1001-1100, backfill:1101-1200, backfill:1201-1300, backfill:1301-1400, backfill:1401-1500; archive differs from the original old column
- Seed 4: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 6: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 10: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table differs from the control run; old column still there; ledger steps missing: backfill:1001-1100, backfill:1101-1200, backfill:1201-1300, backfill:1301-1400, backfill:1401-1500; archive differs from the original old column
- Seed 11: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 13: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 14: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 18: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 21: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 25: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 26: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 27: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 32: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 33: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 37: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
- Seed 40: exit code 1: duplicate key value violates unique constraint "ledger_pkey"; final table cannot be compared: column "price_minor" does not exist
