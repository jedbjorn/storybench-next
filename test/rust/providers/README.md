# Offline provider browser parity

Run from the repository root on Linux with Node 24+, the installed dependencies
matching the frozen lockfile, Chromium, Git, tar, GNU coreutils, FFmpeg, Poppler,
Python 3 and the workspace Rust toolchain with dependencies cached. The browser,
Storybench and synthetic OpenCode server need loopback sockets.

```sh
node test/rust/providers/run.mjs control
node test/rust/providers/run.mjs native
node test/rust/providers/run.mjs compare
node test/rust/providers/run.mjs native workers quota
node test/rust/providers/run.mjs native chat
node test/rust/providers/run.mjs native leads
```

The default set is the complete chat, workers and quota scripts. Selectors
limit the run. Chat includes the entire chat-leads helper. The separate
`leads` selector runs that helper even when investigating an earlier sidebar
failure. Used alone in native mode it copies the existing
`target/debug/storybench` with `cp --reflink=auto`. Build that binary with
`cargo build --offline --locked --bin storybench` if needed.

Each run uses `git archive` of 3.19.0 at
`c5abffbb47078b78bdf1b21f54b0803768b90a78`. Control executes the frozen scripts
directly. Native changes only the imports of start, mcpConfig and checkChatLeads
in temporary test copies and checks every non-import line against the original.
The temporary copy of [app.mjs](../app.mjs) starts the real Rust CLI on port
zero and checks identity and preview origins. Setup and readback use its
Store helpers. Both engines use the frozen web assets and Playwright scripts,
including their original mocked permission-save rejection and delayed or
stale catalog tests. The harness never intercepts Storybench HTTP responses.

Compare runs both engines for each script. It compares outcomes via the same
assertions, without comparing screenshots or generated IDs. The runner prints
the exact binary hashes. A failed assertion, CLI fixture error, failed build,
interruption or timeout fails the command. An intermediate PASS printed by a
browser script does not mean the whole script completed.

The 2027-01-02 Linux comparison passed all three 3.19.0 controls and the
native chat and quota scripts. After the worker timer repair, the full native
workers script passed twice with the normal age clock and the standard 1800 ms
fixture threshold. The standalone leads check also passed.

### Diagnosing the quiet worker

Run `node test/rust/providers/run.mjs diagnose-workers` to investigate a timeout
at the second advisory in `workers.browser.js:229`. It runs the primary native
test first and then the same complete script with a separate binary and fresh
profile. The diagnostic compresses the worker age display's minute to three
seconds. This brings a pending age update inside the original 15-second
agent_status wait. Both builds keep the same 1800 ms quiet threshold.
The diagnostic can reach later assertions when a worker timer fails to
reschedule after Keep waiting. It cannot establish normal timing parity.
The command retains the primary failure and exits nonzero if either run fails.

Before the repair, the timer could sleep until the next age update after
Keep waiting cleared the first advisory. The [Rust worker watcher](../../../crates/chat/src/workers.rs)
now wakes the timer to schedule the next quiet period, matching the
[3.19.0 watcher](../../../lib/worker-activity.js). The production threshold
is five minutes.

## Coverage

- **Chat** exercises Allow all, Ask each time, real command decisions without
  executing a command, context updates, SQLite idle aging and compaction,
  scoped MCP including frame capture, selection, stop, history and drafts.
  Lead choices cover catalogs, signed-out fallback, per-chat choices,
  cross-tab changes and resumes across seven turns on the unmodified binary.
- **Workers** exercises the role-specific CLI launches, native MCP tools and
  connection isolation, quiet advisory and reset, cancellation during a live
  worker, reported usage including the 214-token total, history, download,
  and external denial and approval.
- **Quota** exercises weekly Codex and Claude usage and the scoped Fable
  window, refresh on three pages, draft retention and one-turn override
  followed by a fresh cutoff.

## Fixture boundaries

[fixtures.mjs](fixtures.mjs) uses disposable executables with the protocol
shapes from [client-parity](../../client-parity/fake-client.cjs). They connect
to the original callbacks over private Unix sockets. Codex uses app-server
stdio, Claude uses stream-json and OpenCode uses HTTP and SSE on 127.0.0.1.
Provider turns take their actual prompts, model choices, working directories,
MCP launches and resumes from those protocols. The fixture allocates fresh
session IDs before Codex and OpenCode receive the prompt, checking them
against the original callback. The workers script also launches two external
native MCP connections directly.

For the three full scripts [build.mjs](build.mjs) copies the current workspace
sources and unchanged manifests to the trial and runs Cargo offline and locked
with private build directories. When chat is selected it first builds an
unmodified CLI for lead choices from the same source snapshot. It then builds
a test CLI with five isolated inputs corresponding to the JS fixture options.

| Test input           | Private build change                                                                                                         |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| workerQuietMs        | Use the original 1800 ms threshold in the worker timer                                                                       |
| readQuota            | Read Claude's frozen usage JSON from the disposable home in place of its OAuth transport. Codex uses account/rateLimits/read |
| compact return value | Carry the callback's after count through a successful Codex compaction receipt                                               |
| approve title        | Pass the callback title to the normal Codex command approval prompt                                                          |
| onStatus             | Deliver the callback text through an OpenCode SSE fixture event                                                              |

The production adapters do not expose all these callback values over their
standard protocols. These tests cover the original UI and server behavior
given those inputs. They do not prove live service compatibility, OAuth or
the duration of the production quiet timer. Routing, permissions, worker
execution, history, totals and MCP remain native. No original source,
manifest or test is edited.

Every trial is under a short `/tmp/sbp-*` directory. Each script has its own
HOME, TMPDIR, tool PATH, browser profile, screenshots and process group.
The child environment excludes user credentials and installed model clients.
An empty fresh rate cache keeps pricing on bundled data. The runner removes
its own build tree and test data and prints the removed size. After a hard
kill, check the printed trial path and processes before removing that trial.
