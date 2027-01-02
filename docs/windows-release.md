# Windows installer and release checks

Storybench Next installs per user under `%LOCALAPPDATA%\Programs\Storybench Next`. The Start menu opens the Windows tray at `Storybench.exe`. The backend and console CLI are in `app\storybench.exe`, alongside the UI, examples and both bundled production plugins. Setup includes the Rust executable and its C runtime. Optional FFmpeg and Poppler, Python, graphics, OCR and Whisper tools are installed under `media`.

## Build and test unsigned Setup

Use a clean checkout and a disposable Windows x64 test profile. The pinned release toolchain is Rust 1.100.1 for `x86_64-pc-windows-msvc` with Visual Studio C++ Build Tools and a Windows SDK. The build uses Windows PowerShell 5.1, the system .NET Framework compiler, Windows tar, Inno Setup 6.4.3 and Node 24.24.0. Allow space for the Rust build and the optional 1.6 GB Whisper model, plus network access to the build and tool registries. The build verifies the pinned Inno and Node downloads. npm uses `package-lock.json` to prepare the web assets and browser test dependencies in the work directory.

The default work directory is `dist`. Use a fresh `-Work` for each build. `-Compiler` accepts the path to a prepared, trusted Inno Setup 6.4.3 directory. `-Cache` accepts the path to the build download and npm cache. If all Rust dependencies are already cached, set `CARGO_NET_OFFLINE=true` before building.

```powershell
./scripts/windows/build.ps1
./scripts/windows/smoke.ps1 ./dist/Storybench-Setup-x64.exe -Production
```

The smoke test needs an empty profile and a free port 4716. It installs with the download task off and verifies the installed files against the sibling `windows-payload.json`. It checks CLI help, launches the tray with a disposable library and delays a local plugin CLI fixture for five seconds during startup. It creates the sample, checks reuse and ownership for tray and standalone CLI launches, and verifies that a different library still reports a conflict. It quits, repairs with FFmpeg and Poppler, checks the tools and reopens the original project. After uninstall, it verifies that the installed app and tools are gone and that the library survived. With `-Production`, the repair also installs the agent tools and checks them offline through the native CLI. Smoke then deletes its test library and retains the installer logs in the reported directory. Clear the completed trial's work directory after retaining the installer, receipt and required logs.

Run the staged payload fixture and the Edge sample test with the build workspace dependencies. Use a fresh PowerShell session to put the same pinned FFmpeg and Poppler tools as Setup on PATH for Rust tests.

```powershell
$env:Path = "$PWD\dist\node-v24.24.0-win-x64;$env:Path"
$env:STORYBENCH_TEST_NODE = (Get-Command node.exe).Source
./test/windows-rust-media.ps1 -Directory "$PWD\dist\test-media"
cargo test --locked --workspace --lib --bins
./test/windows-rust-payload.ps1 -Dependencies ./dist/dependencies
& ./dist/node-v24.24.0-win-x64/node.exe ./test/windows-rust-sample.mjs ./dist/stage/app/storybench.exe ./dist/dependencies
```

The [Windows installer workflow](../.github/workflows/windows.yml) keeps the public unsigned checks on disposable `windows-2025` runners. Run it manually without a tag push for the unsigned smoke and `unsigned-windows` package artifact. Use the leased Windows test guest for trusted local testing. Keep signing identities separate from build, checkout and smoke execution.

## Upgrade from 3.19.0

The unsigned Windows workflow builds the prior installer from the original 3.19.0 commit and tests an in-place upgrade. To exercise a retained signed installer pair on a disposable desktop, use the matching 4.0.0 receipt beside Setup.

```powershell
./scripts/windows/smoke.ps1 ./dist/Storybench-Setup-x64.exe -Signed -PreviousInstaller C:\QA\3.19.0\Storybench-Setup-x64.exe
```

The additional smoke installs 3.19.0 offline after the clean-install cycle, adds local edits and optional-tool markers, runs the candidate installer in place and checks preservation. It removes its markers before comparing the entire installed payload to the receipt, reopens the sample and uninstalls.

Setup retires obsolete files from a registered 3.19.0 installation only when both the relative path and SHA-256 match. The build combines the source inventory in `upgrade-3.19.json` with the pinned Node distribution and matching npm production packages. It excludes paths in the new payload. Local modifications, user additions, plugin overlays, libraries and optional tools stay in place during this cleanup.

Re-register existing Storybench MCP connections manually. In each client, replace the old `runtime\node.exe` command and `app\bin\storybench.js` argument with the full path to `app\storybench.exe`. Keep `mcp`, `--root`, the existing library path and any additional arguments and environment settings. **Connect agents → MCP setup** provides the current commands and JSON. Restart the client and ask it to call `workspace_overview`. Setup leaves external client configurations untouched.

## Signed release

1. Confirm that the tested commit is on `main` and that the version matches across `Cargo.toml`, `Cargo.lock`, `package.json` and `package-lock.json`. Review the Windows workflow, check the unsigned run and confirm that the tag and release are unused.
2. Push the matching version tag, such as `v4.0.0`, when coordinating the official release. Only a tag push on `jedbjorn/storybench-next` enters the protected signing jobs. The existing **signing** environment uses `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`, `SIGNING_ENDPOINT`, `SIGNING_ACCOUNT` and `SIGNING_PROFILE`, with the existing federated identity and AnJ publisher profile.
3. The build saves the exact payload and Inno compiler, and emits `Storybench.exe`, `storybench-core.exe` and `uninstaller.exe` for signing. The first isolated Azure signing job signs all three. Pack verifies them, puts the signed core into `app\storybench.exe` and uses the signed uninstaller stub for Inno. A second isolated job signs `Storybench-Setup-x64.exe`. Both signing jobs use SHA-256 and the RFC 3161 timestamp service at `http://timestamp.acs.microsoft.com`, with SHA-256 for the timestamp. The signing jobs access the established profile through OIDC and sign only the supplied artifacts. [Inno signed uninstaller documentation](https://jrsoftware.org/inno-setup/documentation/topic_setup_signeduninstaller.htm).
4. The verification job runs on a separate clean Windows desktop. It verifies the installer, tray, native core and installed uninstaller against the valid timestamped **AnJ Arch-Tech LLC** signature. It compares all packaged file hashes, including the signed installed uninstaller, with the packing receipt and runs the install, media repair and uninstall smoke. Take the EXE, `SHA256SUMS.txt` and `windows-payload.json` from **verified-windows**. Retain the receipt and **windows-qa-logs** with the release record. [Microsoft Authenticode verification reference](https://learn.microsoft.com/en-us/windows/win32/seccrypto/signtool).
5. On a clean disposable Windows desktop, check the downloaded installer and its SHA-256 against the retained export. Exercise the Start menu and tray Open, Show library and Quit actions.
6. Put the verified Windows EXE beside `Storybench-macOS.dmg` and `Storybench-Linux-x64.tar.gz` in the release directory. From a clean checkout of the exact tag on the release workstation, run `node scripts/sign-update.js /path/to/verified /path/to/update-ed25519.pem`. The command exports the tagged source and signs the asset SHA-256 values. Keep the release key on the signer.
7. Publish the verified Windows EXE and its `SHA256SUMS.txt` alongside the other desktop assets, `Storybench-update.json` and `Storybench-source.tar.gz`. Mark a stable tag latest and an alpha tag prerelease. Verify the public downloads against the retained hashes. From a compatible prior signed build on a disposable desktop, use the Updates panel to confirm that the release closes the tray, opens Setup and reopens with the same test library after installation. Preserve the commit, tag, workflow run, test receipts and hashes. Use a new version for any replacement build.

## Installed CLI

```powershell
$app = "$env:LOCALAPPDATA\Programs\Storybench Next"
& "$app\app\storybench.exe" serve --root "$env:USERPROFILE\Work Storybench" --port 4717 --open
& "$app\app\storybench.exe" probe --root "$env:USERPROFILE\Work Storybench" --port 4717
```

Use the same executable for `mcp`, `skills`, `frame` and `help`. The tray uses port 4716 and defaults to `%USERPROFILE%\Storybench`. A launch for the same library can reopen the running workspace. Quit the tray and close any standalone CLI sessions before a manual repair or uninstall.

## Plugin release

Ship changes to `plugins/` between app releases without an installer. A plugin release targets exactly one app version and replaces only its bundled plugins.

1. Merge the reviewed plugin change to main. Then commit the same change on a branch from the app tag `vA.B.C`, for example by cherry-picking it. Since that tag, only `plugins/`, `test/` and `docs/` may change. Run `npm ci --ignore-scripts` and `npm test` from the candidate checkout in a disposable profile. The native check exercises the candidate's bundled plugins, including pipeline entry points and reference readers. For focused verification, run `cargo test --offline --locked --jobs 4 --bin storybench agents::tests` and `cargo test --offline --locked --jobs 4 --bin storybench plugins::tests`. See [current application checks](../test/rust/README.md#current-application-checks).
2. Tag that commit `plugins-vA.B.C.N`, where `A.B.C` is the version in `package.json` and `N` counts up from 1. Push only the tag. These tags start no workflow.
3. From a clean checkout of that tag, run `node scripts/sign-plugins.js /path/to/out /path/to/update-ed25519.pem`. It refuses app changes, bundles the committed `plugins/` tree and signs its SHA-256 with the release key.
4. Publish `Storybench-plugins.json` and `Storybench-plugins.json.gz` with `gh release create plugins-vA.B.C.N --latest=false`. Keep app installers as the latest release. Download both files and compare them with the export.

The next app release bundles the same plugins and supersedes every plugin release of the earlier version.
