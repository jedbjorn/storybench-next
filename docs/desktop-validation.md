# Storybench Next 4.0.0 desktop validation

Run these checks against the reviewed release candidate. Keep the source SHA,
toolchain, evidence path, artifact hashes and result for each platform. Use
the standard test accounts. The checks create a temporary library containing
only the bundled sample. They do not connect agents, request models, install
Storybench, run updates or uninstall anything on a shared bench.

The shared [native smoke](../scripts/validation/native-smoke.mjs) launches
the packaged Rust executable from a temporary working directory. It checks
native help, packaged web assets, the sample, matching and conflicting
library probes, single-instance reuse and owned shutdown. It then
initializes MCP over stdio, lists tools and reads the sample library through
`workspace_overview`. With a supplied Chromium-family browser, the sample
test drives **Try sample deck**, then advances a slide and a reveal in a
fresh browser profile. Node runs the check and build tooling.

## Windows x64

Use a Windows x64 test account with Git, PowerShell, Node.js 24+ with npm,
Rust and Cargo with the `x86_64-pc-windows-msvc` target on PATH, MSVC Build
Tools, the Windows SDK, and the .NET Framework x64 C# compiler. The
[Windows installer workflow](../.github/workflows/windows.yml) pins Rust
1.100.1 and uses the production builder with Node 24.24.0. A small link test
checks the selected toolchain before the application build.

Run from the root of a clean checkout of the reviewed commit. When using an
extracted Git archive, set `$sha` to the full commit SHA used to create it.
If needed, add `-Node` with the path to a Node executable from a Windows
distribution with npm. To compile unsigned Setup, pass `-Compiler` with the
path to a prepared Inno Setup 6.4.3 directory containing `ISCC.exe`. For the
same 3.19.0 cleanup inventory as production, use `-Node` with `node.exe`
from the Windows x64 Node 24.24.0 distribution, with `LICENSE` alongside it.

```powershell
$ErrorActionPreference = 'Stop'
$sha = git rev-parse 'HEAD^{commit}'
$cache = Join-Path $env:LOCALAPPDATA 'Storybench-Validation'
$out = Join-Path $cache ('windows-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force $out | Out-Null
& .\scripts\validation\windows.ps1 -Sha $sha -Out $out
Get-Content -LiteralPath (Join-Path $out 'desktop-validation.json')
```

The recipe creates a temporary Git index for the production payload helper.
It builds the native core with the static CRT and stages the WinForms
launcher. It checks Authenticode status, records hashes, and runs the native
smoke. When a compiler is supplied, it generates the upgrade inventory with
the production helper and adds the installer hash and signature status to
the receipt. On a cold cache the recipe fetches locked dependencies
into the trial directory. It deletes the build, installer, and test fixtures
and keeps the receipt in `$out`.

For the tray check, use a signed-in test desktop with port 4716 free and a
staged payload from the reviewed build. The stage must contain
`Storybench.exe` and `app\storybench.exe`. The helper checks the server PID
across relaunch with `--no-open`, exercises `--quit`, and verifies port
release.

```powershell
$cache = Join-Path $env:LOCALAPPDATA 'Storybench-Validation'
New-Item -ItemType Directory -Force $cache | Out-Null
$stage = 'C:\path\to\reviewed\stage'
& .\scripts\validation\windows-tray.ps1 -Stage $stage -Cache $cache
```

If staging locally for this attended check, use a fresh work directory and a
prepared compiler with `scripts/windows/build.ps1 -Phase Build -Compiler
COMPILER -Work WORK -Cache CACHE`. The stage is `WORK\stage`. Leave setup
unexecuted. Remove the test build after the check and keep its small tray
receipt. Supply `-Compiler` to use the prepared compiler in place of the
default Inno Setup installation.

## Apple silicon macOS

Use a standard account on an Apple silicon test Mac with Xcode Command
Line Tools, Rust and Cargo, and Node.js 24+ with npm. Run the following in
Bash from a checkout of the reviewed commit. Set `mac` to your test SSH
destination. SSH streams the checked-out revision's Git archive to the Mac.

```bash
set -euo pipefail
sha=$(git rev-parse 'HEAD^{commit}')
git log -1 --oneline "$sha"
mac=test-user@mac.example.test
mode=native
recipe=$(git show "$sha:scripts/validation/macos-bench.sh")
quoted=${recipe//\'/\'\\\'\'}
git archive --format=tar "$sha" |
  ssh -T "$mac" "/bin/bash -c '$quoted' storybench-validation $sha $mode"
```

The recipe verifies the archive commit and prints its unique run directory
under `~/.cache/storybench-next`. It includes the standard Rustup, Homebrew
and native Node installer paths for noninteractive SSH. The recipe uses
Cargo's cache offline when warm and fetches locked dependencies into the
trial directory when cold. The Node package cache also lives in the trial
directory. Cold runs need access to the build registries. Allow space for
one release build plus its dependencies and the app bundle.

The bundle check verifies that `CFBundleExecutable` names `StorybenchMenu`
as the Finder entry point in `Contents/MacOS` and
`Contents/MacOS/storybench` is a separate executable. The receipt includes
SHA-256 and signature status for both. The smoke invokes the CLI and uses
headless Brave when available at the standard `/Applications` location.
Otherwise it creates the sample through the local API.

Set `mode=universal` in the same command for the release candidate handoff.
This needs both Rust targets, `aarch64-apple-darwin` and
`x86_64-apple-darwin`, already available to the bench toolchain. If Intel
support is missing, the native lane can verify the arm64 build while the
release lane waits for a universal build. The recipe compiles each slice in
turn and deletes its target tree before building the next slice. The macOS
bundle checks both architectures in universal mode and runs the arm64 slice
on this bench. Temporary sources, npm modules and build trees are removed.
`native` leaves the small receipt and logs. A successful `universal` run
also keeps the tested unsigned `Storybench Next.app` for separate signing.
Keep `unsigned_payload_sha256` from that build's `desktop-validation.txt`
alongside `StorybenchMenu_sha256` and `storybench_sha256` for staging and
collection. The payload hash covers every regular file in the app. It is
the SHA-256 of the `shasum -a 256` lines for app-relative paths starting
with `./`, sorted with `LC_ALL=C`. Builds missing this digest are for
testing only.

Set `run` to the reported directory to read the receipts. They can stay on
the bench.

```bash
run=.cache/storybench-next/macos.REPLACE_WITH_RUN_ID
ssh -T "$mac" "cat '$run/desktop-validation.txt' '$run/native-smoke.log'"
```

For the AppKit smoke, use Terminal on the reserved graphical bench desktop
with a disposable default-browser session. The app opens loopback URLs
using the system browser. Run the helper retained with the universal build.
Use the menu commands it names, then close the test tabs. The helper checks
that the same owned Rust process serves the reopen and that quitting
releases the port.

```bash
run="$HOME/.cache/storybench-next/macos.REPLACE_WITH_RUN_ID"
/bin/bash "$run/macos-tray.sh" "$run/Storybench Next.app"
```

## Local Linux smoke

Use the Linux packaging script and the same smoke harness. Run this from
the reviewed checkout with the build tools listed in
[Desktop installation](desktop.md#arch-linux). The package build, cold
dependency downloads, and extraction stay under the temporary cache
directory.

```bash
set -euo pipefail
mkdir -p "$HOME/.cache/storybench-next"
run=$(mktemp -d "$HOME/.cache/storybench-next/linux.XXXXXXXX")
trap 'rm -rf -- "$run"' EXIT
if ! cargo fetch --offline --locked --target x86_64-unknown-linux-gnu; then
  export CARGO_HOME="$run/cargo"
  cargo fetch --locked --target x86_64-unknown-linux-gnu
fi
export npm_config_cache="$run/npm-cache"
CARGO_NET_OFFLINE=true CARGO_TARGET_DIR="$run/target" \
  bash scripts/linux/package.sh "$run"
mkdir "$run/app"
tar -xf "$run/Storybench-Linux-x64.tar.gz" -C "$run/app"
node scripts/validation/native-smoke.mjs "$run/app/storybench" "$run/app" "$run"
```

## Signed artifacts and checkpoint cleanup

Treat Windows `NotSigned` and macOS unsigned or ad hoc receipts as local
build evidence. The coordinator uses the existing protected release flow
for signing and validation. The Windows flow signs the parts produced by
`build.ps1 -Phase Stage` before packing and signing the installer. The
macOS flow takes the universal app and produces the signed disk image. Run
the production verifiers against the actual release artifacts and retain
their results alongside the local receipts.

```powershell
# Verify a downloaded signed Windows installer with the release helper.
& .\scripts\windows\verify.ps1 $installer
$hash = Get-FileHash -LiteralPath $installer -Algorithm SHA256
if ($hash.Hash -ne $expected_sha256) { throw 'Installer SHA-256 mismatch.' }
$hash
```

```bash
# On macOS, use the expected public team ID and the recorded artifact SHA-256.
bash scripts/macos/verify-release.sh "$dmg" "$expected_team_id" "$expected_sha256"
```

Use disposable test desktops for setup, repair, upgrade, and removal. The
Windows installer workflow exercises the lifecycle and optional production
tools, including Whisper. The [desktop checks](../.github/workflows/desktop.yml)
exercise the native payload, sample, and removal. The macOS verifier checks
the signed and notarized disk image and both executable slices. Use the
[macOS release guide](macos-release.md#verify-the-download-from-a-separate-mac-login) for signed app install and reopen
checks.

Keep the current and previous release, small validation evidence, and any
unsigned app still needed for signing. At each checkpoint inspect the
recorded directory, confirm its processes and listeners stopped, remove
completed test staging, and record space reclaimed, remaining project
usage and free space (`df -h /` or `Get-PSDrive`).
