# Status: Underpin, for the Zyrelyx Global AI Hackathon

Branch `claude/affectionate-franklin-00y49q`, folder `zyrelyx/`. Deadline: before 31 December 2026.

## What works, and how it was tested

| What | How it was tested | Result |
| --- | --- | --- |
| Engine, tools, agents, adapters, server file | `npm test` (Postgres in PGlite, provider replies stubbed) | 85 of 85 |
| Recovery from kills and faults | `npm run chaos`, 40 seeds, 91 SIGKILLs landed | 40 of 40 matched an uninterrupted run. With the ledger lookup off, 23 of 40. Raw output in `docs/results/chaos.md` |
| Same evaluation, three earlier attempts | While the engine was being fixed | 39, 40 and 39 of 40. Records of the two failures in `docs/results/chaos-first-attempt.txt` and `chaos-second-attempt.md` |
| Postgres 16.16 server, 4 writers, a held lock, one server crash | `test/postgres.integration.mjs`, run by hand | Finished, no app write failed because of the migration. `docs/results/postgres.json` |
| The page in Chromium: run, plug, reload, resume, corrupt, refuse, approve, undo | `node test/e2e.mjs` | Passed |
| Browser timings | `node scripts/measure.mjs 3` | `docs/results/browser.json` |
| Review | Seven reviewer agents that did not build it, in two rounds | 39 findings, some reported twice, and a third check of the last two engine fixes. All were addressed in code or in the text. Most engine fixes have a regression test in `test/review.test.mjs` |
| Live model path | `test/live-path.test.mjs`, with only the provider's HTTP reply stubbed | Passed. This checks the wiring, not a model's judgement |

## Not tested

- No live model has been called. This session had no key, so `worker/index.js` was only tested against stubbed provider replies. The default model names in it were written from memory and may need `MODEL` set.
- No deploy has been made to Cloudflare or GitHub Pages. `wrangler deploy --dry-run` bundled the Worker without errors, and `wrangler dev` served the page, the wasm file and `/api/health` locally.
- Only Chromium was used. Safari and Firefox have not been tried.

## Steps left for the laptop session, in order

### 1. Get the folder

Take `zyrelyx/` from the branch without merging. The branch replaces the root `.gitignore` that protects the laptop copy.

```bash
git fetch origin claude/affectionate-franklin-00y49q
```

```bash
git worktree add ../zyrelyx-branch origin/claude/affectionate-franklin-00y49q
```

```bash
cd ../zyrelyx-branch/zyrelyx && npm install && npm test
```

### 2. Run it locally

```bash
npm start
```

Open http://localhost:4173, press "Run the crew", choose "Read as thousands" when it asks about `1,250`, and try "Pull the plug" while the grid fills. At the end, switch "Old app" off before "Approve drop".

### 3. Run it with a live model

Use one free-tier key. The server reads `GROQ_API_KEY`, `GEMINI_API_KEY` or `MISTRAL_API_KEY`, and `MODEL` overrides the default model name.

```bash
GROQ_API_KEY=... npm start
```

Check that it is picked up. `live` should be `true`:

```bash
curl -s http://localhost:4173/api/health
```

In the page, check that "Use live model" is ticked (it is by default when a key is set) and press "Run the crew", or "Start over" first if an old run is there. For a saved trace from the terminal, with the server still running:

```bash
node bin/underpin.mjs run --dir .data/live --rows 20000 --auto --live http://localhost:4173/api/model | tee docs/results/live-run.txt
```

If the model breaks its contract, the trace shows `model.fallback` and the rules take that turn. Count those and report them. Then fill in the "Runs with a live model" row in `README.md`, replace the sentence "I have not run the live model yet, so every result below comes from the rules" in `submission/FORM.md`, and fill in this block:

- Provider and model: `[LIVE RESULT: fill in]`
- Runs finished: `[LIVE RESULT: fill in, for example 3 of 3]`
- Turns handed to the rules: `[LIVE RESULT: fill in]`
- Did its plan match the rule-based plan: `[LIVE RESULT: fill in]`

If no live run is done, leave the README row and the form text as they are. Both say so.

### 4. Make the public repository

Copy the contents of `zyrelyx/` to the root of a new public repository, for example `underpin`, and push. `.github/workflows/test.yml` runs the tests and `.github/workflows/pages.yml` publishes `site/` to GitHub Pages. In the repository settings, set Pages to "GitHub Actions".

Then put the repository URL in the page's "Source" link: search for `data-todo` in `site/index.html`.

### 5. Deploy

GitHub Pages is enough for the demo, and it runs the rule-based agents. For the live model as well, use Cloudflare. Its assets limit is 25 MB per file, and the largest file here is about 9.5 MB.

```bash
cd worker && npx wrangler deploy
```

```bash
npx wrangler secret put GROQ_API_KEY
```

A public endpoint with a key can be used by anyone. The rate limit is counted per Worker instance only, so use a free-tier key with no billing attached. Open the deployed page in a private window and do one full run, including the plug and a reload.

### 6. Video

Upload `submission/video.mp4` to YouTube with `submission/captions.srt` as the caption file. The description should say that the narration is synthetic and that the recording shows the rule-based agents.

### 7. Submit on Devpost

Paste from `submission/FORM.md`, replace the links in `<angle brackets>`, upload `submission/thumb.png` and the three screenshots, and submit.
