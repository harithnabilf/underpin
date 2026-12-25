# Architecture

Underpin replaces `products.price`, a text column with mixed formats, with `price_minor bigint` and `price_currency text`. It follows the expand and contract pattern: add the new columns, keep both forms in sync, copy old rows in batches, verify, then drop the old column.

## The model decides what, the kernel decides whether

Reading messy data and choosing how to interpret it is a judgement, so agents do it. Whether a change is allowed, already done or safe to repeat has a definite answer, so ordinary code does that.

An agent can only call the tools its role lists, or finish with a result that matches a schema. It picks transform ids such as `comma_decimal` from a fixed list. No model output is ever run as SQL. The kernel turns approved choices into operations, and each operation compiles to known statements.

```mermaid
flowchart TB
  UI[Browser page or CLI] --> O[Orchestrator]
  O --> S[Surveyor]
  O --> P[Planner]
  O --> R[Reviewer]
  O --> V[Verifier]
  O --> K[Operator, kernel code]
  P -->|plan| R
  R -->|findings| P
  M[Model interface: rules or live] -.-> S & P & R & V
  S & P & R & V & K --> T[Tool runtime: permission, schema, breaker, retry]
  F[Fault switches] -.-> T
  T --> C[Read tools and operation compiler]
  H[Person: ambiguity and approval] --> O
  C --> D[(Postgres: data, ledger, decisions, approvals)]
  D -->|resume from here| O
  T --> L[Trace]
```

The phases are survey, plan, review, ask, rehearse, expand, backfill, verify, constrain, approve, contract and done.

## Agents and permissions

| Role | Job | Tools |
| --- | --- | --- |
| Surveyor | Describe the column from a sample of rows | `inspect_schema`, `profile_column`, `sample_rows` |
| Planner | Choose transforms, default currency and batch size | `list_transforms`, `test_transform` |
| Reviewer | Test the plan on every row and reject it if it misses something | `dry_run_plan`, `check_dependents` |
| Verifier | Compare old and new values, then pass or ask for repair | `verify_full` |
| Operator | Carry out the plan. This is kernel code and no model drives it. | `rehearse`, `apply_op`, `verify_full`, `old_writers` |

Roles are defined in `site/src/agents/roles.js`. A model that asks for a tool outside its role is refused before anything runs, and the trace shows `tool.denied`. It is asked once more with the allowed tools, then the rules take over. The runtime checks the role again on every call and refuses with `DENIED`, which is never retried.

The planner sees findings from a survey of the first 2,000 ids. The reviewer runs the plan over the whole table without writing. Rare formats are placed outside the sample, so the first plan is incomplete and the reviewer has something real to find. The two may go back and forth up to four times. If a live model still has no accepted plan, the rules get four more rounds. If the reviewer approves while rows remain that a known transform could convert, the kernel overrides it.

Prices such as `1,250` go to a person, because the text alone cannot say whether that is one thousand two hundred and fifty or one and a quarter. Rows that no transform fits, such as `call us`, are quarantined: their new columns stay null. The approval card gives their count and the first few examples, and the SQL console has a query that lists them.

## One model interface

Both providers in `site/src/model/` implement `decide(...)`, which returns either a tool call or a finished result.

`rules.js` picks the next action from its context and history. It is not a language model, and the interface labels it "Rule-based agents (no LLM)". `live.js` calls `/api/model` on `worker/index.js`, which holds the model binding or key and builds the system prompt itself. The browser cannot send its own system prompt or an unknown role, and the server refuses a conversation that is not a task followed by that role's own tool calls and their outputs. Bodies stop at 32 KB, and a request from another site's page is refused.

On Cloudflare, `worker/entry.js` adds a Durable Object that counts model calls per minute, per visitor and for everyone, so the limits hold across Worker instances. A visitor's address is kept only as a hash that changes daily. If a limit is reached or the counter does not answer, no model is called and the rules decide. A local server counts in memory instead.

The live demo uses gpt-oss-120b, held to the turn contract by a JSON Schema. We chose it after trial runs on Workers AI: one each with Mistral Small 3.1 and Gemma 4 26B, two with gpt-oss-20b, and one with GLM 4.7 Flash that we stopped early because its answers ran out of tokens or time. Those trials showed two common slips: writing the tool's name as the action, and sending the bare result without the turn around it. Each has only one meaning, so `live.js` now reads them, and the kernel still checks the tool name and the result.

`agent.js` checks every turn. After a contract violation it asks once more with the errors attached, then falls back to the rules. Model calls time out after 20 seconds and are retried twice. A fallback is recorded in the trace.

## Tool contracts

Each tool in `site/src/tools/registry.js` declares an input schema, an output schema, a timeout, and whether it has an effect. A call goes through these steps in `site/src/core/runtime.js`:

1. Check that the role may use the tool.
2. Validate the input.
3. Check the circuit breaker, using the fallback tool if there is one. `profile_column` falls back to `sample_rows`.
4. For an effect tool, look in the ledger to see whether the work is already committed.
5. Run with a timeout, then validate the output.
6. On a retryable failure, wait with exponential backoff and jitter, and return to step 3, so a breaker that has just opened sends the next attempt to the fallback tool or makes it wait.

There are four attempts by default. Timeouts, injected errors, lock timeouts (`55P03`), serialization failures (`40001`), deadlocks (`40P01`) and output that breaks its schema are retried. Permission errors, failed kernel assertions and other SQL errors are not, because repeating them would not help. Three failures in a row open a tool's breaker for three seconds.

## State and memory

The database is the authority. The trace shows people what happened and is never read to decide what to do next.

| Table in `underpin` | What it holds |
| --- | --- |
| `runs` | Goal, status, current holder and epoch |
| `decisions` | Each agent turn and each answer from a person, so a resume does not ask again |
| `ledger` | One row per completed step, with a hash of the operation |
| `approvals` | What was approved, when it expires, and whether it was used or voided |
| `old_writes` | Writes that still use the old column |
| `archive` | Old text values, kept so the drop can be undone |

A step's ledger row is written in the same transaction as its effect. After a crash there are two cases: both are there, or neither is. The orchestrator works out its phase from decisions and ledger rows, so a new process with no memory can continue. DDL deliberately omits `if not exists`. If the ledger logic were wrong, a repeated step would fail loudly.

Each start raises the run's epoch. Every operation checks its epoch inside its transaction, so an older process that wakes up late is refused with `FENCED`.

## What happens when something fails

The first six faults can be triggered from the page. The module names show where each is handled, under `site/src/`.

| Fault | What happens | Where | How to trigger it |
| --- | --- | --- | --- |
| Database killed | Open transaction is lost, committed batches stay. The run waits for reopen, takes a new epoch and reads the ledger. | `orchestrator.js`, `db/` | Kill the database during backfill |
| Tool commits but the reply is lost | The next attempt finds the ledger row and adopts it. The trace shows `tool.adopted`. | `core/runtime.js`, `tools/registry.js` | Arm `lost_ack` on the next effect tool |
| Tool hangs, errors or returns garbage | Timeout or schema rejection, then backoff and retry. Repeated failure opens the breaker. | `core/runtime.js` | Arm `hang`, `error` or `garbage` |
| Model fails or breaks its contract | Retried, asked again with the errors, then the rules take over | `agents/agent.js` | Arm a fault on `model` |
| Migrated rows are wrong | Verification reports the ids and the operator repairs them | `tools/registry.js`, `tools/compile.js` | Corrupt rows |
| Old app still writing at the drop | The contract transaction aborts with `OLD_APP_ACTIVE`. The run waits for quiet, then uses the same approval if it has not expired and the schema and quarantine count are unchanged. Otherwise it voids it and asks again. | `tools/compile.js`, `orchestrator.js` | Leave the old app on and approve |
| Data drifts after approval | The transaction aborts with `DRIFT`. The approval is voided, rows are repaired and the person is asked again. | `tools/compile.js`, `orchestrator.js` | Corrupt rows while the approval card is open |
| Schema changes after approval | The fingerprint no longer matches, so the approval is voided and a new card is made | `orchestrator.js` | In the page's SQL console, run `alter table products add column z int` while the approval card is open, then approve the old card |
| A second process resumes the run | The older process fails its epoch check | `db/schema.js`, `tools/compile.js` | Start a second process against the same external Postgres. A PGlite data directory should only be opened by one process. |
| Killed while Postgres is starting | A kill in the instant its lock file is created leaves the file empty, and Postgres would refuse to start again. The adapter removes a lock file that stays empty. | `db/node.js` | Covered by `test/adapters.test.mjs` |
| Postgres server crashes | On an external server the adapter reopens the connection, and the run takes a new epoch and reads the ledger. | `db/postgres.js`, `orchestrator.js` | Run `test/postgres.integration.mjs` with `PG_CRASH_CMD` set |
| Lock not available | The statement gives up after two seconds and is retried | `tools/compile.js`, `core/runtime.js` | Hold a lock from another session on an external Postgres |

## Approval

The approval covers one exact action. The kernel hashes the run id, SQL, plan, schema fingerprint and quarantine count, and stores the hash when a person approves. It checks the hash again before the drop. The contract transaction then consumes the approval, so it works once. An unused approval expires after 10 minutes.

Before the card appears, the operator rehearses the migration on a copy of the table in the `underpin_rehearsal` schema. That includes the drop and its undo. It compares a digest of the old column before and after, then deletes the copy.

The hash detects changes between the card and the drop. It is not a signature and does not identify who approved. Anyone with write access to the control schema could bypass it, so a real deployment would need sign-in and separate database roles.

## Locks

These are the Postgres locks taken on `products` for each operation. Every operation sets a two-second `lock_timeout`.

| Operation | Strongest table lock | What it blocks |
| --- | --- | --- |
| `add_columns`, with the sync trigger in the same transaction | `ACCESS EXCLUSIVE` | Reads and writes, for a catalog change with no table rewrite |
| `create_parse_functions` | None on the table | Nothing on the table |
| `backfill_batch` | `ROW EXCLUSIVE` | Other writes to the rows in that batch until it commits |
| `add_pair_check` | `ACCESS EXCLUSIVE` | Reads and writes, briefly. `NOT VALID` skips the scan. |
| `validate_pair_check` | `SHARE UPDATE EXCLUSIVE` | Other schema changes. Reads and writes continue during the scan. |
| `repair_rows` | `ROW EXCLUSIVE` | Other writes to the repaired rows |
| `contract` | `ACCESS EXCLUSIVE` | Reads and writes while it verifies, archives and drops |
| `undo_contract` | `ACCESS EXCLUSIVE` | Reads and writes while it restores the old column |
| `rollback_expand` | `ACCESS EXCLUSIVE` | Reads and writes while it removes the new objects |

`lock_timeout` limits how long a statement waits for a lock. It does not limit how long the lock is then held.

## Latency

Backfill time depends mostly on row count and batch size. Smaller batches hold row locks for less time and lose less work in a crash, but commit more often. The default is 500 ids per batch.

`contract` is the slow part to watch. It checks every row and archives every old value while holding `ACCESS EXCLUSIVE`, so its duration grows with the table. We chose this because nothing can change between the last check and the drop. A large production table would need another approach, such as copying the archive beforehand and tracking changes to it.

With a live model, agent turns add network time before the first write and at verification. The backfill loop makes no model calls. In two runs on the live demo, the question about `1,250` came 47 and 52 seconds after the start. With the rules it came after 9 to 12.

Measured with `node scripts/measure.mjs 3`: three runs of 20,000 rows in batches of 500, both apps writing, the page's 120 ms pause between batches switched off, on a 4-core Xeon at 2.3 GHz, headless Chromium. The times include waiting: batches, both apps and the page's own reads share one connection.

| Measurement | Result |
| --- | --- |
| One backfill batch, median and worst | Median 253 to 265 ms, worst 524 ms |
| Contract transaction | 296 to 329 ms for the whole tool call, lock included |
| From "Restore power" to three more batches committed | 3.5 to 3.9 s |
| Longest gap between successful app requests, with a kill that left the database down for about 2 s | 2.6 to 2.8 s |

## Compared with existing tools

[pgroll](https://github.com/xataio/pgroll) and [Reshape](https://github.com/fabianlindfors/reshape) also use expand and contract on Postgres. Both use triggers to keep old and new columns in sync, and views to give each app version its own schema. They cover many kinds of migration. Underpin covers one and has no versioned views, so the new app has to know the new column names. For general schema changes, use one of those tools.

[gh-ost](https://github.com/github/gh-ost) is for MySQL. It copies a table to a shadow table, follows changes through the binary log and swaps the tables at the end. It can throttle itself under load, which Underpin does not do.

In those tools a person supplies the conversion. Underpin concentrates on the step before that: finding which formats are in the column, proposing a conversion, testing it on every row, and asking about the ones that cannot be settled from the text. It then ties the destructive step to a specific approval.

## Limits

- PGlite is a single connection, so the browser demo does not show lock contention. The simulated apps issue real writes, but they queue with the migration. We do not claim proven zero downtime.
- Against a real server, a step that waits for `ACCESS EXCLUSIVE` makes later queries queue behind it. In our Postgres 16 test, a session held the table for 3.5 s and the slowest app write took 2.0 s, which is the `lock_timeout`.
- Only one table shape and one kind of migration are supported. The run refuses to start if the old column has indexes, constraints, defaults, triggers or views, because it does not carry them over.
- While both columns exist, a new-app write that the old text cannot hold is refused with `UNSUPPORTED_PRICE`. Accepting it would lose the value later.
- The contract step holds `ACCESS EXCLUSIVE` while it re-verifies and archives. Its duration grows with table size.
- The rule-based provider is not a language model. Its results say nothing about how well a live model would plan.
- Three recorded runs with a live model are too few to give a success rate. In one of them its plans failed review four times and the rules took over planning ([live.json](results/live.json)).
- The sample data is synthetic, and we chose where its rare formats appear.
- The kill evaluation runs without app traffic, so that final tables can be compared exactly. Writes during a migration are covered by `test/review.test.mjs`, `test/traffic.test.mjs` and the Postgres integration test instead.
- Until the backfill reaches a row, null in the new columns means "not converted yet". If the new app sets both to null on such a row, that cannot be told apart from an unconverted row, and the backfill restores the old price.
- If one update sets the old column and the new columns to different prices, the old text wins without an error.
- One run per table at a time. A second run id started on the same table, in the short gap before the first has added its columns, could replace the parse functions.
- The check for old writers sees any statement that writes the old column, even with an unchanged value. It cannot see an app that only reads it.
- A value that matches a known pattern can still have the wrong meaning. A price with no currency gets the plan's default currency.
- The archive keeps old values so the drop can be undone. It uses space until someone removes it.

## Testing it

`npm test` runs the automated tests and `npm run chaos` runs repeated migrations with injected faults. The README has the commands and the latest recorded results. To check a result by hand, use the CLI `sql` command to read `products` and `underpin.ledger` yourself.
