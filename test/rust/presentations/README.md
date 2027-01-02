# Presentation parity

Run from the repository root on Linux x86-64 with Node 22 or newer, the
repository's installed JavaScript dependencies, system Chromium, Python 3,
Git, tar, and an offline Cargo cache. The test processes bind ephemeral
loopback ports. Native mode builds the current Rust source in a disposable
checkout using `cargo build --offline --locked --bin storybench`.

```sh
node test/rust/presentations/run.mjs compare
node test/rust/presentations/run.mjs native
node test/rust/presentations/run.mjs native sample
node test/rust/presentations/run.mjs native deck
node test/rust/presentations/run.mjs compare poster
node test/rust/presentations/run.mjs control
node test/rust/presentations/run.mjs inventory
```

`compare` runs each complete script on both versions. `control` executes the
original 3.19.0 scripts directly from a `git archive` of
`c5abffbb47078b78bdf1b21f54b0803768b90a78`. `native` uses that archive's
browser scripts and bundled deck specimen. It adapts the app startup,
fixture inputs, MCP and frame CLI launch commands in temporary copies.
`inventory` checks the native script syntax, exact assertion lines, and the
locations of the temporary native instrumentation without starting services.
An outer `PASS <engine> <suite> (complete)` means the script and teardown
both finished. Intermediate PASS messages show the phases reached before
a failure. The runner exits nonzero for any failed suite or fixture build.
The optional `poster` selector runs the archived setup and final poster
block independently, so an earlier failure in `deck` does not prevent
verification of the renderer. It reports an excerpt result.

- **Sample.** The archived test generates its own Ed25519 key pair. The
  original release callback supplies the index, signed manifest, and
  payload over a local HTTP server. The first index request maps the
  fixture's `Error('Offline')` to an HTTP 503 with a marker consumed at the
  native transport boundary. Native code handles the origin check, retry,
  release offer, signature, digest, and update response. The fixture
  substitutes a synthetic Linux tarball whose installer checks staging
  mode and records execution in the trial home. The original install
  callback receives the actual verified archive bytes recorded after
  staging. The display link uses the normal GitHub release URL. The
  remainder of the archived script covers sample creation, stages, notes,
  project handoff, beat editor sizing, and narrow-screen layout.
- **Deck.** The archived plugin builds the specimen and the native server
  supplies the store reads and writes over HTTP. The script starts real
  native MCP and frame processes. It exercises deck review, feedback
  coordinates, rehearsal sync, marked PNG pixels, ZIP contents, revision
  conflict and publication. A positive control sends a real
  `/poster-probe` request, verifies the request observer saw it, then clears
  the collector before the archived script runs. The observer sits at
  the main native HTTP handler. The archived poster checks cover PNG
  status and media type, dimensions, concurrent responses, invalidation
  after a CSS edit, and absence of probe requests from the renderer.

The compiled fixture substitutes updater initialization and adds observation
only in its temporary source copy. It uses the real updater, store, MCP,
preview hosts, ZIP writer, frame CLI, and Chromium renderer. The native app
uses the current worktree's packaged resources copied into the trial.
The standalone runner can be called from the main parity harness as a
subprocess. The full suites are `sample` and `deck`.

The runner gives each suite a separate home, temp directory, library, and
screenshot directory inside a short, visible `/tmp/sbpres-*` trial. Its
runtime environment contains an allowlist of local tools and Chromium
routes external requests to a closed local proxy. The temporary source,
build, binary, installer, screenshots, and profiles are removed at exit.
A hard kill of the supervisor can leave the printed trial path and a
process running from it.
