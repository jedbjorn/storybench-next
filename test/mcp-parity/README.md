# MCP parity oracle

The oracle extracts Storybench 3.19.0 from
`c5abffbb47078b78bdf1b21f54b0803768b90a78`. It runs the original CLI and original
test files from that archive and uses the checkout's installed Node dependencies.

## Run locally

Use Node 24+, Git, tar and the dependencies installed by `npm ci`. The complete
replay also requires the usual local production tools, including FFmpeg with
libx264 and AAC, FFprobe, Python, Chromium and Poppler. Set `CHROMIUM` if Chromium
is installed outside the application's normal search paths.

```sh
# Exercise both harnesses with the frozen JavaScript CLI.
node test/mcp-parity/run.mjs baseline all

# Compare the Rust build with the frozen CLI, replay the suites, and check native HTTP.
cargo build --offline --locked --release --bin storybench
node test/mcp-parity/run.mjs native all

# Target either harness or select replay suites by basename.
STORYBENCH_BIN="$PWD/target/debug/storybench" node test/mcp-parity/run.mjs native differential
STORYBENCH_BIN="$PWD/target/debug/storybench" node test/mcp-parity/run.mjs native replay workspace-admin video-workflow
STORYBENCH_BIN="$PWD/target/debug/storybench" node test/mcp-parity/run.mjs native integration
```

By default the native runner uses `target/release/storybench` or
`target/release/storybench.exe`. Set `STORYBENCH_BIN` to select another build.
The runner copies the executable beside the archived production plugins so the
tests have the same plugin resources and filesystem layout on both sides. A
failed assertion produces a nonzero exit status. `all` runs the selected
target's suites even when an earlier suite fails.

The profile, library, CLI copy and media fixtures are created under a short
system temporary path and removed after the run. The runner passes only local
tool-discovery settings into the test environment. Frozen fixture servers use
ephemeral loopback ports, fake providers and disposable libraries. MCP sessions
without a fixture port use an invalid callback port to stay isolated from any
running desktop instance. The transcription fixture uses generated audio and a
local stand-in for the offline `uv` executable.

## Coverage and process boundaries

| Harness                              | Calls that go through native `storybench mcp` in native mode                                                                                                                                                                                                                                                                                                            |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Differential wire driver             | Every candidate JSON-RPC request, including protocol negotiation, ping, malformed requests, and 23 tool catalogs with full descriptions, annotations, order and schemas                                                                                                                                                                                                 |
| Differential tool calls              | Library discovery, every project context scope, short Story, review state across restarts, scope and validation failures, workspace admin discovery and ingest batches, manual and stage-specific video tools, FFmpeg and offline ingest, bound PNG and Arc JPEG responses, pinned transcripts, provider filtering, deck option submission, worker envelopes and errors |
| Frozen MCP assertions                | All archived `createMcp` sessions and `StdioClientTransport` invocations in the selected replay suites. Each test file reports its subprocess and `tools/call` counts                                                                                                                                                                                                   |
| Frozen fixture setup and diagnostics | The unchanged JS Store, fake provider hooks, worker dispatch and direct JS library assertions execute in the test fixture process. One Arc draft test also uses an in-process SDK server to inject a file replacement                                                                                                                                                   |
| Native HTTP integration              | A separate desktop process and an MCP process share one disposable library. Checks cover an immediate chooser import, cancelled selection, retired routes, Allow all, and an Assets invalidation replayed through the persisted changes cursor.                                                                                                                         |

The existing workflow tests exercise native MCP across video research, design,
assembly, QA and cancellation. Frozen loopback dispatch is the fixture counterpart
for those sessions and for the Canva production lead and its Allow all test.
The differential suite uses a request recorder for worker envelopes and exercises
deck proposals and provider filtering through the actual frozen dispatcher.
The MCP replay covers the subprocess and its callback contract. The native
HTTP tests use a Linux chooser executable fixture and a real loopback server
on an ephemeral port. The cursor test runs independently of the chooser. It
establishes a baseline, imports a fixture via MCP, receives the Assets event
with a different project selected, and resumes from the old cursor after the
server restarts and the file has been edited on disk. Browser navigation,
hidden tabs and Windows and macOS picker verification belong to the browser
and platform suites.

## Intentional native differences

The oracle retains the archived approval test in baseline mode. Native replay
substitutes one test for that exact archived title. It checks immediate file
movement, nested paths, duplicate input, collision naming, skipped entries,
the manifest receipt, an invalid batch and the absence of the on-disk queue.
In native differential mode the exact `import_source` description and the
import sentences in the external and unscoped worker instructions are expected
to change. Every other part of the initialization and tool catalogs remains
in the deep comparison. The browser replay computes the existing catalog
size ratio with just that description restored to its 3.19.0 wording.

Pipeline setup, draft and slide build results are compared before and after a
profile exists. The native expectation inserts the immediate-import guidance
only in video setup. It adds macOS bytecode suppression to the command
prefixes and shell environment, and checks the exact staged runtime path in
the Windows shell setup. The remaining fields and handoff lines are compared
in full.

The frozen `agents.test.js` lifecycle test contains an exact assertion that the
generated frame command starts with Node and `bin/storybench.js`. The native
replay adapter substitutes the exact staged `storybench` or `storybench.exe`
path in that one expected prefix. The frozen test still parses the returned
command with the platform shell and strictly compares the complete argv,
including `NOTE_ID`. Baseline replay and the direct CLI control assertions use
the original Node prefix. The differential suite independently checks both
complete command strings, runs each command returned by MCP with a real note
ID, and verifies the resulting PNG. The deck replay also checks PNG capture.

The replay retains the original skip for the installed Whisper model. The
differential offline transcription check uses a POSIX fixture and therefore
skips on Windows. Local results were collected on Linux.
