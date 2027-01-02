# Storybench desktop parity

The Linux harness compares the Rust desktop CLI with the archived JavaScript
application at `c5abffbb47078b78bdf1b21f54b0803768b90a78`. The control runs the
original CLI, server, test inputs, plugins, examples and UI from that commit.
The native runs use the current web resources and real Rust processes.

## Run locally

### Current application checks

Run these commands from the repository root.

```sh
npm ci --ignore-scripts
npm test
```

`npm test` and `npm run check` run the current Rust workspace tests, build the
debug CLI and run launch and feedback wire-format regressions. On Linux they
also exercise managed OpenCode keys against a loopback provider fixture. Cargo
defaults to offline mode. These checks run from Git-free source releases and
use disposable libraries, profiles and model fixtures.

After building the debug CLI on Linux, run just the two native regressions.

```sh
STORYBENCH_BIN="$PWD/target/debug/storybench" \
  node --test test/feedback-wire.native.js test/opencode-managed.native.js
```

### Native browser checks

Use Linux x86-64, Node 24.5 or newer, installed package-lock dependencies,
system Chromium, FFmpeg with libx264 and libvpx, Poppler, Python 3, OpenSSL,
tar and the workspace Rust toolchain with dependencies cached. The test
processes use loopback and private Unix sockets.

```sh
cargo build --offline --locked --bin storybench
npm run test:browser
```

By default, `npm run test:browser` runs all 23 native browser suites, followed
by focused suites for immediate import, automatic page refresh, page-update
cases, refresh controls and OpenCode key settings. Run only the focused
suites with `STORYBENCH_BROWSER_FEATURES_ONLY=1 npm run test:browser`.
To run just the immediate-import and page-refresh suites, use
`node --test test/import-now.browser.js test/page-changes.browser.js`.

The 23-suite browser group passed from a Git-free source copy. Run it or a
subset directly with the commands below. A source tarball needs the test
sources, lib, examples, web, plugins, npm manifests, Cargo workspace and
installed dependencies. The runner checks the SHA-256 of the sorted fixture
digests against the pin verified by `inventory`.

```sh
node test/rust/run.mjs native browsers
node test/rust/run.mjs native assets browser production
```

## Archived controls and parity comparisons

`npm run test:legacy` and `npm run test:legacy:browser` run the original
3.19.0 JavaScript unit and browser suites from the Git revision above. The
control runners use the current checkout's installed npm dependencies and
disposable profiles.

Run the independent core comparison with `node test/rust/run.mjs compare core`
after building the debug executable. Git and the archived commit are required
for `compare`, `control`, `repeat`, `inventory` and the frozen-byte resources
contract, which also runs in `native core`.

```sh
node test/rust/run.mjs inventory
node test/rust/run.mjs compare core
node test/rust/run.mjs compare resources imports settings
node test/rust/run.mjs control core browsers
node test/rust/run.mjs repeat contracts
node test/rust/run.mjs compare all
```

- **Selectors** are additive and deduplicated. The default `core` runs the 13
  process contracts, 13 server cases and two HTML host cases. `browsers` runs
  all 23 full browser scripts. `all` combines both groups. The older
  `sampleReview` and `deckReview` excerpts are available only by explicit name.
- **Modes** include `control` for the frozen CLI, `repeat` for two control runs,
  `native` for Rust and `compare` for the control followed by Rust per suite
  or standalone group. A control failure fails its pair. The runner exits
  nonzero on any failure, interruption or timeout. Use the outer result since
  individual scripts print intermediate PASS messages. `inventory` lists
  assertion sites and API mappings, verifies the fixture pin, and syntax-checks
  the main adaptations and standalone runners.
- The main runner copies `target/debug/storybench` with `cp --reflink=auto`
  and prints its SHA-256. MCP launches use the same private executable across
  concurrent Cargo rebuilds. The provider and presentation groups also build
  private offline Rust fixtures. No test uses installed model subscriptions.

## Assertion matrix

Each contract checks its requests and final state. The runner compares stable
observations with strict deep equality. Generated IDs, absolute roots, ports,
timestamps and free disk space are tested through relationships where needed,
outside the cross-run comparison. The control keeps the original assertions.
Native exceptions are described below. There is no screenshot comparison. Run `inventory`
for the complete method-to-case map and the list of baseline integration files.

| Contract | Checked behavior and comparison data |
| --- | --- |
| cli | Help, invalid commands, missing frame arguments, reuse via --open, opener targets, update origin rejection, invalid OAuth return, skills idempotence and preservation, MCP tool and template lists |
| resources | SHA-256 for 44 archived web files, the additional native changes.js, two shared JS modules, Lucide and two fonts, byte lengths, MIME types and cache headers |
| pipelines | Six video and slide pipeline_skill guides, skill bytes, tool directories, handoff and configuration |
| administration | MCP library and bound project schemas, shared brief conflict, partial batch, inbox scope, duplicate import, bytes and project rename |
| retirement | Production and project retirement, 72-hour deadlines, stale restoration, search, manual cleanup preservation and restored revisions |
| storage | Shared duplicate scan, changed OCR cache refusal, fresh review, selected cleanup, replay refusal and retained input |
| imports | Control picker token, replay refusal and MCP dismissal. Native immediate picker and MCP transfers, cancellation, collision naming, deduplication, nested folders, skipped files and retired routes |
| settings | Default retention, multipart profile, screenshot bytes, stale profile, postures, snapshot cursor, external files, MCP edits, replay, reset, invalid cursors and initial story options |
| preferences | Allow all, persisted Ask and return to Allow, provider absence, plugin and Canva status, preset selection, cost coverage, available agents and role plan |
| provider | Offline Codex weekly quota at 90%, cutoff, explicit one-turn override, default tool access, saved reply and renewed cutoff |
| dispatch | Real lead turn, saved design role, internal worker dispatch, selected effort, status collection, report and chat history |
| feedback | Video feedback, MCP surface_frame and feedback context, frame CLI pixels, existing output refusal, addressing, release and consumption preview |
| specimen | Sample content, preview origin, bridge, concurrent poster bytes, dimensions, CSS cache invalidation, draft script isolation, publication and ZIP member names, CRCs and uncompressed hashes |

## Intended differences

The resources contract checks each served file against its on-disk bytes.
It also compares unchanged resources against the archive. The explicit list in
`contracts.mjs` covers the immediate-import, automatic-update and OpenCode
key settings UI changes. The only additional served file is `changes.js`, which
must use JavaScript MIME and no-store caching. The Btrfs wording in
`project-storage.js` must omit exactly “ and Python 3” once at the original
paragraph offset. Length comparisons account for the exact disk-byte deltas.
MIME and cache headers are compared as served. The 4.0 `/api/opencode/keys`
routes are covered by the focused native and browser suites.

The installed video entry skill and the MCP setup guide must match the shipped
plugin files. The comparison restores only the two exact import paragraphs
before hashing against the archive. The import contract also checks a failed
batch and retention of read-only originals when running as a non-root user.

The archived Assets script still tests confirmation, approval and dismissal.
The native copy enters the destination before choosing files, checks a single
picker POST, verifies the transferred bytes and cancellation, and observes
MCP imports without a reload. It checks unrelated-project isolation, a hidden
tab, a failed poll, cursor reuse on reconnect and a file arriving during a
state response. The Review script waits for the second draft automatically
and checks the original selection. Production expects the updated brief with
its Story proposal preview or comparison still open. The chat lead test
intercepts the cursor-bearing changes URL during its stale-preset case.

## Fixture boundaries

`app.mjs` spawns the selected CLI with `serve --root … --port 0`, verifies
the identity and reads the two preview origins from the actual response CSP.
It maps test setup and readback to HTTP, MCP and manifest paths. Source
snapshots use the test writers in `compare/fixture-state.mjs` to seed arc,
posture, proposal and cost data. Archived snapshots keep their original
serializers. The real server handles decisions and updates. No JS server is
loaded on the native path.

`run.mjs` adapts startup and explicit MCP/frame launches in disposable copies.
It checks assertion lines after the exact native substitutions in
`compare/browser.mjs`.
The queue and question scripts wait for provider or composer readiness
before opening settings. The camera fixture uses a temporary visible
directory alias `/tmp/storybench-camera-*` because the picker rejects hidden
input paths. All files reside in the trial, including for read-only checkouts.
Original Playwright routes for UI error, timing and stale-response cases
remain in the copies. Those responses test UI handling only.

Every suite has a fresh HOME, temporary library, screenshot folder, tool
directory and process group. Only selected system tools and test fixtures
are on PATH. The child environment omits inherited tokens, model settings
and desktop sessions. The opener records targets locally and the picker
returns synthetic camera paths. `fixtures.mjs` exposes the frozen callbacks
as a disposable Codex app-server executable over stdio and a private Unix
socket. It checks the MCP command and uses the server's actual turn, prompt,
model, session and MCP arguments. Admin and question resumes resolve an
offline default model when the picker is empty. Multiple answers go through
the actual ask_creator MCP. Fixture approval messages execute no commands.
The cost script seeds SQLite directly and needs no provider. Agent and cost
fixtures mark a recent rate check in the disposable home so pricing stays on
bundled data. The original browser test supplies its own pending-rate and
settled responses. The harness does not run installed-client, native
subscription or release scripts.

The runner removes its own trial under `~/.cache/storybench-next/parity-*`
after the run, including screenshots. It prints the path and removed KiB.
A hard kill of the supervisor can leave that trial and its camera alias.
Check process ownership and the alias target before cleaning up. Other
project cache directories belong to concurrent work.

## Additional full browser groups

The main runner invokes each group once per engine for the requested suites.
The control invokes the standalone runners unchanged. For native runs,
`compare/snapshot.mjs` replaces archive loading in disposable runner copies
so Rust serves the current assets beside each executable. All three groups
keep their own setup, dependency checks, offline clients, assertions and
cleanup. Their short temporary paths are under /tmp.

| Group | Full suites | Fixture details |
| --- | --- | --- |
| [Providers](providers/README.md) | chat, quota, workers | Offline CLI transports, quota inputs, compaction, lead choices, quiet timer and external MCP |
| [Creatives](creatives/README.md) | delegation, deliverables | Loopback Canva, OAuth, plugin setup, release edits, delayed exports and uploads |
| [Presentations](presentations/README.md) | deck, sample | Request observer, full deck publication, signed synthetic updater and isolated install recorder |

To split independent QA against the same checkout, run these disjoint groups.

```sh
node test/rust/run.mjs compare core
node test/rust/run.mjs native browser assets browse clip html hype library project references
node test/rust/run.mjs native admin arcs cost production questions queue steer
node test/rust/run.mjs native chat workers quota
node test/rust/run.mjs native delegation deliverables
node test/rust/run.mjs native sample deck
```

Record the suite, first failing assertion, engine and binary hash for any
discrepancy. Installed desktop validation, manual migration and signed
release testing remain separate.
