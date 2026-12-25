# Video script

The narration, captions and page actions live in one file: `scripts/video/scenes.json`. `scripts/video/record.mjs` drives the real site in Chromium and records it, so nothing in the picture is mocked. Waits are not cut or sped up. The recording opens the site with `?delay=200`, which spaces the backfill batches further apart than the default 120 ms so a viewer can follow them.

| Scene | What happens on screen | What it shows |
|---|---|---|
| problem | Row field visible, nothing pressed | A change to a live table can stop halfway |
| run | Press run | Surveyor, planner, reviewer; the first plan is rejected after a dry run on every row |
| ask | Answer the 1,250 question | The crew asks instead of guessing |
| backfill | Rehearsal, then batches | Undo is rehearsed on a copy first |
| plug | Pull the plug | The database worker is terminated in the middle of the run |
| resume | Reload the tab, press resume | Saved state outlives the page; the ledger decides what is left |
| ack | Lose an acknowledgement | The retry finds the ledger entry and adopts it |
| corrupt | Corrupt rows, approve anyway | The drop refuses, the rows are repaired, approval is asked again |
| gate | Approve with the old app on, then switch it off | The drop waits until the old app is quiet |
| undo | Press undo | The old column is rebuilt from the archive and the new pair |
| close | Final state | Rule-based agents in this recording, evaluation figures from `docs/results/chaos.json`, synthetic voice |

## Rebuild

```
bash scripts/video/build.sh        # narration, recording, mux
bash scripts/video/build.sh mux    # captions and encode only
node scripts/video/shots.mjs       # thumbnail and screenshots
```

Needs ffmpeg (libx264, libass), Playwright with Chromium, and Kokoro. `TTS_DIR` must hold `venv/` with `kokoro-onnx` and `soundfile`, plus `kokoro-v1.0.onnx` and `voices-v1.0.bin`. `VIDEO_TMP` sets the working folder.

## Disclosure

The voice is synthetic: Kokoro 82M (Apache 2.0), voice `af_heart`, run locally. The two apps writing to the table are simulated, their writes are real. The rows are synthetic. The agents in the recording are rule-based and use no language model.
