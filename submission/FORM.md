# Devpost form: Zyrelyx Global AI Hackathon

Paste each block into the matching field. Only the YouTube link is still open.

## Project name

Underpin

## Elevator pitch (tagline, up to 200 characters)

Agents that change a column on a live Postgres table. Kill the database partway through, reload the tab, and they carry on from the last committed batch.

## About the project (Markdown)

### The problem

Small teams without a database administrator still have to change columns on tables that customers are using. The script passes on ten clean rows. Then it meets `RM 12.50`, `12,50`, `free` and `call us`, stops halfway, and nobody is sure which rows moved or whether it is safe to run it again.

### What it does

Underpin is a crew of agents that turns a messy text `price` column into `price_minor` and `price_currency` while two apps keep writing to the table.

- The surveyor samples the column and reports which price formats it holds.
- The planner picks conversions from a closed list. It never writes SQL.
- The reviewer runs the plan over every row without writing, finds the formats the sample missed, and sends the plan back.
- A person decides what the data cannot: read `1,250` as one thousand two hundred and fifty, or leave those rows out.
- The operator rehearses everything on a copy, including the undo, then changes the real table in batches.
- The verifier compares every row with its original text and has bad rows repaired.
- Dropping the old column needs a person's approval, tied to a hash of the exact SQL, plan and schema.

Everything runs on Postgres 19, compiled to WebAssembly, inside your browser tab.

### Try to break it

The page has a row of controls for this. Pull the plug and the database process is terminated in the middle of whatever it was doing. Lose an acknowledgement and a write commits while its reply is thrown away. You can also hang a tool, make one return garbage, corrupt seven rows, or knock out the model. Reload the tab whenever you like, or open the SQL console and change the data by hand.

### How it is built

The agents choose how to read the data. Ordinary code, which I call the kernel, checks each choice and is the only part that writes. Agents choose from typed tools, each with an input schema, an output schema and a timeout, and each role has a fixed list of tools it may call. The operator is the one role that can change data, and no model plays it.

Each change commits in the same transaction as its row in a ledger table. After a crash, both are there or neither is, so a new process with no memory reads the ledger and continues. Before any retry, the tool looks in the ledger first. If the lost reply was for work that landed, it adopts that work and moves on.

A failed call is retried with a growing delay. After three failures in a row the tool is paused for three seconds, and the profiling tool has a simpler substitute. Each restart takes a new number, and a process holding an older number cannot write. Before the drop, every row is checked again under the table lock.

Two kinds of agents sit behind one interface. On the live demo they start on a language model, gpt-oss-120b on Cloudflare Workers AI. A checkbox switches to agents that follow written rules, with no language model. The page always shows which kind is deciding. If the model fails, breaks its contract or runs out of its daily calls, the rules take over and the trace says so. The demo video shows the rule-based agents.

### Measured results

With the live model, I recorded three full runs on 20,000 rows. All three finished with the same plan and the same final table as the rule-based run. The model took 49 of the 65 agent turns. The other 16 were all in the second run, where the model's plans failed review four times and the rules took over planning. Three runs are too few to give a success rate.

Every other result below comes from the rule-based agents.

I ran the migration 40 times on 2,000 rows from fixed seeds, with random tool and model faults, killing the process with SIGKILL at random moments. 91 kills landed. All 40 runs ended with the same table, ledger steps and archive as an uninterrupted run. In 27 cases a step had already committed, and the retry adopted it from the ledger.

With the ledger lookup switched off, the same seeds gave 23 of 40. The other 17 stopped with a duplicate key error, because they repeated a finished step and the ledger refused the second entry.

I ran this evaluation four times while fixing the engine, and these are the figures from the last. The earlier three passed 39, 40 and 39 of 40, and both failures were real bugs. In the first, a hung rehearsal waited out a 60-second limit twice, so time limits now depend on the size of the table. In the other, the kill hit the instant in which Postgres creates its lock file. The file stayed empty and Postgres refused to open the database again, although the data was intact. The engine now clears that leftover. The records of both are in the repository.

I also ran the engine against a Postgres 16 server, with 20,000 rows, four sessions writing and a fifth holding a lock, and crashed the server in the middle of the backfill. In the recorded run, the engine reopened the connection and finished. 19,679 app writes succeeded, 16 failed while the server was down, and none failed because of the migration. All 12,370 rows checked still held the last value their app was told was saved. The slowest write waited 2.0 seconds behind a schema change that was itself waiting for the lock.

The scripts, `scripts/chaos.mjs` and `test/postgres.integration.mjs`, are in the repository, and their raw output is in `docs/results/`.

### What was hard

The hardest case was a write that commits but whose reply is lost. A plain retry would do the work twice, so the tool looks for the ledger row before each attempt.

The sync trigger also caused trouble. It copies changes between the old and new columns, so the backfill's own updates would have rewritten the original text. The backfill now switches it off inside its own transaction.

Review agents that had not built the code found several real bugs. In one, a kill at the wrong moment let an old approval cover a later request to drop the column. The engine tests now include that case and most of the others.

The first runs with real models also failed in ways the stubbed tests had not. Some models wrote the tool's name where the action belongs, and gpt-oss sent its result without the turn around it. The server now sends the contract as a JSON Schema, and both cases are in the tests.

One bug got past the reviews and the kill evaluation, which runs without app traffic. In a draft of the demo video, one row turned red before anything had been corrupted. The new columns appeared a moment before the trigger that keeps them in step, so a write from the new app in that gap was overwritten by the backfill. The columns and the trigger now arrive in one transaction, and a test writes at exactly that moment.

### Limits

It handles one kind of migration on one table shape. The browser database has a single connection, so it cannot show lock contention, and I have not proven zero downtime. The final drop holds an exclusive lock while it checks and archives every row, so it takes longer on bigger tables. The sample data and the two apps are synthetic. The live demo has a daily limit on model calls, and past it the rule-based agents decide. Those are not a language model, and their results say nothing about how well a live model would plan.

### What is next

More column types, archiving in batches before the final lock, and separate database roles for the approver and the operator.

## Built with (tags)

postgresql, pglite, webassembly, javascript, node.js, web-workers, indexeddb, cloudflare-workers, workers-ai, durable-objects, gpt-oss, playwright, claude-code

## Try it out links

- Live demo: https://underpin.harithnabilf.workers.dev
- Source code: https://github.com/harithnabilf/underpin

## Video

`<YouTube URL>` (file: `submission/video.mp4`, captions: `submission/captions.srt`)

## Images

Thumbnail `submission/thumb.png` (3:2), then `submission/screenshot-1.png`, `screenshot-2.png`, `screenshot-3.png`.

## Third-party libraries, APIs, models and AI use

Libraries and assets in the product: PGlite 0.6.4 (Apache-2.0), which contains PostgreSQL 19; the Archivo and Martian Mono typefaces (SIL OFL 1.1). Optional, for running against an external database: node-postgres `pg` (MIT). The live demo runs on Cloudflare Workers, with a Durable Object counting model calls, and its live model is gpt-oss-120b (OpenAI's open-weight model, Apache-2.0) on Cloudflare Workers AI. The code can also use Groq, Google Gemini or Mistral with a key. Those three were only tested with stubbed replies. Recording and measuring: Playwright with Chromium, and FFmpeg. The narration is synthetic, made with Kokoro-82M (Apache-2.0) through kokoro-onnx, which uses ONNX Runtime, phonemizer, eSpeak NG and soundfile. Sample data is generated by the project.

Built in December 2026 with Claude Code and AI agents (Anthropic's Claude models), which wrote the code, tests, copy and video to Harith's brief.

## Team

Harith Nabil, solo. Year 1 Software Engineering undergraduate at UKM (National University of Malaysia).

## Testing instructions, if the form asks

Open the live demo and wait for "Ready" (the first visit downloads about 10 MB). Press "Run the crew". With the live model, planning takes about a minute. Untick "Use live model" first for the rule-based agents, which plan in about ten seconds. If the header says "Live model used up for today", the demo has reached its daily limit and the rules decide. When it asks about `1,250`, choose "Read as thousands". While the grid is filling, press "Pull the plug", reload the tab and press "Resume". At the last step, switch "Old app" off and press "Approve drop". You can then press "Undo the drop". No account or key is needed. From source: `npm install`, `npm start`, open http://localhost:4173. Tests: `npm test`. Kill evaluation: `npm run chaos`.
