# Storybench 4.0.0

[![Unique cloners in the last 14 days](https://img.shields.io/badge/dynamic/json?url=https%3A%2F%2Fraw.githubusercontent.com%2Fjedbjorn%2Fsubfloor%2Fclone-traffic%2Funique-cloners.json&query=%24%5B%27storybench-next%27%5D.unique_cloners_14d&label=unique%20cloners%20%2814d%29&color=blue&style=flat-square)](https://github.com/jedbjorn/subfloor/blob/clone-traffic/unique-cloners.json)
[![Windows installer downloads](https://img.shields.io/github/downloads/jedbjorn/storybench-next/Storybench-Setup-x64.exe?displayAssetName=false&label=installer%20downloads&style=flat-square)](https://github.com/jedbjorn/storybench-next/releases)

Organize videos and slide decks in a project. Give your agent a shared creative brief and shape each production’s story independently. Mark a frame or a slide, ask your coding agent for a change and compare the next draft. Storybench keeps the story, assets, drafts and release files in a folder on your computer.

**[Windows x64 installer](docs/desktop.md#windows-x64)** · [macOS or Arch Linux](#install-on-macos-or-arch-linux) · [Product tour](https://designs-os.com/storybench/) · [Releases and checksums](https://github.com/jedbjorn/storybench-next/releases)

The 4.0.0 desktop app and command line use a native Rust service. Storybench opens in your browser and uses a local library by default. **Balanced** is the default delegation preset. [What’s new and how to move an existing library](docs/4.0.md)

## First five minutes

1. **Install.** On Windows, use `Storybench-Setup-x64.exe` and check that the publisher is **AnJ Arch-Tech LLC**. Leave the review tools selected for video and PDF work. Select **Install production tools for agents** for video and slide creation. Clear the review tools checkbox to install offline. Open **Storybench Next** from Start. On Mac or Arch, see [install options](#install-on-macos-or-arch-linux).
2. **Try the sample.** Choose **Try sample deck → Create sample**. On slide 2, choose **Next stage** to reveal the railway. No login, agent or plugin setup is needed.
3. **Give feedback.** Draw a box on the map and leave a note. If you already use Codex, Claude Code or OpenCode, open **Agent** and ask “Which slide and stage am I looking at?” Your client uses its own account. [Connect an agent](docs/agents.md) when you’re ready.
4. **Present.** Choose **Rehearse**, then press **N** in the audience window for a second window with your notes and timer. Share just the audience window.

**Before sending your first agent message**, check **Agent → Chat settings**. The default **Allow all** lets the agent edit files, run commands and share data without another prompt. Choose **Ask each time** for individual decisions. [How permissions work](docs/agents.md#tool-permissions).

[Installation and troubleshooting](docs/desktop.md) · [Use a dos-arch document](docs/dos-arch.md) · [How files are stored](docs/storage.md) · [Report a problem](https://github.com/jedbjorn/storybench-next/issues/new?template=feedback.md)

![Video review with a rectangle on a specific control and a time range](docs/review.png)

## Install on macOS or Arch Linux

The macOS package is `Storybench-macOS.dmg`. When it is available, open the image and drag **Storybench Next.app** to Applications. On Arch, build `Storybench-Linux-x64.tar.gz` locally, extract it and run `bash install.sh`. The packages include the native executable and browser assets. [macOS installation](docs/desktop.md#macos) · [Local Arch build](docs/desktop.md#arch-linux)

For a source build, use a regular desktop account with Git, Rust and Cargo, and Node.js 24+ with npm. On macOS, install the Xcode Command Line Tools. `--deps` uses Homebrew on macOS or pacman on Arch. [Source build prerequisites](docs/desktop.md#macos-or-arch-linux)

```sh
git clone https://github.com/jedbjorn/storybench-next.git
cd storybench-next
./install.sh --deps --plugins
```

Omit `--deps` if you already have the tools. `--plugins` checks the bundled video and slide tools and prepares local Whisper with a 1.6 GB model download. Leave it off for manual review and the sample. [Local transcription](docs/agents.md#local-transcription)

Open **Storybench Next** from Applications. Use the Mac menu bar or Linux tray to reopen the workspace, show files or quit. The default library is `~/Storybench` and the local address is `http://127.0.0.1:4716`. To open a separate library, run `~/.local/bin/storybench-next serve --root DIRECTORY --port PORT --open` on a managed installation, or use `Contents/MacOS/storybench` inside the Mac app. Closing a browser tab leaves Storybench running. Ctrl+C stops a foreground server. [Working with a library](docs/desktop.md#working-with-a-library)

The ordinary desktop launcher uses loopback. To opt in to sharing with another trusted desktop on your tailnet, run the installed CLI with `server` on the library computer and `client` on the other desktop. The tailnet policy grants access from `tag:sb-client` to `tag:sb-server` on TCP 4717. [Tailscale setup](docs/tailscale.md)

## Share feedback

[Report a bug or suggest an improvement](https://github.com/jedbjorn/storybench-next/issues/new?template=feedback.md). A short description of what you tried and what got in the way is enough. Issues are public. Use the sample production to reproduce a problem if your own project contains confidential material.

## Start a project

[Walk through a video and a companion deck](docs/projects.md)

Choose **New project**, give it a name and start with a video, a slide deck or an empty project. Add an optional **Project brief**. Pick a **Template** for the first production. Expand **Production details** to name it or add notes. Each production has its own template, so one project can hold a hype video, a walkthrough and a deck.

- Use **Project brief** to describe the audience, goals and tone in `PROJECT.md`. This is optional. Your agent reads it across the project.
- Open **Style & memory** to set shared defaults, add references and see what the agent has learned.
- Use **Shared assets** to keep reusable files. **Use in production** copies a file into a video or deck so you can edit it independently.
- In **Story**, edit the shared brief and select a production tile to work on its beats. Tiles show the latest draft, most recently updated production first. Scroll sideways or use the arrows to wrap around. **See all** opens the project list of productions.
- Switch productions under **Videos** and **Decks**. Choose the project name to see its overview and restore archived productions. **All projects** returns to the library. **Continue working** reopens the most recent production and tab.
- Use **Archive production** to hide a video or deck and keep its folder. **Retire production** schedules permanent deletion of that production after **three days**. Cancel from **Project overview → Retired productions → Restore**. Shared files and sibling productions stay in place.
- Open **Project storage** in the project overview to measure shared and production files, including hidden pipeline work. **Find duplicates** compares file contents. On Linux with Btrfs, you can [share disk space between exact copies](docs/storage.md#project-storage) while keeping them independently editable.
- **Project storage → Review pipeline cleanup** lists rebuildable screen text scans, verified render segments, work files of episodes with an approved cut and original recordings whose scanned, audited masked copy has become the master. Deleting selected files is immediate. Masked masters, edits and releases stay in place.
- To delete a whole project, choose **Retire** on its card and confirm. **Projects → Retired → Restore** cancels deletion. After **three days**, automatic cleanup permanently removes the project, every production, local chats and all files in those folders, including pinned files and original media. [What gets deleted](docs/storage.md#retired-projects)

## Keep creative decisions across episodes

Tell the agent “For this series, open with the result.” Choose **Add production** for the next episode. It has its own Story, files, chat and drafts. The project’s creative decisions carry over. Say “for this episode only” to make an exception.

Your agent can also learn from repeated corrections and the reasons you give for a choice. Open **Style & memory → Memory** for the project, or **Style → Decisions** inside a production to see local exceptions too. Entries marked **Learned preference** guide the agent, and your own decisions take priority. Choose **Retire** to stop using a preference. Editing it or restoring it from **Decision history** makes it one of your own decisions. [How creative decisions work](docs/creative-decisions.md)

## Choose the story before making a cut

In **Story**, choose **Long videos**, **Shorts** or **Both formats** beside **Suggest story options**. Plan several episodes and a companion shorts series from the same footage. Compare three plans per format and mix your choices.

Start with footage alone or add notes and beats in **Story**. Ask the video agent to “Pitch three ways to tell this story and stop before cutting.” In **Story → Proposed options**, compare the opening, beats, ending and reasoning. For a deck, choose **Suggest story options** to get alternative outlines from your brief. Ask the coordinator to combine ideas or try another hook. Choose one in the app, edit the resulting Story beats and ask for a cut. [Try the full workflow](docs/arc-proposals.md).

![Comparing two proposals in Story](docs/story-options.png)

Balanced prefers Opus Medium for story options. After your decision, a designer plans the cut, an assembly worker builds it and a reviewer checks the actual output. Precise fixes reuse the timeline and unchanged shots. For [silent footage](docs/video-scout.md), Storybench can sample scenes or make numbered grids locally and ask before sharing frames for proposals.

## Delegate setup and filing

On **Projects**, open **Agent** to create and organize projects. Open a project's overview to work within that project, or open a production to work on just that video or deck. Choose **Attach files** or **Attach folder** and ask the agent to import and organize your selection.

Try “Create a video for each recording and a companion deck for each video. Transcribe the recordings and suggest two outlines per production.” Or ask “Check staged releases in this project. Show me which are unclassified and which still need descriptions.”

[Agent administration and file handling](docs/projects.md#8-delegate-the-filing)

## Talk to your agent beside the draft

Open **Agent** and click the provider or model beside the send button. Under **This chat**, choose a provider, model and effort. A different provider needs a new conversation. Choose **Follow preset** to use the preset again. Workers keep their preset choices.

To compare first cuts and their revisions, start a fresh chat for each approach. When the cut works, choose **Chat usage → Mark acceptable cut** to [save the token count](docs/usage.md).

Switch between **Balanced**, **Eco** and **Quality** beside the message box. **Edit presets** changes the client, model and effort for Main chat and each worker role. One selection applies across all your projects and libraries on this desktop account. [Compare the three presets](docs/agents.md#choose-who-does-the-work).

Storybench starts the client in the production folder and connects the project tools automatically. Your CLI handles sign-in and model execution. The sidebar loads [only the tools required for the task](docs/browser-tools.md). **Connect agents → Plugins** installs the [native plugins](docs/native-plugins.md) for standalone CLI sessions. Main chat prefers **Sol** with Codex or **Sonnet** with Claude Code when available. You can also use OpenCode. [See how the model is chosen](docs/agents.md#models-and-client-updates). Workers use their own client accounts and quota. You can also use an external agent through **Connect agents**, or work without a running agent.

Pause a video and draw a box, select an existing comment or step to a specific slide reveal. The line above the message shows the context that will go with it. Ask “Could this label come in one beat later?” The agent can request just that frame. Open **Chat history** to continue a previous conversation. See [the sidebar guide](docs/agents.md#in-app-chat) for details and permissions.

![A box around Fern Pass on slide 2 and a request in the Codex sidebar to pause before revealing the coast](docs/chat.png)

Storybench [delivers worker results and errors](docs/agents.md#what-happens-while-a-worker-runs) to sidebar chat. If a worker goes quiet for five minutes, you can keep waiting or stop it.

To steer a running turn, press Enter or **Send now**. Choose **Queue message** to hold a follow-up for the next turn. **Stop** pauses unsent messages. Answer questions in the sidebar, inspect worker reports and cancel individual workers. [Live steering and follow-ups](docs/agents.md#steering-follow-ups-questions-and-stop)

![An in-app question beside the selected slide](docs/question.png)

[View the delegation table](docs/delegation.png) · [See the message queue](docs/queue.png)

## Try a live presentation

Select **Projects → Try sample deck → Create sample**. The Tideglass Line is an original three-slide story with nine SVG reveals, editable sources and speaker notes. You can also open the [offline deck](examples/line-atlas/README.md) directly from disk. The sample needs no agent or plugin installation.

![Reviewing the completed route in The Tideglass Line](docs/sample-review.png)

- **Story** lets you add an optional **Visual idea** and **Speaker notes** to any beat. For example, “Draw the railway across the river when I introduce the bridge. Pause before revealing the coast.” Use **Agent brief** to hand your connected agent an editable prompt. The agent reads the actual production through MCP.
- **Review** lets you step between slides and individual diagram stages or clips. Replay a build, draw a box and leave a note. Click a note to return to the same reveal. Your agent can request a marked still of that moment. Capturing deck stills uses a Chromium-family browser. Set `CHROMIUM` to override detection.
- **Rehearse** opens the plugin’s [audience view](docs/sample-present.png). Press **N** in that window to open the synchronized [presenter view](docs/sample-notes.png) with notes, timer and controls. Share only the audience window. Use Up and Down for slides and Left and Right for reveals in the sample.
- **Publish deck** in Review saves a complete offline ZIP in **Release → Slides** and opens it for download. Nothing is uploaded. Publishing again creates a separate copy. **ZIP** downloads a copy directly from Review. Both include speaker notes and all visible files in the deck folder. For an audience copy, ask your agent to run the plugin's `package --without-notes` export and verify it before sharing.

The live player accepts decks from the [bundled presentation engine](plugins/storybench-slides/engine), with its two runtime scripts unmodified. Keep the whole built folder together at `Drafts/Slides/<version>/index.html`. Review other formats as PDFs or slide images. Editing the story changes the brief for the next build. It leaves reviewed drafts intact.

## Try a walkthrough

1. Choose **Product walkthrough**. Write a brief, arrange a few beats and attach screenshots or recordings in **Assets**. Drag files from your file manager, use **Add files**, or put files in the production folder directly. To move originals into `Source`, enter an optional subfolder and choose **Import from disk…**. The transfer starts as soon as you select the files or an agent calls `import_source`. If Storybench can’t remove an original, it keeps both copies and reports it. [Import from disk](docs/storage.md#import-from-disk)
2. Set **Global style** for the library and override individual fields in **Style**. Production overrides take precedence over project style, library defaults and the template, in that order. **Hype video** keeps its own pacing, video direction and deliverables unless you override them in the production. Privacy instructions accumulate. Clear an override to inherit again.
3. Use the **Agent** sidebar, or use **Connect agents** to register the library with Codex, Claude Code or OpenCode. See [agent setup](docs/agents.md) for the bundled plugins, production dependencies, permission scope and disconnection. Agents can use the stdio MCP service while the UI is closed.
4. Ask your agent to read the story, style and selected assets, use the video pipeline, and register a fresh draft in `Drafts/Video`. **Review** shows the new draft automatically. You can also upload a draft directly.
5. In **Review**, open a card, pause, click **Mark start**, seek forward, choose **Draw box**, drag over the frame and add a note. Your next agent turn automatically includes an overview of open feedback on active drafts. It can extract the exact marked frame without loading a whole video. When a revision replaces the draft, Storybench retires the old cut and moves open notes to the new one. On the new cut, resolve carried notes or add new ones. The **From** label identifies the cut where you marked the time or box. You can restore retired drafts later.
6. Choose **Production actions → Create companion slide deck**. Your production notes, beats and attached source files and assets are copied. The project brief stays shared. Edit the new Story and choose **Make draft** to request a live presentation. Each build belongs in a fresh draft folder.
7. Return to your video in the sidebar. Choose **Copy to Release** or add a finished video directly in **Release**. Copying retires the review draft automatically. Choose **Launch agent** or open the staged video and select **Generate Publish Info**. The agent fills in missing title options, a description and three thumbnails. When Canva is connected, the agent creates thumbnails there and saves the editable design link unless you explicitly ask to skip Canva.
8. Open a release card in the current tab. Use Back to return to the list. Edit the titles and description alongside the video, ask the agent for changes, or use **Edit in Canva**. Use **Manage thumbnails** to choose an image from Assets or browse for a downloaded file. Download the ZIP and mark the release **Consumed** after posting or presenting.

![Starter templates](docs/library.png)

## Make a hype video

Choose **Hype video** for a year in review, a launch or a trailer: a montage cut to music, with drops that land on the big moments. The template sets up a Story that follows the energy, from a quiet open to a cliffhanger. It plans a main film and a vertical reel cut separately, plus thumbnails, a description with credits and a reel caption.

1. Write down what the film is about and attach what you have. Personal photos and one unscripted face cam take help most.
2. Ask your agent to start. It gathers material in parallel, asks what was at stake for you and offers music to choose from by ear. You need tracks licensed for every platform you post to.
3. Check the plan. Each film gets its own shot list, checked for gaps, missing files and drops that miss the beat. Every third-party clip has a fallback.
4. Watch the half-resolution proxies in **Review** and leave notes. When you approve the cut, the agent only polishes it, renders both films at full quality and checks the finished files for private details.

Storybench has no dedicated hype renderer yet. The agent assembles the films with the bundled tools and ffmpeg.

## Guide your agent with style references

Storybench includes its own [video and slide plugins](docs/native-plugins.md). Your agent can use its own readers, local plugin tools or other integrations you choose. Storybench needs no provider account.

1. Open **Global style → References** for your library, **Style & memory → References** for your project or **Style → References** within a production. Drop a brand guide, screenshot or video, paste a web address, or select an existing production file with **Use asset**.
2. Mark each source as **Requirement**, **Example** or **Inspiration**. A useful note for a walkthrough might be “Follow our PDF for colours. Borrow only the pacing of this video. Skip the intro.”
3. Click **Prepare** on the sources you want analyzed. **Copy agent brief** and paste it into your connected agent. You can close the app while the agent works. Storybench never fetches saved URLs. Give your agent permission separately to use websites or external services.
4. Open **Findings** on a reference to see what the agent picked up. These findings guide the work and leave your **Profile** unchanged. You can edit the profile directly at any time.

The agent can reuse saved findings between sessions. For a changed website, use **Prepare again**. Local file changes invalidate old findings automatically. See [the agent handoff](docs/agents.md#develop-a-style-from-references) for the tools, permissions and examples.

## Compare options without leaving the library

On **Projects**, choose **All** to search project and production names, filenames, tags, publishing copy and open feedback across the library. Narrow the same search to **Projects**, **Productions**, **Videos**, **Shorts** or **Decks**. Use Back to return to your search.

Try **Productions**, then select **Review**, **Published**, **Consumed** or **Retired** to see what is in progress, ready, done or on its way out. Select several to combine them, or none to list everything. **Published** means a release is staged and ready to use. [How sections and status work](docs/projects.md#find-your-next-task)

**Assets** groups clips, thumbnails, images, audio, HTML, text, JSON, documents and other files. Filter by type or location, or search the whole collection by file name, folder or tag. Selections stay checked when you switch groups. Linked thumbnails and their originals appear together. Grouping leaves files in their existing folders.

**Assets → HTML** and **Shared assets → HTML** keep interactive pages, prototypes and reports together. Choose **Add files** for a self-contained page or **Add HTML folder** for a page with dependencies. Choose **Preview** to interact with the page, **Open in browser** for a new tab, **Show folder** to find the original on disk, or **Copy file path**.

Try asking your production agent to “Build an interactive map in `Assets/Trail map/index.html`. Keep its CSS, JavaScript and data in that folder, use relative links and register the page.” Both views run local scripts in a sandbox. Bundle remote libraries locally and keep Storybench running while using the browser tab. [Folder layout and preview limits](docs/storage.md#interactive-html)

Under **Assets → Compare images**, add PNG, JPEG, SVG or WebP assets and choose one for the production. Your agent can register previews directly. Check them at 320 or 168 pixels, click to enlarge and make your pick. Replacing the selected file on disk clears that choice.

For editable Canva thumbnails, open **Connect agents → MCP setup → Connect Canva** to use your existing Codex connection or sign in to Canva. Then ask the agent in a production to create or edit a design. Connecting uploads nothing. You can still compare local proofs and open saved links with **Edit in Canva** without connecting. See [Canva setup](docs/agents.md#connect-canva).

![Two locally stored graphic options and the selected design](docs/compare.png)

## Keeping your work

Choose **Production actions → Open folder** beside the title to see the actual files. Back up the entire library including hidden JSON manifests. History is an activity log. Use fresh filenames to keep versions. Renaming a file outside Storybench can break its attachments. [Storage and retention](docs/storage.md) explains the layout and recovery limits.

Use **Retire release** on a staged card or in its preview to take it out of staging. The original draft, release files and publishing details stay intact. Open **Release → Retired** to restore it. For a consumed release, first choose **Move to staged** to undo usage and cancel scheduled cleanup.

**Mark consumed** shows the unused files Storybench can remove and their total size. The three-day cleanup option starts checked when eligible files exist. Clear it to keep everything. To cancel later, open **Edit usage** or move the release back to Staged. Deletion is permanent. Pin anything an external editor still uses.

**Storage** controls a separate retention policy that starts off. Preview eligible files before enabling it. Managed work files default to seven days. Only previously superseded legacy drafts use the thirty-day draft setting. New and retired drafts are protected. Files merely discovered on disk are protected. A small set of video pipeline intermediates can be explicitly registered after release acceptance.

Choose **Updates** in the sidebar to check for releases. If **Update now** is available, save your work and finish exports before choosing it. On Windows, finish Setup. On macOS and Arch, quit and reopen the desktop app after installation. The app update leaves your library in place. To use it at another location or on another computer, copy the library and reconnect external agents manually. [App updates](docs/desktop.md#in-app-updates) · [Moving a library](docs/4.0.md#move-a-library)

To uninstall on Windows, quit from the tray and use Windows Settings. To remove an unmanaged Mac app, quit and move it to Trash. For a managed Mac or Arch installation, quit and use the installer’s `--uninstall` option. Uninstall preserves creative libraries and leaves client registrations for you to remove. [Removal commands](docs/desktop.md#updates-and-removal-on-macos-or-arch)

## Development and verification

Use a Rust toolchain that builds the locked edition 2024 workspace and Node.js 24+ with npm. npm prepares the web assets and test dependencies. With the Cargo cache populated, build and run the native app from the repository root.

```sh
npm ci --ignore-scripts
cargo build --offline --locked --release --bin storybench
target/release/storybench serve --root "$HOME/Storybench Development" --port 0 --open
```

On Windows the executable is `target\release\storybench.exe`. For a cold Cargo cache, omit `--offline`. `--port 0` picks a free loopback port and prints the URL. `npm start -- ...` forwards to the compiled executable. Set `STORYBENCH_BIN` to an absolute path to select another native build. The `mcp`, `skills` and `frame` commands use the same executable as `serve`. Use `probe --root DIRECTORY --port PORT` to check a local server's identity and `help` to see the CLI options.

Run the workspace tests and native launch checks from a separate terminal. On Linux, use the debug build for the browser suite.

```sh
npm run check
npm run test:launch
STORYBENCH_TEST_BROWSER=1 npm run test:launch
npm run test:browser
node --test test/page-changes.browser.js
```

`npm test` and `npm run check` run the current Rust workspace tests, build the debug CLI and check its native launch. They default to offline Cargo. Set `CARGO_NET_OFFLINE=false` if the cache needs to be populated. `npm run test:launch` uses the release build by default. The native browser suite uses Chromium and requires Node 24.5 or later, FFmpeg with libx264 and libvpx, Poppler, Python 3, OpenSSL and tar. These checks use disposable libraries, profiles and model fixtures. [Native test prerequisites and coverage](test/rust/README.md)

The desktop app runs the Rust executable. The checkout retains the JavaScript backend and historical tests as a reference for verifying the port. Production release scripts `scripts/sign-update.js` and `scripts/sign-plugins.js` also use modules from `lib/`.

`npm run test:legacy` and `npm run test:legacy:browser` run the frozen 3.19.0 JavaScript controls from the archived Git revision. For that browser control, set `HEADED=1` to see the browser, `CHROMIUM` to change the executable or `STORYBENCH_TEST_OUTPUT` to retain screenshots. For a Mac WebKit control pass, install WebKit with `node_modules/.bin/playwright-core install webkit`, then run `STORYBENCH_BROWSER=webkit npm run test:legacy:browser`. This exercises H.264 playback. Chromium still prints the PDF fixtures and handles headless deck captures. [Desktop dependencies](docs/desktop.md)

The live 3.19.0 references use a signed-in Claude CLI. Run `node scripts/benchmark-edit.js --legacy --live` for editing or `node scripts/benchmark-workers.js --live . 150` for workers. [Metered trial setup](docs/efficiency.md#repeat-metered-trials)

The Rust HTTP and stdio MCP commands share the store in `crates/store/`. JSON manifests use relative paths, and SQLite supports locking, library search and a single changes feed per library. `crates/core/` handles paths and platform tools, `crates/chat/` handles agent sessions and workers, and `crates/video/` handles media operations. The browser assets are in `web/`, the external production plugins are in `plugins/`, and the desktop shells and installers are in `scripts/`.

### Desktop release builds

Package `storybench` with `web/`, `examples/`, `plugins/`, `package.json`, `lib/templates.js` and `lib/arc-choice.js`. Include `node_modules/lucide/dist/umd/lucide.min.js`, the Inter and Manrope variable font files under `node_modules/@fontsource-variable/` and the platform installer and updater helpers. Windows and Linux place the resource root beside the executable. macOS uses the app's `Contents/Resources`. `Contents/MacOS` contains the `StorybenchMenu` launcher and `storybench` CLI.

- **Windows.** `scripts/windows/build.ps1` builds the x64 installer. The official version-tag workflow signs the tray, core, uninstaller and Setup with the **AnJ Arch-Tech LLC** publisher. [Build, sign and verify](docs/windows-release.md#signed-release)
- **macOS.** `scripts/macos/build-app.sh` builds the bundle. On the designated signer, `scripts/macos/sign-release.sh` signs with Developer ID, notarizes and staples the app and disk image. `scripts/macos/verify-release.sh` checks the finished DMG. [Build, sign and verify](docs/macos-release.md#build-the-unsigned-release-input)
- **Linux.** `scripts/linux/package.sh OUTPUT_DIRECTORY` makes the local x64 archive. [Local packaging and installation](docs/desktop.md#arch-linux)

From the clean release tag checkout, `scripts/sign-update.js` produces `Storybench-update.json` and `Storybench-source.tar.gz` using the verified platform images and installers. The signed update manifest includes the platform asset digests. [In-app updates](docs/desktop.md#in-app-updates)

### Measuring editing and agent usage

All three presets support [video revisions with delegated workers](docs/iteration.md). Explore [story options](docs/arc-trials.md) in chat before rendering, reuse the transcript brief and existing cuts, and see [measured worker costs](docs/iteration-trials.md) and [render reuse](docs/revision-benchmark.md).

Storybench includes [local video editing and audio analysis](docs/video-editing.md), [rendering and verification](docs/video-render.md), [per-turn token counts and production exports](docs/usage.md), [estimated cost per deliverable](docs/cost.md), and [repeatable editing and worker trials](docs/efficiency.md). The live trials use a model subscription and run only when requested explicitly.

### CLI integration checks

The Linux browser harness exercises the sidebar and workers with offline provider fixtures and a real native MCP subprocess. Use the existing debug build or build it with `cargo build --offline --locked --bin storybench`. [Provider test coverage](test/rust/providers/README.md)

```sh
node test/rust/run.mjs native chat quota workers steer
```

For separate checks with installed clients, point to their executables on a disposable test desktop. These scripts use temporary profiles and local model fixtures. [Desktop validation](docs/desktop-validation.md)

```sh
export STORYBENCH_TEST_CODEX="$(command -v codex)"
export STORYBENCH_TEST_CLAUDE="$(command -v claude)"
export STORYBENCH_TEST_OPENCODE="$(command -v opencode)"
node test/chat.native.js
node test/workers.native.js
node test/plugins.native.js
```
