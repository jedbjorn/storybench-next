# Desktop installation

Storybench Next is a private source install for macOS and Arch Linux. The desktop launcher runs a local server and opens your default browser. Drafts stay on disk. Agents start their own stdio processes, so you can quit the desktop app and leave a handoff running.

## First install

Use a regular desktop account with access to the private repository. You need Git, authenticated GitHub CLI for the clone below, and network access to the package registries. On macOS, install Homebrew first if using `--deps`. Have a Chromium-family browser available for marked slide captures and presentation tooling. The Mac app looks for Chrome, Chromium, Brave or Edge under Applications and ~/Applications. Set `CHROMIUM` to an absolute executable when launching from Terminal to override detection.

```sh
gh repo clone jedbjorn/storybench-next
cd storybench-next
./install.sh --deps --plugins
```

* `--deps` lets Homebrew install or upgrade packages on macOS. On an up-to-date Arch system it invokes `sudo pacman -S --needed` for dependencies. The app itself installs in your home directory. Omit the flag if your machine already has the tools or your employer manages them.
* `--plugins` uses your existing trusted `~/Repos/ai-plugins` checkout, including local edits. When absent, it clones [the tested revision](https://github.com/jedbjorn/ai-plugins/commit/6231acae566ab782a92ac4f11677bcece53772ca) there. It runs both local dependency checks. Leave it off for a standalone workspace. The sample and manual work do not need the pipelines.
* `--no-open` finishes installation without starting the app. Use `./install.sh --verify` to check the installed launcher and CLI.

The app needs Node.js 24+, npm, FFmpeg with ffprobe, Poppler and a local filesystem with SQLite locking and hard links. On Arch include xdg-utils, python-gobject and a StatusNotifierItem host for the tray, plus libnotify for startup warnings. KDE has tray support. On GNOME use an AppIndicator extension or the application menu actions. Both plugin checks cover Python, Pillow and media dependencies. Optional website downloads, transcription models, provider accounts and Canva remain separate.

### macOS

Open **Storybench Next** in **Finder → Home → Applications**. Drag it to the Dock if useful. The installer uses the system AppleScript compiler, AppKit and a local ad hoc signature. There is no Apple Developer ID or notarized download in this alpha. Use a work Mac only where local builds are allowed.

In the menu bar, **Open Storybench** returns to the workspace, **Show Library in Finder** opens the actual files and **Quit Storybench** stops the server the app launched. A server you started in Terminal stays under your control. This build has been exercised on an Apple Silicon macOS 26.6.2 VM. Intel Homebrew paths are supported in code and covered by path-selection tests, with no Intel hardware run yet.

![The installed Mac app reviewing the second stage of the sample deck with Command-Enter feedback](mac-review.png)

The Mac adapter generates a copy of the two pipelines under `~/.local/share/storybench-next/ai-plugins/plugins/macos`. It adapts browser discovery, font paths and agent setup while preserving the deck runtime. This is a local MCP integration. It does not publish or install a new marketplace plugin. Keep custom edits in your source checkout or your production. Re-preparing replaces the marked generated folder. For a different trusted source, run this from the Storybench checkout and restart Storybench and the client.

```sh
node scripts/prepare-macos-plugins.js "/path/to/ai-plugins"
```

For manual pipeline checks use the same Python as the installer.

```sh
export PATH="$(brew --prefix python@3.14)/libexec/bin:$(brew --prefix)/bin:$PATH"
P="$HOME/.local/share/storybench-next/ai-plugins/plugins/macos"
python3 "$P/video-pipeline/tools/channel.py" check
python3 "$P/presentation-pipeline/tools/deck.py" check --deep
```

### Arch Linux

Open **Storybench Next** in Applications. The tray provides **Open Storybench**, **Show Library** and **Quit**. If the desktop does not show a tray, use the app entry’s secondary actions or run `node ~/.local/share/storybench-next/current/scripts/linux/desktop.js quit`. The user desktop entry is under `$XDG_DATA_HOME/applications`, defaulting to `~/.local/share/applications`.

## Working with a library

The desktop default is `~/Storybench`. Closing the browser tab leaves the desktop app running. Reopening the app uses the same server. To use a separate work library while your personal one is running, choose another port in Terminal.

```sh
~/.local/bin/storybench-next --open --root "$HOME/Work Storybench" --port 4717
```

Open **Connect agents** in the correct library. Copy a command for Codex, Claude Code or OpenCode, or use the JSON with a desktop client that supports local stdio MCP. Check the root with `workspace_overview`. Each example uses the name `storybench`. Choose a distinct client profile or registration name to keep two libraries available. See [agent setup](agents.md).

## Updates and removal

Quit the app and stop active work before switching releases. In your trusted Storybench checkout, update the source, then rerun the installer with your original options. Existing agent registrations use a stable path under `~/.local/bin`. Restart agent sessions to pick up the new version. Existing plugin checkouts remain under your control.

```sh
git pull --ff-only
./install.sh --plugins
```

Run `./install.sh --uninstall` from the checkout to remove the app, launcher and managed releases. If the checkout is gone, use the installed `~/.local/share/storybench-next/current/scripts/install-macos.sh --uninstall` or `install-arch.sh --uninstall`. Creative libraries, plugin checkouts and prepared copies, system dependencies, user-added skills and client registrations stay in place. Remove stale registrations in the client. Back up the entire library including hidden files before moving it.

## Release roadmap

The private alpha uses manual updates. There is no background update check yet.

1. Publish versioned, signed artifacts and a signed manifest with version, platform, architecture, digest and release notes. Keep private builds behind authenticated access. Check from the app without transmitting library data.
2. Show availability in the workspace and tray, offer **Update now** and **Later**, and let users check manually. Verify signatures and digests before activating the staged build. Defer restarts during writes and exports, preserve libraries and agent paths, and roll back if startup fails.
3. Exercise upgrades from the previous release, offline use, interrupted downloads, bad signatures, recovery and uninstall on each platform. Provide a notarized Mac distribution for managed environments and a signed Windows EXE with Start menu launch and notification-area controls. Validate Windows plugin selection and path handling on Windows before claiming support.
