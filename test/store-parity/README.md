# Store parity against Storybench 3.19.0

Run from the repository root with Node 24 or newer, Git, tar, the installed
npm dependencies, and the Rust workspace toolchain.

```sh
node test/store-parity/run.mjs baseline
cargo build --offline --locked -p storybench-store --example contract
node test/store-parity/run.mjs native
```

`compare` runs both phases, even if an assertion fails in one phase, and exits
nonzero if either phase fails. A filename restricts the run to that suite.
`list` prints the suite inventory and exclusions. Set
`STORYBENCH_STORE_CONTRACT_BIN` to an absolute path for a different build of the
example.

```sh
node test/store-parity/run.mjs compare
node test/store-parity/run.mjs compare store.test.js store-style.test.js
node test/store-parity/run.mjs list
```

The runner extracts the original tests and their dependencies with
`git archive c5abffbb47078b78bdf1b21f54b0803768b90a78`. It uses the installed
`node_modules` and creates a fresh home, workspace and temp directory for
each phase under the OS temp area. The inherited environment is restricted
to executable lookup, OS and locale variables. The runner removes the trial
directory when it exits. The frozen cross-filesystem test also cleans its
own temporary directory in `/dev/shm` when available. Run source-import
checks on a host where the temporary directory and its ancestors are owned
by the current user or root. The managed sandbox's `nobody`-owned `/` and
`/tmp` cause both implementations to reject those fixtures.

## What runs through Rust

- All Store calls in the selected native suites reach public
  `storybench_store` methods through the Cargo example's private stdio pipes.
  Each Store instance retains its own native cache, including across reads,
  `close()` and reopening. The frozen JavaScript Worker test starts its own
  native driver per Worker and shares the same disposable library.
- The ESM loader redirects the Store module and its public `sharedScope`
  helper. Release listing and batch editing, import planning and effective
  style also use their native equivalents. The loader leaves frozen test
  bodies and assertions intact.
- Uploads and HTML files supply their original streams to native `Read`.
  Source-import tests pass their original post-copy fixture callbacks to the
  public import hook. A failed stream reaches Rust as an I/O failure during
  the native operation. Reference screenshots convert base64 back into a
  JavaScript Buffer for the existing byte assertions.
- The frozen copy tests start an edit immediately after requesting a copy.
  The bridge waits for the native staging callback, runs those concurrent
  edits and then lets the native Store check the revision and publish.
  Both test bodies and their original 409 assertions run unchanged.
- Error assertions see the status from `storybench_core::status` as both
  legacy status properties. POSIX I/O codes come from the Rust error's
  original OS error number. An IPC or bridge panic is a harness failure.
- On Linux x86-64 and AArch64 the example supplies the frozen tests' mocked
  wall time on each request thread. The example alone links the clock
  adapter. Monotonic time and filesystem timestamps stay real.

`catalog-contract.test.js` adds Store-level checks in both phases for compact
and selected catalog rows, search results and limits, simultaneous writes,
external renames, cache fallback and rebuild, stale media lookups and error
status/code. These probes are separate from the 3.19.0 tests.

The two frozen import approval cases run only in the baseline. The native
suite runs `direct-import.test.js` in their place. It verifies immediate
agent imports, attribution, source preservation after an edit and untouched
legacy request records. All other supported source-import cases still run.

## Coverage boundaries

- `library-browse.test.js`, `library-summary.test.js` and
  `release-cleanup.test.js` are frozen JS helper suites and run in baseline
  mode. `inbox.test.js` uses the real frozen JS inbox fixture helpers, with
  native Store calls in native mode. The JS posture and chat-context
  assertions in the mixed `outputs.test.js` cases and the JS
  `cleanupCandidates` helper assertion in `html-folder.test.js` exercise
  their frozen helpers.
- `library-index.test.js` and the two retirement startup cases require the
  HTTP app. Native CLI, HTTP polling and streaming, startup chat/inbox
  purging, MCP, browsers, and external media clients are outside this
  direct Store runner.
- Four cases patch Node filesystem methods mid-operation and have no
  matching public native injection point. `list` names them. This includes
  the full interrupted release test, whose early conflict assertion shares
  a test body with JS-only copy fault injection.
- Native frozen-time assertions require the Linux clock adapter.
  `consumed-cleanup.test.js` and the listed time-dependent cases remain
  unexercised on other targets. The frozen Btrfs test retains its own
  filesystem and platform skip.
