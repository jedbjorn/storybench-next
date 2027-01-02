# Native chat provider parity

The archived control is Storybench 3.19.0 at `c5abffbb47078b78bdf1b21f54b0803768b90a78`. The harness extracts the JavaScript CLI and historical tests with `git archive` into a disposable directory. The desktop app runs the compiled Rust CLI. `compare` runs the archived CLI and the Rust CLI against the same provider fixtures and HTTP assertions and requires each assertion to pass on both. Runtime-generated session metadata such as chat UUIDs and timestamps stays local to each run.

## Run from the repository root

Use a Linux checkout with Node.js 24 or newer and `du`. The archived `contracts`, `control` and `compare` modes also require Git, `tar`, the pinned commit and npm dependencies matching its lockfile. The HTTP tests need a loopback listener. The direct Rust tests find Node on `PATH` by default. To choose another interpreter in CI, set `STORYBENCH_TEST_NODE` to an absolute executable path. The Rust target supports Unix. The executable harness targets Linux, where provider discovery can be isolated with the fixture PATH.

```sh
# Run the pinned, unmodified JavaScript contract tests with synthetic clients.
node test/client-parity/run.mjs contracts

# Run the black-box HTTP cases against frozen 3.19.0 only.
node test/client-parity/run.mjs control

# Build and verify the Rust crate through the public Chat API.
cargo test --offline --locked -p storybench-chat --test provider_parity

# Build the actual Storybench desktop service and require parity on both engines.
cargo build --offline --locked --bin storybench
node test/client-parity/run.mjs compare
```

`native` runs the Rust HTTP cases directly using the compiled executable and local fixtures. Optional case names are `codex`, `claude`, `opencode`, and `worker`. Set `STORYBENCH_BIN` to select an alternate compiled Linux executable, including a release build.

```sh
STORYBENCH_BIN="$PWD/target/release/storybench" \
  node test/client-parity/run.mjs native claude worker
```

## Coverage

- Codex replays app-server JSON-RPC, including paginated discovery, stale turn filtering, redundant usage snapshots, steering delivery, rejected steering that continues the same native thread once, and `turn/interrupt`.
- Claude Code replays stream JSON, including catalog initialization, selector and effort flags, duplicate transcript suppression, worker usage, steering with a user-message echo, and cancellation of an active child.
- OpenCode replays authenticated loopback HTTP and SSE, including catalog and variant discovery, session create/resume, question form replies, permission decisions, delivery acknowledgments, usage and interruption. The only `opencode` executable in scope is the synthetic fixture.
- All three run HTTP interactions with the default Allow all and explicit Ask. The tests verify one-time allow and decline, rejection of stale or replayed replies, the provider's expected answer shape, UTF-16 steering offsets, persisted history and usage, FIFO follow-ups and manual queue resumption after restart.
- The worker scenario uses the actual Storybench MCP command supplied to the synthetic Codex lead. It delegates to a synthetic Claude worker and checks the `wait_for_workers` response, persisted evidence, and separate lead/worker usage through HTTP.

The fixture wire shapes come from the 3.19.0 versions of `test/chat-codex.test.js`, `test/chat-claude.test.js`, and `test/chat-opencode.test.js`. The service assertions follow that revision's `test/chat.test.js`, `test/chat-steer.test.js`, `test/chat-usage.test.js`, and the callback flow in `test/workers.native.js`. The `contracts` command runs the original synthetic contracts directly from the archive with isolated provider discovery. The native browser adapter and its browser coverage are documented in the [Rust parity guide](../rust/README.md).

## Isolation and cleanup

The harness launches the service and its child clients with a disposable HOME and provider folders, a short `/tmp/sbqa-*` directory, and a PATH containing the synthetic provider executables and their Node interpreter. The executable scenarios preseed a fresh local rate-cache receipt and use a loopback proxy that records and rejects outbound attempts. Child environments are constructed without inherited credentials. Local HTTP clients use loopback, and the worker fixture validates the configured MCP command and arguments before starting it.

The harness stops Storybench, checks that the fixture subprocesses exited, and removes the profile and wire logs, including on assertion failures. Each direct Rust test creates a disposable directory under Cargo's `CARGO_TARGET_TMPDIR` (normally `target/tmp`) with its own `HOME`, `TMPDIR`, provider settings, wire logs, and private `PATH`. The suites leave Cargo output in the shared build directory. Real-client subscriptions and platform packaging are outside this harness.
