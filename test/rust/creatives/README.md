# Delegation and deliverables browser parity

Run from the repository root on Linux with Node 24.5 or newer (tested on
Node 26), the installed dependencies matching the 3.19.0 lockfile, Git,
tar, OpenSSL, system Chromium, FFmpeg with libvpx, ffprobe and Python 3.
The tests need permission to bind loopback and Unix sockets. They use no
installed agent accounts or external services.

```sh
node test/rust/creatives/run.mjs control
node test/rust/creatives/run.mjs wire
node test/rust/creatives/run.mjs native
node test/rust/creatives/run.mjs compare
node test/rust/creatives/run.mjs native deliverables
node test/rust/creatives/run.mjs compare delegation
```

- `control` executes both original scripts directly from a Git archive of
  `c5abffbb47078b78bdf1b21f54b0803768b90a78`.
- `wire` checks the CLI fixtures and additional integration assertions
  against the archived 3.19.0 CLI.
- `native` uses a private copy of `target/debug/storybench` beside the
  archived UI and plugin resources. Set `STORYBENCH_BIN` to test another
  Linux build. The runner prints the copied executable's SHA256.
  Build separately with `cargo build --offline --locked --bin storybench`
  if needed.
- `compare` runs the original control and native variants of each selected
  suite. The same browser assertions must pass on both. The runner checks
  the complete adapted script against the original after reversing its one
  server import substitution. A failure, timeout or interruption fails the
  command. Use the outer PASS line and exit status, since the browser
  script prints its own result before the protocol checks finish.

For integration, the primary harness can invoke this runner as a separate
process with the mode and suite name. It imports the shared
`../app.mjs` and uses its `../fixtures.mjs` Codex stdio relay. Each run
has a short `/tmp/sbcr-*` directory. Every suite and engine gets its own
HOME, PATH of selected tools, scratch space, screenshots and process group.
The runner removes its entire trial, including generated certificates,
on success or failure. A hard kill can leave the printed trial behind.

## What runs

The full delegation script retains its own Playwright routes for plugin
consent and simulated Codex UI states. A separate check before the page
opens exercises the real delegation, plugin and Canva APIs. It validates
all three model catalogs, installs and removes both plugins, and detects
and applies a video-only update. One temporary documentation file in the
archived package seeds the older version. The synthetic Codex and Claude
CLIs use the frozen plugin-setup test's marketplace fixture. OpenCode uses
its loopback model/event protocol and real library skills. Its wire IDs
require a provider and a model, so the fixture uses each original ID for
both components, e.g. `opencode-one/opencode-one`. The real Codex connector
probe also covers connection, failed check, retry, disconnect and invalid
settings before the script exercises the OAuth fallback.

The loopback HTTPS fixture only accepts CONNECT for the Canva MCP host and
serves the archived `canvaFetch` callback locally. A disposable CA is trusted
only by trial children. The browser handles the original synthetic
authorization page. Storybench handles registration, callback, exchange,
MCP discovery and checks. No system trust changes or provider sign-in occur.

The full deliverables script controls the delayed thumbnail retry and sends
its original streams to the upload endpoint. The lead runs four
`update_release` calls using the exact project-bound MCP command supplied to
the synthetic Codex client. Three connected turns also list Canva operations
and perform a read through the real worker endpoint. The disconnected turn
checks that the Canva tool is absent. Two independent MCP sessions apply the
competing edits used by the browser's conflict assertions. The images are
the script's original synthetic SVGs. No external design or export is created.
