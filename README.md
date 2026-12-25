# Underpin

Underpin is a crew of agents that changes a messy text price column into an integer amount and a currency code while the apps using the table keep reading and writing. You can kill the database, break a tool or corrupt rows in the middle of the run, and it picks up from what Postgres says was committed.

The agents decide what to do. A small deterministic kernel decides whether it may happen. Agents never write SQL; they choose from a closed set of typed operations, and the kernel compiles, checks and records each one.

- Live demo: <https://underpin.harithnabilf.workers.dev>
- Demo video: https://youtu.be/zjSULfHciLA (it shows the rule-based agents, with no language model)

## Try it

The live demo needs no account or key. To run it from source you need Node 22 or newer.

```sh
npm ci
npm start
```

Open <http://localhost:4173>. Postgres 19 runs inside the browser tab through PGlite, with its files in IndexedDB. The table holds 20,000 synthetic products with prices such as `RM 12.50`, `1.299,00`, `free` and `call us`. No account, key or database server is needed.

There are two kinds of agents. On the live demo they start on a language model, gpt-oss-120b on Cloudflare Workers AI. Untick "Use live model" to switch to rule-based agents, which have no language model behind them and answer at once. A copy you run yourself uses the rule-based agents until you set a key (see "Use a live model"). The page always shows which kind is deciding. The kernel, the database and the recovery are the same for both.

The run stops twice for a person. The first question is what an ambiguous price such as `1,250` means. The second is approval to drop the old column, which comes with the exact SQL, the lock it takes, how bare prices were read, and how many rows could not be converted, with a few examples.

## Five things to break

1. Kill the database during the backfill. The worker is terminated without a flush. When the database reopens, the run reads its ledger and carries on after the last committed batch.
2. Lose an acknowledgement. The write commits but the reply never arrives, which is the case where a plain retry would do the work twice. The runtime finds the ledger row and adopts the result.
3. Make a tool hang or return garbage. The trace shows the timeout or rejected output, the backoff, the retry, and the circuit breaker if it keeps failing.
4. Corrupt some migrated rows. This stands in for a writer that skipped the sync trigger. The full check finds them and the crew repairs them before the old column can go.
5. Leave the old app writing when the crew asks to drop the column. The kernel refuses with `OLD_APP_ACTIVE` and waits until those writes stop.

You can also reload the page partway through. The run is rebuilt from the database, not from page memory.

## Run it from the terminal

```sh
node bin/underpin.mjs run --dir .data/demo --rows 5000 --auto
node bin/underpin.mjs status --dir .data/demo
node bin/underpin.mjs sql "select * from products limit 5" --dir .data/demo
```

`--auto` answers both questions for you, so use it only for tests and demos. Without it the command asks. Stop the process with `kill -9` and run the first command again to see it resume.

`--url postgres://...` points it at a Postgres server through `pg`. It is a hackathon project and it drops a column, so use a throwaway database.

## Test it

```sh
npm test
npm run chaos
```

`npm test` runs the `*.test.mjs` files in `test/` against Postgres in PGlite. `node test/e2e.mjs` drives the page in Chromium and needs Playwright. To run the same engine against a server with several connections, a held lock and an optional crash, see the top of `test/postgres.integration.mjs`.

`npm run chaos` repeats the migration while injecting faults and killing the database, then checks the final data. It writes its output to `docs/results/`.

Last recorded runs:

| Check | Result |
| --- | --- |
| Tests | 93 of 93 |
| Chaos runs that ended with correct data, 2,000 rows each and no app traffic | 40 of 40 matched an uninterrupted run ([chaos.md](docs/results/chaos.md)) |
| Kills in those runs | 91 SIGKILLs, 27 finished steps adopted from the ledger instead of repeated |
| The same runs with the ledger lookup switched off | 23 of 40 matched. The other 17 stopped with an error |
| The three earlier attempts at this evaluation, while the engine was being fixed | 39 of 40 because a hung rehearsal waited too long ([log](docs/results/chaos-first-attempt.txt)), then 40 of 40, then 39 of 40 because a kill left Postgres's lock file empty ([report](docs/results/chaos-second-attempt.md)) |
| Full run, 20,000 rows, in the browser | 35 to 37 s over 3 runs, including one kill that left the database down for about 2 s, and a 5 s wait for the old app to go quiet. The page's usual 120 ms pause between batches was switched off (4-core Xeon at 2.3 GHz, headless Chromium, [browser.json](docs/results/browser.json)) |
| Real Postgres 16.16 server, 20,000 rows, 4 sessions writing, server crashed once mid backfill | Finished after the run resumed itself once. 19,679 app writes succeeded, 0 failed because of the migration, 16 failed while the server was down, and the slowest took 2.0 s. All 12,370 rows checked still held the last value their app was told was saved ([postgres.json](docs/results/postgres.json)) |
| Command-line runs with a live model, gpt-oss-120b on Workers AI, 20,000 rows | 3 of 3 finished with the same final table as the rule-based run. In two of them the model planned the whole change, and its plan matched the rules' plan. In the second run its plans failed review four times and the rules took over planning. The model took 49 of the 65 agent turns ([live.json](docs/results/live.json), [trace of the first run](docs/results/live-run.txt)) |

All of these except the last row used the rule-based agents.

## Use a live model

The live demo runs `worker/` on Cloudflare with a Workers AI binding, so it holds no key at all. It allows 80 model calls a day per visitor and 220 a day in total, counted in one Durable Object. The recorded runs made 11 to 22 calls each. When a limit is reached, the rules decide and the page says the live model is used up.

You can point the command line at any server that offers a model, including the live demo:

```sh
node bin/underpin.mjs run --dir .data/live --rows 20000 --auto --live https://underpin.harithnabilf.workers.dev/api/model
```

`node scripts/live-runs.mjs <the same address>` repeats the recorded comparison.

To use another provider on your own server, set one key before `npm start`. The key stays on the server and is never sent to the browser:

```sh
GROQ_API_KEY=... npm start
GEMINI_API_KEY=... npm start
MISTRAL_API_KEY=... npm start
```

These three have only been tested with stubbed replies. `MODEL` overrides the default model name, and `http://localhost:4173/api/health` reports whether a model is configured, and which one. A plain static host can serve `site/` too, but only with the rule-based agents.

If a live model times out, returns something outside its schema or is unavailable, that agent falls back to the rules and the trace says so. A live model receives column shapes and example prices from the table, which matters if you ever try it with data that is not synthetic.

## Repository map

```
site/                 the whole static site; also imported by Node
  src/agents/         agent roles, permissions and the turn loop
  src/model/          rule-based and live providers behind one interface
  src/tools/          typed tools, transforms and the operation compiler
  src/core/           schema checks, retries, breaker, faults and trace
  src/db/             PGlite in a Worker, PGlite in Node, external Postgres
  src/orchestrator.js phases, gates and resume
  src/traffic.js      the simulated old and new apps
  vendor/pglite/      Postgres compiled to WebAssembly
bin/underpin.mjs      command line
worker/               server for the live model, with its call limits
scripts/              local server, chaos run and live runs
test/                 automated tests
docs/                 architecture and results
submission/           demo video, captions, script and screenshots
```

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) covers the design, the locks each step takes, and where each failure is handled.

## Limits

It handles one table shape and one kind of migration: `products.price` from text to `price_minor` and `price_currency`. The supported currencies are MYR, USD, SGD and JPY. While both columns exist, a write to the new columns that the old text cannot hold, such as another currency or a negative amount, is refused with an error. If the old column has indexes, constraints, defaults, triggers or views attached, the run refuses to start, because it does not carry those over.

PGlite has a single connection, so the browser demo cannot show several clients waiting on each other's locks. We do not claim proven zero downtime. The final step also holds an exclusive lock while it checks and archives every row, so that pause grows with the table.

The data and the two apps writing to it are simulated. We placed the rare price formats after the first 2,000 rows, which are all the surveyor samples, so its first report is always incomplete and the reviewer has something to find. The database, transactions, triggers and constraints are real.

## Credits

Built during December 2026 by Harith Nabil, working solo with Claude Code and AI agents. Harith is a Year 1 Software Engineering undergraduate at UKM (National University of Malaysia).

Third-party work is listed in [NOTICE.md](NOTICE.md). The code is under the [MIT licence](LICENSE).
