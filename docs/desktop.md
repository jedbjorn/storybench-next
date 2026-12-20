# Desktop installation

Choose the [Windows installer](#windows-x64) or [install from source on macOS or Arch Linux](#macos-or-arch-linux). The desktop launcher runs a local server and opens your default browser. Drafts stay on disk. Agents start their own stdio processes, so you can quit the desktop app and leave a handoff running.

## Windows x64

1. Download the [Storybench installer](https://github.com/jedbjorn/storybench-next/releases/latest/download/Storybench-Setup-x64.exe). Under **Properties → Digital Signatures**, check **AnJ Arch-Tech LLC**. The [release](https://github.com/jedbjorn/storybench-next/releases/latest) includes a SHA-256 checksum.
2. Run setup with your normal Windows account. It includes a private Node runtime and both Storybench plugins. Leave **Download FFmpeg and Poppler** selected for video frames and PDF review. Setup fetches 156 MB from the upstream projects on GitHub and checks both digests. For an offline install or a blocked download, clear this option. For video and slide creation, select **Install production tools for agents** too. It adds Python, graphics and OCR tools and [local Whisper](agents.md#local-transcription), including a model download of about 1.6 GB. You can rerun setup later to add the tools.
3. Open **Storybench Next** from Start. Try **Try sample deck → Create sample**. Use **Rehearse** and press **N** to see speaker notes. Storybench opens your default browser. Keep Edge, Chrome or Brave installed for slide captures.
4. When ready, [connect your signed-in coding CLI](agents.md#windows-production-tools). Check any production setup error in `media/production/setup.log` inside the installation folder. The sample and manual review work without those clients.

Use the notification area (including hidden icons) to reopen Storybench, show your library or quit. Closing the tab leaves the server running. Your library defaults to `%USERPROFILE%\Storybench`. The app lives under `%LOCALAPPDATA%\Programs\Storybench Next`. Keep your creative files outside the app directory.

**Update or remove.** Finish any exports, quit from the tray and close external Storybench sessions. Run the new installer to update or repair. To remove the app, uninstall **Storybench Next** under **Settings → Apps**. Your library, chat history and external agent settings remain. Remove unwanted registrations in the client.

**If the tab doesn’t open**, check the tray and visit [the local workspace](http://127.0.0.1:4716/) after Storybench starts. If port 4716 is already in use, close the other Storybench session or start a separate one from PowerShell. Press Ctrl+C to stop the session you started.

```powershell
$app = "$env:LOCALAPPDATA\Programs\Storybench Next"
& "$app\runtime\node.exe" "$app\app\bin\storybench.js" --open --root "$HOME\Work Storybench" --port 4717
```

## macOS or Arch Linux

Use a regular desktop account. You need Git and network access to GitHub and the package registries. You can clone the public repository without signing in. On macOS, install Homebrew first if using `--deps`. Have a Chromium-family browser available for marked slide captures and presentation tooling. The Mac app looks for Chrome, Chromium, Brave or Edge under Applications and ~/Applications. Set `CHROMIUM` to an absolute executable when launching from Terminal to override detection.

```sh
git clone https://github.com/jedbjorn/storybench-next.git
cd storybench-next
./install.sh --deps --plugins
```

* `--deps` lets Homebrew install or upgrade packages on macOS. On an up-to-date Arch system it invokes `sudo pacman -S --needed` for dependencies. The runtime stays in your home directory. Omit the flag if your machine already has the tools or your employer manages them.
* `--plugins` checks the [bundled plugins](native-plugins.md) and prepares [local Whisper](agents.md#local-transcription), including the default model download of about 1.6 GB. Leave it off for manual review and the sample. Terminal client registration is separate.
* `--no-open` finishes installation without starting the app. Use `./install.sh --verify` to check the installed launcher and CLI.

The app needs Node.js 24+, npm, FFmpeg with ffprobe (including the `fd` protocol and the `scale` filter’s `reset_sar` option for video editing), Poppler and a local filesystem with SQLite locking and hard links. On Arch include xdg-utils, python-gobject and a StatusNotifierItem host for the tray, plus libnotify for startup warnings. KDE has tray support. On GNOME use an AppIndicator extension or the application menu actions. Both plugin checks cover Python, Pillow and media dependencies. Website downloads, additional speech models, provider accounts and Canva remain separate.

### macOS

Open **Storybench Next** from **Finder → Applications** or Spotlight. Setup installs a real app in `/Applications` on a writable Mac, with `~/Applications` as a fallback. It prints the installed location. No dragging or administrator password is needed for the app. An upgrade replaces the old managed shortcut, preserves unrelated apps and stops if the managed copy was modified. The installer uses the system AppleScript compiler, AppKit and a local ad hoc signature. This release has no Apple Developer ID or notarized download. Use a work Mac only where local builds are allowed.

In the menu bar, **Open Storybench** returns to the workspace, **Show Library in Finder** opens the actual files and **Quit Storybench** stops the server the app launched. A server you started in Terminal stays under your control. This build has been exercised on an Apple Silicon macOS 26.6.2 VM. Intel Homebrew paths are supported in code and covered by path-selection tests, with no Intel hardware run yet.

![The installed Mac app reviewing the second stage of the sample deck with Command-Enter feedback](mac-review.png)

Each release includes the Storybench video and slide tools, templates and step guides. The app supplies the Homebrew search path to workers.

For manual pipeline checks use the same Python as the installer.

```sh
export PATH="$(brew --prefix python@3.14)/libexec/bin:$(brew --prefix)/bin:$PATH"
P="$HOME/.local/share/storybench-next/current/plugins"
python3 "$P/storybench-video/tools/channel.py" check --deep
python3 "$P/storybench-slides/tools/deck.py" check --deep
```

### Arch Linux

Open **Storybench Next** in Applications. The tray provides **Open Storybench**, **Show Library** and **Quit**. If the desktop does not show a tray, use the app entry’s secondary actions or run `node ~/.local/share/storybench-next/current/scripts/linux/desktop.js quit`. The user desktop entry is under `$XDG_DATA_HOME/applications`, defaulting to `~/.local/share/applications`.

## Working with a library

The desktop default is `~/Storybench`. Closing the browser tab leaves the desktop app running. Reopening the app uses the same server. To use a separate work library while your personal one is running, choose another port in Terminal.

```sh
~/.local/bin/storybench-next --open --root "$HOME/Work Storybench" --port 4717
```

Open **Connect agents** in the correct library. Copy a command for Codex, Claude Code or OpenCode, or use the JSON with a desktop client that supports local stdio MCP. Check the root with `workspace_overview`. Each example uses the name `storybench`. Choose a distinct client profile or registration name to keep two libraries available. See [agent setup](agents.md).

For in-app chats, choose **Balanced**, **Eco** or **Quality** beside the composer. Click the model to change it for one conversation. Use **Edit presets** to change the default choices for Main chat and workers. The selection applies across libraries for this desktop account. Upgrading to 3.0 keeps your productions and chat history and starts routing with the new Balanced defaults. [Delegation settings](agents.md#choose-who-does-the-work)

## Updates and removal on macOS or Arch

Quit the app and stop active work before switching releases. In your trusted Storybench checkout, update the source, then rerun the installer with your original options. Existing agent registrations use a stable path under `~/.local/bin`. Restart agent sessions to pick up the new version. Existing plugin checkouts remain under your control.

```sh
git pull --ff-only
./install.sh --plugins
```

Run `./install.sh --uninstall` from the checkout to remove the app, launcher and managed releases. If the checkout is gone, use the installed `~/.local/share/storybench-next/current/scripts/install-macos.sh --uninstall` or `install-arch.sh --uninstall`. Creative libraries, plugin checkouts and prepared copies, system dependencies, user-added skills and client registrations stay in place. Remove stale registrations in the client. Back up the entire library including hidden files before moving it.

## In-app updates

Open **Updates** in the sidebar. Storybench checks public GitHub releases when you ask. Stable installations offer stable releases only. The check sends no library path, chat history or project files. You can read the release notes, choose **Later** or choose **Update now**. An older installation without this menu needs one manual update first.

Save your work, let exports finish and close external agents using Storybench. The server blocks installation during active in-app chat, uploads and ZIP exports. It cannot see work in another process. Keep a backup of your library.

* **Windows** checks the release signature, file digest and timestamped **AnJ Arch-Tech LLC** publisher before closing the tray and opening Setup. Finish the wizard and reopen the app. If you cancel, reopen your existing installation.
* **macOS and Arch Linux** verify the signed manifest and download digest, then build the source release in a new directory using your installed tools and npm. Quit and reopen Storybench from Applications to switch. Refresh old tabs. Your Git checkout and library stay in place.
* **Development checkouts and standalone Windows CLI sessions** show release links. Update these manually using the instructions above.

When you reopen the updated app, it refreshes [installed Storybench plugins](native-plugins.md#plugin-updates-between-releases) in your connected clients automatically.

If the check fails, retry when GitHub is reachable. If verification fails, keep your current version and check the published release. A failed transfer leaves the existing app in place. To recover after an installation problem, reinstall a known good release and reopen your library. There is no automatic rollback.
