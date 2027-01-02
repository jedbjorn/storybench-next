# Revision reuse benchmark

The local benchmark measures how many encoded segments Storybench can carry from one video draft into the next. It also checks whether cached source audio analysis gives the same findings as a fresh decode. The generated inputs reproduce the shape of a production edit without using its footage or transcript.

Run it from a checkout with the npm dependencies installed, Node 24 or later, FFmpeg and ffprobe. The renderer needs FFmpeg’s seekable `fd` protocol, libx264, AAC and the aspect-preserving scale filter. Set `STORYBENCH_BIN` to use a specific compiled executable.

```sh
cargo build --offline --locked --bin storybench
node scripts/benchmark-revisions.js
```

The script creates disposable productions over native HTTP, then edits, validates and renders through native stdio MCP. The JSON report records the native executable path and SHA-256. Add `--keep` to retain the source, drafts and review images in the printed trial directory. The default run removes its generated files on exit.

`node scripts/benchmark-revisions.js --legacy` runs the original JavaScript benchmark from Git commit `c5abffbb47078b78bdf1b21f54b0803768b90a78`. It requires Git and `tar` and accepts `--keep` as before.

## What it measures

- The starting revision has 44 source ranges and 39 interleaved silent cards. The next revision has 46 source ranges, removes the cards and changes every visual note. Exactly 40 ranges and 85 of the target’s 92 source boundaries match the starting revision. Visual notes describe intent. Changes to framing and artwork are applied through explicit render layouts.
- One cut in the second revision deliberately ends inside a timed calibration word. The correction snaps the validator’s nearby quiet point to a video frame and checks that the issue clears. The final visual redesign crops every range on the corrected timeline and uses the same soundtrack.
- Each target gets two renders. The incremental render uses the previous draft’s settings and the project’s existing cache. The fresh render uses a separate production with copies of the source and transcript and the same target settings. Native timings include the MCP call, assembly, verification and extraction of four review images.
- Both outputs are fully decoded. The script compares frame hashes, decoded stereo samples and review PNGs. It also checks the duration, order and frequency of the generated tones against the planned source selections. A tone represents an audible event in the fixture, and its transcript word tests the boundary validator.

The overlap counts describe the plan. Render reuse also depends on the source, the exact range, the rounded frame count, the audio and the composition. The audio cache reuses the measured source signal and recomputes findings for the current cuts. It can still help when a change to the picture requires every segment to be encoded again.

## Historical JavaScript results

One run on December 15, 2026 used Linux, Node 26.15.0 and FFmpeg 9.1. The source was 55.2 seconds. The canvas was 192 × 108 at 25 fps to keep the run practical while exercising all 83 segments in the starting draft. That draft encoded all 83 in 9.794 seconds.

| Target                         | Segments encoded / reused, incremental | Segments encoded / reused, fresh | Incremental render | Fresh render |
| ------------------------------ | -------------------------------------: | -------------------------------: | -----------------: | -----------: |
| Revision with 46 source ranges |                                 6 / 40 |                           46 / 0 |            1.465 s |      6.647 s |
| One frame-aligned correction   |                                 1 / 45 |                           46 / 0 |            1.232 s |      6.912 s |
| Crop every segment             |                                 46 / 0 |                           46 / 0 |            7.011 s |      7.098 s |

The incremental and fresh outputs matched at every decoded frame, in their decoded stereo audio, and across all four review images per pair. All 46 tones appeared in order. Audible boundaries matched the fixture at the 5 ms measurement resolution, and the largest measured tone-frequency error was 4.17 Hz. The redesign changed all 833 frames and preserved the corrected soundtrack exactly.

Source audio analysis was reused for all three incremental checks. Validation took 2 ms or less with reuse and 194, 113 and 256 ms on the fresh projects, with identical findings in each pair. The validator flagged the cut at 6.68 s and suggested 6.74 s. Moving the cut to the 6.76 s frame cleared the issue. A half-frame change can also affect downstream rounding and reduce render reuse.

A second run after the mono audio fix confirmed the same reuse and decoded matches. The revision took 1.532 s versus 6.517 s fresh. The correction took 0.965 s versus 6.649 s, and the full crop took 6.870 s versus 6.963 s.

Each comparison uses paired timings from a single run. Frame size, media, storage and encoder settings affect wall time. The fixture checks mechanical fidelity. Editorial quality and natural speech need review on actual footage.

## Compare two existing plan files

To count possible timing overlap without decoding media, pass two explicit local plan paths. Each file should contain the edit-plan JSON array, with `src` ranges for source cuts or `duration` for inserts.

```sh
node scripts/benchmark-revisions.js --plans "/path/to/prior.json" "/path/to/target.json"
```

This mode reads the two plans and reports source and insert counts, exact range matches and matching boundary occurrences. Each occurrence matches at most once. The result gives no measurement of cache hits, encode time or output quality.
