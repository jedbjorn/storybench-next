# Library performance

The benchmark compares the 3.19.0 CLI at `c5abffbb47078b78bdf1b21f54b0803768b90a78` with a local 4.0.0 executable. It never switches the product backend. Both processes run `serve --root <temporary library> --port 0` on loopback. The legacy command is `node bin/storybench.js` from a private Git archive under `target/`. The native command defaults to `target/debug/storybench` or `storybench.exe` on Windows. The report identifies the supplied binary by SHA-256. Its target version is a label, so keep the build revision with the report.

## Reproduce from the checkout

Use Node 24.2+ with SQLite, Git with the baseline object present, tar, and the dependencies installed from the 3.19.0 lockfile in the checkout. The harness resolves these dependencies from the parent checkout. It performs no install. Run one command at a time on the same host and filesystem. Keep unrelated builds quiet for a release comparison.

```sh
node --test test/rust-index-benchmark.test.js
node scripts/benchmark-rust-library.mjs --legacy-only
node scripts/benchmark-rust-library.mjs --legacy-only --large

# Once the native build is available
node scripts/benchmark-rust-library.mjs --smoke
STORYBENCH_BIN="$PWD/target/release/storybench" node scripts/benchmark-rust-library.mjs
STORYBENCH_BIN="$PWD/target/release/storybench" node scripts/benchmark-rust-library.mjs --large
```

The benchmark test defaults to checking the archived 3.19.0 CLI and runs both CLIs when `STORYBENCH_BIN` is set. Run the original 3.19.0 library unit tests from the Git archive with `npm run test:legacy -- test/library-browse.test.js test/library-index.test.js test/library-summary.test.js`. The archived browser control, `npm run test:legacy:browser`, includes `test/library.browser.js` and `test/browse.browser.js`.

Use a release build for performance claims. For a longer paired run append `--opens 20 --samples 5` to collect 20 launches per condition and 100 observations per warm route per engine. The run alternates which engine goes first in successive trials. Each replica gets an empty home, temporary directories and a minimal child environment without inherited provider credentials. No browser, model, or live library participates. Each server exits before its replica is removed.

Paired runs also report `nativeCursor.ms` separately. After collecting the paired timings, memory and index statistics, the native harness reuses its last server and fixture. It starts with the Home state's cursor and measures `--samples` idle polls per replica, spaced 1.8 seconds apart. Every idle poll must return zero changes and the same cursor. The next Home state must have identical project revisions and update timestamps.

The harness edits and renames an asset in the last production group, refreshes state after each mutation, and requires an exact replay from each preceding cursor. Each poll that detects a mutation must return exactly two rows in either order. The production advances one revision with only `home`, `storage`, `overview`, `story`, `assets`, `options` and `history` affected. Its parent stays at revision 1 with only `picker` affected. All other revisions must remain unchanged. `unchanged`, `editPoll` and `renamePoll` summarize HTTP request times. `editDetected` and `renameDetected` include any 50 ms retry intervals. Each reports `n`, `p50` and `p95` in milliseconds. Use `--large --opens 1 --samples 35` to poll for at least a minute on the 40,200-file fixture. Cursor metrics are absent in `--legacy-only` runs and excluded from `nativeOverLegacy`.

| Fixture | Parent projects | Productions | Files per production | Shared files | All files | Notes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `--smoke` | 2 | 4 | 12 | 2 | 50 | 8 |
| Default | 16 | 32 | 140 | 16 | 4,496 | 64 |
| `--large` | 200 | 400 | 100 | 200 | 40,200 | 800 |

Each parent owns an asset, a video and a slide production. Videos alternate between consumed long releases and staged shorts. Every production includes a review draft, one open and one resolved comment, source, work and asset files. Small deterministic payloads exercise metadata, indexing and navigation. This workload excludes playback and decoding. Manifest IDs, initial dates and file contents repeat. File fingerprints are computed in place for each replica so initial reconciliation sees the real local identities.

## Read the report

- Each successful command emits one JSON object. `results.legacy` and `results.native` contain nearest-rank `ms`, server `memory` in KiB, detection `polls`, last response `bytes` by route and the last replica's SQLite `index` statistics after shutdown. Linux samples RSS and the high-water mark from `/proc` at the end of each server workload. macOS and Windows report a current resident sample only. Index counts are reported for recognized tables. `nativeOverLegacy` divides native by legacy for each server percentile. Lower is faster. `correctness.compared` is false for a standalone JS run.
- `coldOpen` spans process spawn through the first compact Home response with no workspace index. `warmOpen` repeats that measurement in a fresh process with its own existing index and no intervening edits. `renameOpen` restarts after an offline rename. Each includes the corresponding `Ready` time through the CLI URL announcement and the first `Home` GET. The OS page cache is left alone. All three are cold processes. None measures cold disk or time to browser paint.
- After one uncounted pass, each warm HTTP sample runs over a reused loopback connection through the final response byte. Parsing and assertions are outside that timer. Home uses `/api/state?project=`. Selecting `video-0000` also expands its shared parent. Polls use `/api/changes`. Project and production name filters run the pinned UI's `browse()` on groups assembled from each server's compact catalog in catalog order. These client timings exclude rendering, history, debounce and network. The server's `/api/search` searches files and actionable feedback.
- Exact checks run on the timed responses too. Each engine must return the expected IDs, counts, expansion, feedback, revisions, warnings and page bounds. The harness compares ordered project rows, change rows, name destinations and search pages against the first legacy observations. It sorts JSON object keys and normalizes new timestamps and generated rename IDs after validating links. Paths, item order, field presence, summaries, notes and targets remain significant. Machine-specific state such as free disk, connection instructions and root paths stays outside the digest.
- An external writer replaces a 4 KiB asset. Detection starts after the write, polls immediately and waits 50 ms between responses until only its production advances one revision. `editRefresh` measures the next selected-state GET. The harness also reads the actual replacement bytes, checks search and repeats those checks on warm restart. It then renames the asset live, stops the process, renames again and reopens. Each rename must remove the old search hit, invalidate the old media URL, and give the new result a working target with identical bytes. A mismatch or detection beyond 10 seconds exits nonzero with a JSON error on stderr. Timing ratios are diagnostic and never override a stale result.

## JS baseline measured 2027-01-02

Linux x64 7.3.9-2-cachyos, AMD Ryzen AI Max+ 395, Node v26.15.1, shared development host. The last full `--legacy-only` runs used three independent replicas per size with seven measured warm passes each. All checks passed. Every live edit and rename appeared on the first poll. **Values are p50 / p95 in milliseconds.** For three observations p95 is simply the maximum. The large offline restart included a 6.19 s outlier, with 3.56 s to announcement and 2.63 s for the first GET. Repeat launches before drawing conclusions about tails.

| Operation | n | Default | Large |
| --- | ---: | ---: | ---: |
| Cold open, no index | 3 | 513.111 / 905.215 | 1672.677 / 2108.726 |
| Restart, existing index | 3 | 438.959 / 782.744 | 1174.218 / 2050.677 |
| Restart, offline rename | 3 | 503.055 / 592.449 | 1159.303 / 6190.428 |
| Compact Home | 21 | 1.189 / 2.814 | 9.863 / 16.289 |
| Selected video + parent | 21 | 2.528 / 4.065 | 13.773 / 24.866 |
| Unchanged poll | 21 | 1.589 / 2.673 | 9.652 / 12.771 |
| Client project hit | 21 | 0.061 / 0.12 | 0.402 / 0.81 |
| Client project miss | 21 | 0.009 / 0.027 | 0.167 / 0.749 |
| Client production hit | 21 | 0.013 / 0.04 | 0.151 / 0.783 |
| Client production miss | 21 | 0.005 / 0.017 | 0.1 / 0.496 |
| Unique file hit, uppercase | 21 | 1.436 / 2.964 | 7.619 / 13.436 |
| File miss | 21 | 1.176 / 2.27 | 8.146 / 13.248 |
| Open feedback hit | 21 | 1.233 / 2.408 | 7.74 / 12.226 |
| Resolved feedback miss | 21 | 1.093 / 1.864 | 8.68 / 12.584 |
| Broad file hit, `Scene-` | 21 | 6.694 / 10.111 | 64.706 / 85.082 |
| Two-character substring, `rb` | 21 | 2.366 / 3.667 | 13.456 / 20.979 |
| Productions, published or consumed | 21 | 1.798 / 3.687 | 10.026 / 14.014 |
| Consumed videos | 21 | 1.452 / 2.722 | 9.162 / 13.094 |
| Published shorts | 21 | 1.306 / 2.438 | 9.94 / 14.022 |
| Decks in review | 21 | 1.462 / 3.265 | 9.74 / 14.009 |
| Published decks, miss | 21 | 1.168 / 1.992 | 8.678 / 12.851 |
| Edit to detection | 3 | 19.3 / 29.218 | 24.727 / 31.481 |
| Post-edit selected refresh | 3 | 5.175 / 5.81 | 16.927 / 18.068 |
| Live rename to detection | 3 | 21.611 / 168.998 | 23.472 / 194.76 |
| Live renamed file search | 3 | 3.339 / 10.562 | 6.775 / 29.973 |
| Offline renamed file search | 3 | 2.504 / 2.84 | 8.254 / 14.94 |

| Resource | Default | Large |
| --- | ---: | ---: |
| Cold workload peak RSS, p50 / p95 KiB | 136,240 / 136,860 | 224,120 / 224,328 |
| Warm restart workload RSS, p50 / p95 KiB | 136,604 / 136,704 | 216,468 / 217,148 |
| Home / selected response bytes | 42,546 / 69,285 | 501,562 / 520,913 |
| SQLite bytes | 2,306,048 | 18,198,528 |
| Manifest / file / FTS rows | 48 / 4,496 / 4,496 | 600 / 40,200 / 40,200 |

The broad query counted 38,800 hits on the large fixture while returning 30 items. It took about 8.5 times the median of a single file hit. A previous run on this shared host measured 53.543 ms for the same broad query and 7.044 ms for a single hit. Use same-run paired ratios for comparisons. No Rust performance measurement is included here.

## Proposed release targets and follow-up tests

These are engineering goals for a paired release run on this host. They have no effect on application behavior or releases.

| Area | Target | What to investigate |
| --- | --- | --- |
| Freshness and navigation | Zero mismatches, unchanged unrelated revisions, first-poll detection where possible and p95 under 250 ms | Watcher latency, in-place writes without directory changes, stale negative results and ID invalidation |
| Search at 40,200 files | p95 under 10 ms for unique hits, misses and combined filters, 50 ms for broad matches | Profile exact counting separately from fetching the ordered page. Preserve filtering before the 30-item cap and substring semantics for short terms. |
| Catalog and polling at 40,200 files | p95 under 10 ms for changes, 15 ms for Home and 20 ms for selected state | Separate manifest checks, summary decoding, selected-parent expansion and serialization. Check for full file walks on unchanged polls. |
| Launch and memory | Large cold and warm p50 at most 75% of paired JS, peak RSS no higher than paired JS | Compare announcement time and first GET separately. Verify index reuse with unchanged manifests and a single offline edit. |

Extend `test/library-index.test.js` scenarios to both CLIs for same-length overwrites with restored mtime, atomic replacement, concurrent independent writers, and stale or missing SQLite rows. Exercise missing manifests and a blocked cache with navigation from file and feedback results. Include a release sidecar and a deck entry point to verify that result IDs can differ from navigation targets. For a sustained run, vary the edited project's position and poll cadence across a full watcher verification cycle. Keep the existing browser tests for back navigation, selected project and filter restoration.
