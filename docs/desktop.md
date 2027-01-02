# Desktop installation

Storybench Next 4.0.0 runs a Rust service on your computer and opens the workspace in your browser. Use the [Windows installer](#windows-x64), the [macOS disk image](#macos) or a [local Arch Linux build](#arch-linux). Packaged apps include the native executable and browser assets. Rust, Node.js and npm are build tools for source checkouts.

The default library is `~/Storybench` on macOS and Linux and `%USERPROFILE%\Storybench` on Windows. The desktop always starts locally. [Optional Tailscale access](#share-over-tailscale) uses separate server and client commands.

## Windows x64

1. Find `Storybench-Setup-x64.exe` for the version you want in [Releases](https://github.com/jedbjorn/storybench-next/releases). Under **Properties → Digital Signatures**, check **AnJ Arch-Tech LLC**. The release includes a SHA-256 checksum.
2. Run Setup with your normal Windows account. Leave **Download FFmpeg and Poppler** selected for video frames and PDF review. Setup fetches 156 MB from the upstream projects on GitHub and checks both digests. For an offline install or a blocked download, clear this option. For video and slide creation, select **Install production tools for agents** too. It adds Python, graphics and OCR tools and [local Whisper](agents.md#local-transcription), including a model download of about 1.6 GB. You can rerun Setup later to add the tools.
3. Open **Storybench Next** from Start. Choose **Try sample deck → Create sample**. Use **Rehearse** and press **N** to see speaker notes. Keep Edge, Chrome or Brave installed for slide captures.
4. When ready, [connect your signed-in coding CLI](agents.md#windows-production-tools). Production setup logs are under `media\production\setup.log` in the installation folder. The sample and manual review work without those clients.

Use the notification area (including hidden icons) to reopen Storybench, show your library or quit. Setup installs per user under `%LOCALAPPDATA%\Programs\Storybench Next`. Keep your creative files outside that directory.

**Update or remove.** Finish exports, quit from the tray and close external Storybench sessions. Run Setup to update or repair. To remove the app, uninstall **Storybench Next** under **Settings → Apps**. Your library, chat history and external agent settings remain. Remove unwanted registrations in the client.

### Windows command line

The tray launcher is `Storybench.exe`. Use the console executable in `app` for a foreground session, MCP or other CLI commands. Run this from PowerShell to open a second library on its own port.

```powershell
$app = "$env:LOCALAPPDATA\Programs\Storybench Next"
& "$app\app\storybench.exe" serve --open --root "$env:USERPROFILE\Work Storybench" --port 4719
```

## macOS

The 4.0.0 disk image is named `Storybench-macOS.dmg`. The official release target is a universal app for Apple silicon and Intel, signed with Developer ID and notarized. For a fresh install, open the image from [Releases](https://github.com/jedbjorn/storybench-next/releases), drag **Storybench Next.app** to Applications or `~/Applications`, then eject the image. Open Storybench Next from Finder or Spotlight. If you already have the managed CLI at `~/.local/bin/storybench-next`, follow the [managed update steps](#updates-and-removal-on-macos-or-arch) before replacing the app.

In the menu bar, **Open Storybench** returns to the workspace, **Show Library in Finder** opens the actual files and **Quit Storybench** stops the server the app launched. A server you started in Terminal stays under your control.

![The Mac app reviewing the second stage of the sample deck with Command-Enter feedback](mac-review.png)

The bundled command line is inside the app. Set `app` to the location where you installed it. On a fresh drag install, the optional second command adopts that copy and installs the stable CLI at `~/.local/bin/storybench-next`.

```sh
app="/Applications/Storybench Next.app"
"$app/Contents/MacOS/storybench" help
bash "$app/Contents/Resources/scripts/install-macos.sh" --install-app "$app"
```

For video frames and PDF review, install FFmpeg and Poppler. Install a Chromium-family browser for marked slide captures. The Mac app looks for Chrome, Chromium, Brave and Edge in Applications and `~/Applications`. Set `CHROMIUM` to an absolute executable when launching from Terminal to override detection. See the [macOS guide](macos-release.md) for the optional Homebrew production dependencies and the native `production-tools` command.

## Arch Linux

Build `Storybench-Linux-x64.tar.gz` locally on an x64 Linux system with Bash, Python 3, a Rust toolchain with Cargo, and Node.js 24+ with npm. From the repository root, give the package script an output directory.

```sh
scripts/linux/package.sh "$PWD/dist/linux"
```

Extract the archive into a fresh directory. From that directory, run `bash install.sh`. The prebuilt installer uses Bash, Python 3, FFmpeg with ffprobe, Poppler and xdg-utils. Use `bash install.sh --deps` on up-to-date Arch to install the system packages. Add `--plugins` for video and slide production and the local Whisper model. Use `bash install.sh --no-open` to install without starting the app and `bash install.sh --verify` to check the installation.

Open **Storybench Next** in Applications. The tray provides **Open Storybench**, **Show Library** and **Quit**. It uses python-gobject and a StatusNotifierItem host. KDE has tray support. On GNOME, use an AppIndicator extension or the application menu actions. Install libnotify for startup warnings. The desktop entry is under `${XDG_DATA_HOME:-$HOME/.local/share}/applications`. Run the following to invoke **Quit** from a terminal.

```sh
/usr/bin/python3 -IB "$HOME/.local/share/storybench-next/current/scripts/linux/desktop.py" quit
```

## macOS or Arch Linux

To build and install from source, use a regular desktop account. Install Git, a Rust toolchain that builds the locked edition 2024 workspace and Node.js 24+ with npm. On macOS, install the Xcode Command Line Tools and have Homebrew available if you use `--deps`. Use a local filesystem with SQLite locking and hard links for the library.

```sh
git clone https://github.com/jedbjorn/storybench-next.git
cd storybench-next
bash install.sh --deps --plugins
```

- `--deps` installs dependencies with Homebrew or Arch pacman. Omit it if you already have the tools or your employer manages them. For video editing, use FFmpeg with ffprobe, the `fd` protocol and the `scale` filter's `reset_sar` option.
- `--plugins` checks the [bundled plugins](native-plugins.md) and prepares [local Whisper](agents.md#local-transcription), including the default model download of about 1.6 GB. Leave it off for manual review and the sample. Coding CLI registration is separate.
- `--no-open` installs without launching. Run `bash install.sh --verify` to check the launcher and CLI.

The installer adds the desktop entry and `~/.local/bin/storybench-next`. On macOS it installs a locally signed AppKit app in `/Applications` when writable or in `~/Applications`. It prints the installed location.

## Working with a library

The desktop listens at [127.0.0.1:4716](http://127.0.0.1:4716/) by default. Closing the browser tab leaves the desktop app running. Reopening the app uses the server for the same library. If the tab does not open, check the tray or menu and visit that address after startup. If the port belongs to another service or library, quit that session or choose a separate port. Anyone with local access to Storybench's port can read and modify the workspace.

On a managed Unix installation, use the following command to open a separate work library. For a macOS drag install, use the bundled `Contents/MacOS/storybench` executable in place of the managed command. Press Ctrl+C to stop a foreground server.

```sh
~/.local/bin/storybench-next serve --open --root "$HOME/Work Storybench" --port 4719
```

Run `storybench help` using your installed executable to see the CLI. `probe --root DIRECTORY --port PORT` prints `start` for a free port, `open` for the same library and exits with an error on a conflict. Desktop launchers use it to start or reuse a local server.

Open **Connect agents** in the correct library. Copy a command for Codex, Claude Code or OpenCode, or use the JSON with a desktop client that supports local stdio MCP. Check the root with `workspace_overview`. Each example uses the name `storybench`. Choose a distinct client profile or registration name to keep two libraries available. [Agent setup](agents.md)

For in-app chats, choose **Balanced**, **Eco** or **Quality** beside the composer. Click the model to change it for one conversation. Use **Edit presets** to change the default choices for Main chat and workers. The selection applies across libraries for this desktop account. **Allow all** is the default for agent tool permissions. [Delegation settings](agents.md#choose-who-does-the-work) · [Tool permissions](agents.md#tool-permissions)

## Share over Tailscale

On the computer that holds the library, use the native CLI to run `storybench server`. On another trusted desktop in the same tailnet, run `storybench client` or `storybench client NAME`. Use `tag:sb-server` for the host, `tag:sb-client` for the desktop and the documented grant for TCP 4717. The client opens a browser on loopback port 4718 by default. Files, agents and production tools stay on the server. Tagged clients have the same access as the server desktop, including its existing tool settings. [Tailscale setup and device roles](tailscale.md)

## Updates and removal on macOS or Arch

For a manual update, finish active work, close external Storybench sessions and quit the app.

- **Managed macOS install.** Use **Updates → Update now** when offered. For a manual update, open the new `Storybench-macOS.dmg` and leave the installed Finder copy in place. In Terminal, run the helper from the mounted app. Adjust `app` if Finder shows a different mounted volume name. Eject the image after the helper reports success, then reopen the installed app from Finder. The helper replaces the Finder copy and switches the managed CLI together.

  ```sh
  app="/Volumes/Storybench Next/Storybench Next.app"
  /bin/bash "$app/Contents/Resources/scripts/install-macos.sh" --install-app "$app"
  ```

- **Unmanaged macOS drag install.** Drag the new app to the same Applications folder and replace the old copy. Eject the image and reopen the installed app.
- **Arch Linux.** Extract the newer `Storybench-Linux-x64.tar.gz` into an empty folder and run `bash install.sh` there with your original options.
- **Source install.** Update your trusted checkout and rerun the installer.

Updates leave your library in place. Move data between installations manually. For external agents, check [3.19.0 MCP registrations](#update-3190-mcp-registrations), then restart the client.

### Update 3.19.0 MCP registrations

After upgrading a managed Arch installation from 3.19.0, edit each saved Storybench MCP entry that runs Node with `~/.local/bin/storybench-next` as its first argument. Keep the existing registration name and client scope.

1. Set the command to the absolute path of `~/.local/bin/storybench-next`, with `~` expanded to your home directory.
2. Remove the first argument, which was the Storybench script path. Keep `mcp`, `--root`, the library path, any `--project` or `--surface` arguments, and all existing environment variables. If the client stores a command array, replace its initial Node and script entries with the single native launcher path.
3. Restart the client and ask it to call `workspace_overview`. Check the returned root against the library you selected.

For example, the edited command and arguments run as follows in a shell.

```sh
"$HOME/.local/bin/storybench-next" mcp --root "$HOME/Work Storybench"
```

On a managed Mac, entries that already invoke the stable launcher directly carry over. If a custom Unix entry invokes Node with an old `bin/storybench.js` path, use the same edit with the native command shown in the upgraded library's **Connect agents → MCP setup** panel. See [agent setup](agents.md#one-time-setup) for client-specific registration commands.

### Remove Storybench

For an unmanaged Mac install, quit and move **Storybench Next.app** to Trash. For a managed Mac or Arch install, run `bash install.sh --uninstall` from the checkout or extracted archive. If you no longer have it, run the installed helper for your platform.

| Platform   | Installed uninstall command                                                              |
| ---------- | ---------------------------------------------------------------------------------------- |
| macOS      | `bash "$HOME/.local/share/storybench-next/current/scripts/install-macos.sh" --uninstall` |
| Arch Linux | `bash "$HOME/.local/share/storybench-next/current/scripts/install-arch.sh" --uninstall`  |

Managed uninstall removes the app, launcher and managed releases. Creative libraries, plugin checkouts and prepared copies, system dependencies, user-added skills and client registrations stay in place. Remove stale registrations in the client.

## In-app updates

Open **Updates** in the sidebar. Storybench checks public GitHub releases when you ask. Stable installations offer stable releases only. The check sends no library path, chat history or project files. You can read release notes, choose **Later** or choose **Update now**.

Save your work, let exports finish and close external agents using Storybench. The server blocks installation during active in-app chat, uploads and ZIP exports. It cannot see work in another process. Keep a backup of your library.

- **Windows** checks the release signature, file digest and timestamped **AnJ Arch-Tech LLC** publisher before closing the tray and opening Setup. Finish the wizard and reopen the app. If you cancel, reopen your existing installation.
- **macOS and Arch Linux** check the signed update manifest and the digest of the platform asset (`Storybench-macOS.dmg` or `Storybench-Linux-x64.tar.gz`) before staging the update. Quit and reopen Storybench from Applications to switch. Refresh old tabs. Your Git checkout and library stay in place.
- **Development checkouts and standalone Windows CLI sessions** show release links. Update these manually using the instructions above.

**Updating from 3.19.0.** On a managed Mac or Arch x64 installation, **Update now** uses the signed source archive to download and verify the matching prebuilt native package. Quit and reopen Storybench after installation, then check your [MCP registrations](#update-3190-mcp-registrations). On Windows, use the signed Setup as usual.

If you see **Read release notes** without **Update now**, follow that link and use the [manual update steps](#updates-and-removal-on-macos-or-arch). If your platform package is missing, wait for a release that includes it or follow the [source build instructions](#macos-or-arch-linux).

When you reopen the updated app, it refreshes [installed Storybench plugins](native-plugins.md#plugin-updates-between-releases) in your connected clients automatically.

If the check fails, retry when GitHub is reachable. If verification fails, keep your current version and check the published release. A failed transfer leaves the existing app in place. To recover after an installation problem, reinstall a known good release and reopen your library. Moving a library between installations is manual. [What to keep with a library](storage.md)
