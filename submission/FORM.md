# Devpost form: Zyrelyx Global AI Hackathon

Paste each block into the matching field. Items in `<angle brackets>` are links the laptop session fills in.

## Project name

Underpin

## Elevator pitch (tagline, up to 200 characters)

Agents that change a column on a live Postgres table, and survive being killed halfway. Pull the plug mid-run, reload the tab, and watch the crew pick up from the database's own ledger.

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

Everything runs against real Postgres 19, compiled to WebAssembly, inside your browser tab. There is no simulated database.

### Try to break it

The page has a row of controls for this. Pull the plug and the database process is terminated in the middle of whatever it was doing. Lose an acknowledgement and a write commits while its reply is thrown away. Hang a tool, return garbage, corrupt seven rows, or knock out the model. You can also reload the tab, or open the SQL console and change the data by hand.

### How it is built

The rule behind the design is that the model decides what and the kernel decides whether. Agents choose from typed tools, each with an input schema, an output schema and a timeout, and each role has a fixed list of tools it may call. Only the operator can change data, and the operator is ordinary code.

Each change commits in the same transaction as its row in a ledger table. After a crash, both are there or neither is, so a new process with no memory reads the ledger and continues. Before any retry, the tool looks in the ledger first. If the lost reply was for work that landed, it adopts that work and moves on.

Around that sit retries with backoff, a circuit breaker, a fallback for the profiling tool, a fencing number so an old process cannot carry on, and a final check of every row under the table lock before the drop.

There is one model interface with two providers. The default is a set of rules with no language model, and the page labels it that way. The second calls a live model through one server file that holds the key.

### What we measured

{{RESULTS}}

### What was hard

The awkward case is a write that lands while its reply gets lost. Retrying is wrong, and assuming success is wrong too. The ledger settles it.

The sync trigger was the other one. It keeps old and new columns equal for both apps, so the backfill's own updates would have set it off and rewritten the original text. The backfill now switches it off for its own transaction only.

### Limits

It handles one kind of migration on one table shape. The browser database has a single connection, so it cannot show lock contention, and we do not claim proven zero downtime. The final drop holds an exclusive lock while it checks and archives every row, so it takes longer on bigger tables. The sample data and the two apps are synthetic. The rule-based agents are not a language model.

### What is next

More column types, archiving in batches before the final lock, and separate database roles for the approver and the operator.

## Built with (tags)

postgresql, pglite, webassembly, javascript, node.js, web-workers, indexeddb, cloudflare-workers, playwright, claude-code

## Try it out links

- Live demo: `<live URL>`
- Source code: `<public repo URL>`

## Video

`<YouTube URL>` (file: `submission/video.mp4`, captions: `submission/captions.srt`)

## Images

Thumbnail `submission/thumb.png` (3:2), then `submission/screenshot-1.png`, `screenshot-2.png`, `screenshot-3.png`.

## Third-party libraries, APIs, models and AI use

Libraries and assets in the product: PGlite 0.6.4 (Apache-2.0), which contains PostgreSQL 19; the Archivo and Martian Mono typefaces (SIL OFL 1.1). Optional, for running against an external database: node-postgres `pg` (MIT). Optional live model, off unless a key is set: Groq, Google Gemini, Mistral or Cloudflare Workers AI. Recording and tests: Playwright, FFmpeg. Narration is synthetic, made with Kokoro-82M (Apache-2.0) through kokoro-onnx (MIT). Sample data is generated by the project.

Built in December 2026 with Claude Code and AI agents, which wrote code, tests, copy and the video under Harith's direction.

## Team

Harith Nabil, solo. Year 1 Software Engineering undergraduate at UKM (National University of Malaysia).

## Testing instructions, if the form asks

Open the live demo and wait for "ready" (the first visit downloads about 17 MB). Press Run. While the backfill is moving, press "Pull the plug", reload the tab, and press Resume. No account or key is needed. From source: `npm install`, `npm start`, open http://localhost:4173. Tests: `npm test`. Kill evaluation: `npm run chaos`.
