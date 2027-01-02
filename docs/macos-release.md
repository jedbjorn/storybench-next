# Storybench Next for macOS

The 4.0.0 download is `Storybench-macOS.dmg`. It contains a universal **Storybench Next.app** for Apple silicon and Intel and an Applications shortcut. macOS uses the signature on the app to verify its Developer ID and notarization. For a fresh install, drag the app into Applications or `~/Applications`, eject the disk image, then open Storybench Next from Finder or Spotlight. To update an unmanaged drag install, quit the app and drag the new copy into the same Applications folder. If your installation provides `~/.local/bin/storybench-next`, follow the [managed upgrade steps](#upgrade-a-managed-installation) with the existing app still in place.

The menu bar offers **Open Storybench**, **Show Library in Finder**, and **Quit Storybench**. Open reuses a server for the same library. Quit stops the server started from the menu. The default library is `~/Storybench`.

The app and CLI run with the bundled Rust executable. FFmpeg and Poppler provide optional video and PDF review tools. The included production plugins can use the existing Homebrew Python, Chromium and agent tools. From Terminal, set the path to your copy of the app to run the CLI or manage the installation.

```bash
app="/Applications/Storybench Next.app"
"$app/Contents/MacOS/storybench" help

# Optional on a fresh drag install. Install the stable CLI.
bash "$app/Contents/Resources/scripts/install-macos.sh" --install-app "$app"

# Optional dependencies for media reviews and video and slide production.
brew install ffmpeg poppler python@3.14 pillow librsvg imagemagick fontconfig tesseract uv
export PATH="$(brew --prefix python@3.14)/libexec/bin:$(brew --prefix)/bin:$PATH"
"$app/Contents/MacOS/storybench" production-tools
```

## Upgrade a managed installation

Choose **Updates → Update now** when offered, then follow the quit and reopen instructions. For a manual upgrade from 3.19.0, finish active work, close external Storybench sessions and quit the app. Open the new disk image and leave the existing Finder copy in Applications. It identifies the managed installation. In Terminal, run the installer from the mounted app. Adjust `app` if Finder shows a different mounted volume name.

```bash
app="/Volumes/Storybench Next/Storybench Next.app"
/bin/bash "$app/Contents/Resources/scripts/install-macos.sh" --install-app "$app"
```

After the helper reports success, eject the image and reopen the installed app. The helper replaces the Finder copy and switches the CLI at `~/.local/bin/storybench-next` to 4.0.0. Restart clients that already invoke that launcher directly. For clients that run Node with an old Storybench script path, [update the saved MCP entry](desktop.md#update-3190-mcp-registrations). The library stays in place. Move data between installations manually.

## Remove Storybench

For an unmanaged drag install, quit Storybench and move the application to Trash to remove it. For a managed install, quit Storybench and run the installed helper. Both paths preserve the library and agent settings.

```bash
bash "$HOME/.local/share/storybench-next/current/scripts/install-macos.sh" --uninstall
```

## Install from source

On the build Mac use Xcode Command Line Tools, a Rust toolchain supporting edition 2024 and the locked workspace dependencies, and Node.js 24 or later with npm. Use `--deps` to install build and review packages through Homebrew. Add `--plugins` to prepare the existing production tools and local Whisper model. Quit the desktop app before replacing the source install.

```bash
bash install.sh --no-open
bash install.sh --verify
open "$HOME/Applications/Storybench Next.app" # Use the location printed by the installer.
bash install.sh --uninstall
```

The source build uses a local ad hoc signature and installs a real app in Applications where writable, with `~/Applications` as a fallback. Re-run the installer from a trusted updated source checkout to upgrade by hand. The managed CLI and launcher continue to use a versioned release under `~/.local/share/storybench-next/current`.

## Build the unsigned release input

Use a trusted checkout of the exact 4.0.0 release revision in the build account. Both Apple Rust targets, the Xcode SDK and locked Cargo/npm dependencies are required. The packaging script uses Apple Clang and AppKit for the menu, Apple icon utilities, and Node at build time for browser assets and icons. Set `CARGO_NET_OFFLINE=true` when the required crates are already cached.

```bash
mkdir -p "$HOME/.cache/storybench-next"
work=$(mktemp -d "$HOME/.cache/storybench-next/macos-4.0.0.XXXXXXXX")
export CARGO_TARGET_DIR="$work/cargo"
export MACOSX_DEPLOYMENT_TARGET=11.0
git rev-parse HEAD > "$work/source-revision.txt"

rustup target add aarch64-apple-darwin x86_64-apple-darwin
npm ci --prefer-offline --omit=dev --ignore-scripts --no-audit --no-fund
cargo build --locked --release --bin storybench --target aarch64-apple-darwin
cargo build --locked --release --bin storybench --target x86_64-apple-darwin
lipo -create \
  "$CARGO_TARGET_DIR/aarch64-apple-darwin/release/storybench" \
  "$CARGO_TARGET_DIR/x86_64-apple-darwin/release/storybench" \
  -output "$work/storybench"

scripts/macos/build-app.sh --binary "$work/storybench" --output "$work/unsigned"
ditto -c -k --keepParent "$work/unsigned/Storybench Next.app" "$work/Storybench-4.0.0-unsigned.zip"
(cd "$work" && shasum -a 256 Storybench-4.0.0-unsigned.zip > Storybench-4.0.0-unsigned.zip.sha256)
```

`Contents/MacOS/StorybenchMenu` is the menu shell declared by `CFBundleExecutable`. `Contents/MacOS/storybench` is the native CLI. The two filenames are distinct on case-insensitive macOS volumes. `Contents/Resources` contains the web UI, sample projects, creative plugins, package metadata, browser libraries and macOS installer helper. Pass the unsigned ZIP, its digest, and the source revision to the release coordinator under the existing signing-station procedure.

## Sign and notarize

Use a macOS signing environment with a Developer ID Application identity and a configured notarization Keychain profile. Run reviewed copies of the release helpers. Xcode must provide `notarytool` and `stapler`, and the Mac must be able to reach Apple's timestamp and notary services.

```bash
xcodebuild -version
xcrun --find notarytool
xcrun --find stapler
security find-identity -v -p codesigning

# Enter the values in Bash on the signing Mac.
IFS= read -r -p 'Developer ID Application identity > ' STORYBENCH_MACOS_SIGNING_IDENTITY
IFS= read -r -p 'Notary Keychain profile > ' STORYBENCH_MACOS_NOTARY_PROFILE
IFS= read -r -p 'Expected Apple Team ID > ' STORYBENCH_MACOS_TEAM_ID
xcrun notarytool history --keychain-profile "$STORYBENCH_MACOS_NOTARY_PROFILE" --output-format plist >/dev/null

# From the input directory, compare the digest with the release record first.
shasum -a 256 -c Storybench-4.0.0-unsigned.zip.sha256
mkdir -p unsigned
ditto -x -k Storybench-4.0.0-unsigned.zip unsigned
/bin/bash /path/to/reviewed/scripts/macos/sign-release.sh \
  "$PWD/unsigned/Storybench Next.app" "$PWD/signed" \
  "$STORYBENCH_MACOS_SIGNING_IDENTITY" "$STORYBENCH_MACOS_NOTARY_PROFILE" "$STORYBENCH_MACOS_TEAM_ID"
```

The signing helper signs the CLI as `dev.storybench.next.cli`, signs the enclosing app as `dev.storybench.next`, and verifies both. Both signatures use hardened runtime and a secure timestamp. It sends a ZIP of the signed app to Apple, saves the acceptance record and log, and staples the app. It then builds a compressed read-only DMG containing that app and the Applications shortcut, signs the image as `dev.storybench.next.dmg` with a secure timestamp, and notarizes and staples the image. Review both Apple logs under `signed/notary-record.*`. The output digest in `signed/Storybench-macOS.dmg.sha256` covers the final stapled bytes. [Apple distribution and container signing](https://developer.apple.com/documentation/xcode/packaging-mac-software-for-distribution), [Apple notarization workflow](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution).

## Verify the download from a separate Mac login

Use the downloaded candidate. The verifier checks the digest, Developer ID requirements, both slices, timestamps, hardened runtime, tickets and Gatekeeper assessment. It also checks the mounted app and Applications shortcut. Save the detached evidence with the release records.

```bash
set -o pipefail
# Enter the expected values from the release record in Bash.
IFS= read -r -p 'Expected Apple Team ID > ' STORYBENCH_MACOS_TEAM_ID
IFS= read -r -p 'Expected DMG SHA-256 > ' STORYBENCH_MACOS_SHA256
/bin/bash scripts/macos/verify-release.sh /path/to/Storybench-macOS.dmg \
  "$STORYBENCH_MACOS_TEAM_ID" "$STORYBENCH_MACOS_SHA256" | tee Storybench-macOS.dmg.verification.txt
```

Run the app tests from a disposable test account. To run just the 3.19.0 manual upgrade regression on a Mac, use the following command from the repo root with Node.js 24+ and the locked npm dependencies installed. The test lays out a managed 3.19.0 fixture under a disposable home and invokes the 4.0.0 installer at a fixture volume path containing spaces. It checks the Finder copy, managed CLI and library after the upgrade. It uses fixture platform tools and requires no signing identity or downloaded image.

```bash
node --test --test-name-pattern='manually upgrades managed 3\.19\.0' test/macos-launcher.test.js
```

The full suite also checks payload structure, source installation, managed update rollback and removal, and drag staging. On macOS it builds a bundle with real Mach-O executables and checks that the menu shell and CLI are separate files with both Apple silicon and Intel slices. The second command below verifies the signed artifact, installs it under a disposable home, checks the packaged server and CLI, and removes the app. For a signed-to-signed rehearsal, set `STORYBENCH_TEST_MACOS_PREVIOUS_DMG` to a verified older package containing the managed app installer before running the second command.

```bash
node --test test/macos-launcher.test.js
STORYBENCH_TEST_MACOS_DMG=/path/to/Storybench-macOS.dmg \
  STORYBENCH_TEST_MACOS_TEAM="$STORYBENCH_MACOS_TEAM_ID" \
  STORYBENCH_TEST_MACOS_SHA256="$STORYBENCH_MACOS_SHA256" \
  node --test test/macos-launcher.test.js
```

From Finder in a clean account, open the downloaded DMG while Gatekeeper is active. Drag the app to Applications on a case-insensitive APFS volume and eject the image. Open Storybench, check that the workspace opens, then use the tray to reopen it, show its library and quit. Exercise both an owned server and a matching Terminal server. Verify that quitting the menu leaves the Terminal server running. Test a genuine downloaded in-app update, quit and reopen, and check that a disposable project and the configured CLI still open. For a 3.19.0 manual rehearsal, start with a separate disposable managed 3.19.0 installation and follow the [mounted-image procedure](#upgrade-a-managed-installation) using the final DMG. Check that the installer reports 4.0.0, the managed CLI and Finder app both open the existing disposable library, and `workspace_overview` returns the expected root from a client configured with the stable launcher. Exercise native Apple silicon and Intel when validating the universal release. Record the OS, architecture, digest and outcomes with the detached verification evidence. Remove the trial apps, libraries, mounted images and build intermediates after recording the results.

The signed update manifest uses the asset name `Storybench-macOS.dmg` and the final post-staple digest. Include the verified DMG with the platform artifacts in the existing [release manifest workflow](../scripts/sign-update.js). Retain the artifact verification file with the notarization logs, source revision and install test results.
