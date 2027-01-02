# Editing and worker efficiency

The goal is to spend model time on editing decisions, with local tools doing the measurements, assembly and bookkeeping. The sidebar exposes [token counts and a production report](usage.md). The [editing guide](video-editing.md) and [renderer guide](video-render.md) describe the two editing workflows.

## Historical editing trial

On December 14–15, 2026, we ran Claude Code 2.1.346 with Opus 5.5 at medium effort against the original checkout at `903b6b4` and the development tools. Each trial started a new session and disposable production. The editor could use Storybench or a shell confined to the synthetic production. The task, source files, model and limits were held fixed. The development build also provided its short in-app editing guidance in the final group. The trials used a CLI harness, without the full desktop conversation or a production plugin checkout.

The source is 90 seconds of test video with a word-timed transcript and distinct calibration tones for 18 takes. The editor must revise an earlier eight-part cut into a 19–21 second draft. The clean correction is out of sequence. A private aside, bad take, uncorrected number, overclaim and unnecessary ending all need to stay out.

| Three runs per group | CLI turns | Uncached input incl. writes | Cache reads | Output | CLI list estimate | Quality passes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Original | 31 | 48,643 | 398,771 | 10,467 | $0.6780 | 3/3 |
| New tools without sidebar guidance | 38 | 54,130 | 571,673 | 8,918 | $0.7255 | 3/3 |
| New tools with sidebar guidance | 23 | 39,059 | 323,906 | 5,667 | $0.4904 | 3/3 |

All three unguided attempts chose separate timeline, analysis and render calls. All three guided attempts chose `video_rough_cut`. The latter used 19.7% less uncached input, 18.8% fewer cache reads and 45.9% less output than the original. The CLI's aggregate list-price estimate fell 27.7%. A separate pre-integration pilot also passed, with 11 turns and a $0.2663 estimate. Pilot and intermediate results are excluded from the final comparison.

The [per-run counters and tool sequences](efficiency-trials.csv) show considerable variation. The most expensive guided run exceeded two of the original runs. All guided runs still used the shell and none invoked `video_transcript`, so the trials give no direct evidence of savings from transcript lookup. The CSV separates direct input and cache writes. Add these columns for the uncached input figures above.

The scorer decoded each export, identified the five tones and their lengths, checked gaps, dimensions, frame rate and stream durations. Additional checks on all ten exports confirmed that one picture per take matched its source, the MP4 was registered, and the original source files and previous plan matched a clean fixture. Every export ran 20 seconds. Final tests also cover stereo channels with opposite phase. Later implementation changes to stereo metering and plugin instructions were covered by local tests.

This small repeated task measures mechanical fidelity and a constrained editorial decision. It cannot establish creative quality, intelligibility, pacing across a long narration, redaction quality, or savings for a different model. Cache state varied between sessions. The list estimates come from the CLI, and do not establish the amount charged or a subscription quota change.

## Historical worker trial

A separate test used a real Opus lead, a local simulated worker, and the checkout's sidebar routing instructions. Success required exactly one worker and the correct unique receipt and check count. Each duration had one run per version. The worker did no paid inference.

| Delay and checkout | Status polls | CLI turns | Uncached input incl. writes | Cache reads | Output | CLI list estimate |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 65 s original | 3 | 7 | 13,390 | 69,322 | 1,470 | $0.1503 |
| 65 s development | 0 | 7 | 18,565 | 104,881 | 1,400 | $0.1974 |
| 150 s original | 9 | 13 | 6,915 | 161,913 | 2,310 | $0.1338 |
| 150 s development | 0 | 4 | 17,705 | 51,664 | 638 | $0.1647 |

Both development runs called `wait_for_workers` once and continued in the same session. All receipts matched. The longer wait used 59% fewer total tokens, but the development lead wrote more fresh context and the list estimate rose in both pairs. This is a reason to measure cost and cache hits separately. Changing the tool definitions, warming the prompt cache and restarting the lead can all affect this comparison. For brief checks, collect an already completed job or do other independent work first. For longer jobs the lead can stay idle without further model requests until the worker finishes.

## Changes after the metered trials

The worker comparison prompted a change to collect reports inside the original tool call for up to 40 seconds on Claude and 210 seconds on Codex and OpenCode. Longer jobs still use the continuation above. A local protocol test with installed Codex and Claude clients confirmed that the lead collected the receipt with three model requests including the initial delegation. This used simulated model responses. Cost savings from this adjustment are unmeasured.

The final editing tools also preserve interleaved picture inserts, accept finished PNGs and retain narration under replacement artwork. Local tests check an 83-segment mixed plan and the decoded sound and picture of a shorter export. These additions change the tool descriptions slightly. The measured trials used the earlier schemas.

## Run the native checks

From a checkout with the npm dependencies installed, build the native binary. Set `STORYBENCH_BIN` to use a specific compiled executable. Use Node 24 or later. The editing check requires FFmpeg and ffprobe with H.264 and AAC. The worker check uses the Linux synthetic-client fixtures.

```sh
cargo build --offline --locked --bin storybench
node scripts/benchmark-edit.js --offline
node scripts/benchmark-workers.js --offline
node scripts/benchmark-library.js --smoke
```

The edit check sends five fixed ranges through native stdio MCP. It decodes the draft and checks the picture, tones, timing, registration and preservation of the inputs. The worker check runs the native provider protocol fixture and verifies that the lead receives the worker's receipt. Both use disposable libraries, identify the executable by path and SHA-256, and clean up after the run. The [paired library benchmark](library-performance.md) compares native HTTP with the pinned JavaScript control and fails if an edit or rename leaves stale results. Use `benchmark-library.js` for the standard paired run, or pass `productions filesPerProduction samples` to use the original single-production workload shape against native HTTP. `--legacy [counts]` runs the original JavaScript library benchmark.

`--fixture` creates a synthetic production using the native server and retains the directory for manual inspection. `--score` grades a local export, with an optional clean copy to check whether the inputs were preserved.

```sh
node scripts/benchmark-edit.js --fixture
node scripts/benchmark-edit.js --score "/path/to/Berry test" "/path/to/clean/Berry test"
```

## Repeat metered trials

Use Linux, FFmpeg, ffprobe and Bubblewrap with user namespaces enabled for the editing trials. `--live .` uses native stdio MCP and the editing prompt pinned by this harness. Supply an older checkout with its dependencies installed for the historical comparison, or use `--legacy --live` to run the pinned 3.19.0 editing harness and backend. Use a signed-in Claude CLI for these metered runs.

```sh
node scripts/benchmark-edit.js --live .
node scripts/benchmark-edit.js --live /path/to/baseline
node scripts/benchmark-edit.js --legacy --live
```

The metered worker, direction and iteration commands run the callback-based experiments from the frozen 3.19.0 source at `c5abffbb47078b78bdf1b21f54b0803768b90a78`. These require Git, `tar`, the pinned commit and the checkout dependencies. Their timings and usage are historical JavaScript control results. Pass `.` to the waiting harness to select the frozen server. It pins Opus at medium effort through Main chat and Output QA in a temporary Balanced preset. An explicit historical checkout must support the app-wide Main chat role. For `903b6b4`, use the waiting harness from a separate `v2.4.1` checkout that uses the older chat API.

```sh
node /path/to/storybench-v2.4.1/scripts/benchmark-workers.js --live /path/to/baseline 150
node scripts/benchmark-workers.js --live . 150
node scripts/benchmark-direction.js --live sonnet
node scripts/benchmark-iteration.js --live --arcs
```

Each edit run requests at most 16 turns and a $2 CLI budget. Each waiting run permits at most two lead invocations with 14 turns and a $1 CLI budget apiece. The waiting script also accepts 65 seconds. The CLI can account for a call after it has already run. The metered scripts retain a local `report.json` in the trial directory printed by the harness. Keep these private because they contain model responses. For a resumed Claude session sum each invocation's `usage` once and read the last cumulative `modelUsage` for the list estimate.

For a real production comparison, use a copy of the same starting revision and the same model, effort, privacy rules, brief and source media. Compare the downloaded counts with coverage visible. Review both cuts without version labels, especially the corrected facts, first and last words at joins, captions, masking, transitions, visual interest and ending. A missed correction or exposed private material should block acceptance. If a sequence needs more editorial work, revise those segment IDs and rerender before judging the overall tradeoff.
