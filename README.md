# Storybench 2.0

Storybench is a desktop workspace for planning, reviewing and delivering videos and presentations with your own coding agent. The public alpha supports macOS and Arch Linux. A production has one brief, one ordered story and a shared pool of files. Video and Slides each have their own drafts, review notes and release folder.

![Video review with a rectangle on a specific control and a time range](docs/review.png)

## Install on macOS or Arch Linux

You need Git and a regular desktop account. On macOS, have Homebrew and Chrome, Brave, Chromium or Edge available. On Arch, start with an up-to-date system. See [desktop installation, removal and update plans](docs/desktop.md).

```sh
git clone https://github.com/jedbjorn/storybench-next.git
cd storybench-next
./install.sh --deps --plugins
```

This installs dependencies with Homebrew or pacman, connects the local video and slide tools and opens Storybench. It uses a trusted existing `~/Repos/ai-plugins` checkout or clones the tested version. Omit `--plugins` to skip plugin setup. Omit `--deps` if you already have the tools.

Next time open **Storybench Next** from Applications. Use the Mac menu bar or Linux tray to reopen the workspace, show files or quit. The Mac app is built and signed locally. The default library is `~/Storybench`. Use `~/.local/bin/storybench-next --open --root "/path/to/library"` for a different root. Keep personal and work projects in separate roots. The original Storybench application and data are independent. There is no automatic migration.

The server listens on [127.0.0.1:4716](http://127.0.0.1:4716/) by default. Change it with `--port`. Ctrl+C stops a foreground server. Closing a tab leaves it running. The app expects one trusted local user. Anyone with local access to that port can read and modify the workspace. Keep it on loopback.

## Share feedback

[Report a bug or suggest an improvement](https://github.com/jedbjorn/storybench-next/issues/new?template=feedback.md). A short description of what you tried and what got in the way is enough. Issues are public. Use the sample production to reproduce a problem if your own project contains confidential material.

## Talk to your agent beside the draft

Open **Agent** in a production and choose an installed Codex, Claude Code or OpenCode CLI. Storybench starts it in the production folder and connects the project tools automatically. Your CLI handles sign-in and model execution. Use **Connect agents → Plugins** to install both production pipelines for selected clients. Under **Delegation**, review the suggested roles, choose permitted clients and save your defaults. [Set up the team](docs/agents.md#choose-who-does-the-work) or skip setup to work solo. You can also use an external agent through **Connect agents**, or work without a running agent.

Pause a video and draw a box, select an existing comment or step to a specific slide reveal. The line above the message shows the context that will go with it. Ask “Could this label come in one beat later?” The agent can request just that frame. Change model and effort beside the message box, or open **Chat history** to continue a previous conversation. See [the sidebar guide](docs/agents.md#in-app-chat) for details and permissions.

![Storybench showing the live model and effort picker alongside the second reveal of a slide](docs/chat.png)

Queue follow-ups while an agent works. **Stop** pauses unsent messages. Answer questions in the sidebar, inspect worker reports and cancel individual workers. A request such as “Get Opus to review this title” can override the usual choice for that task. [See how the queue and permissions work](docs/agents.md#follow-ups-questions-and-stop).

![An in-app question beside the selected slide](docs/question.png)

[View the delegation table](docs/delegation.png) · [See the message queue](docs/queue.png)

## Try a live presentation

Select **New production → Try sample deck → Create sample**. The Tideglass Line is an original three-slide story with nine SVG reveals, editable sources and speaker notes. You can also open the [offline deck](examples/line-atlas/README.md) directly from disk. The sample needs no agent or plugin installation.

![Reviewing the completed route in The Tideglass Line](docs/sample-review.png)

* **Story** lets you add an optional **Visual idea** and **Speaker notes** to any beat. For example, “Draw the railway across the river when I introduce the bridge. Pause before revealing the coast.” Use **Agent brief** to hand your connected agent an editable prompt. The agent reads the actual production through MCP.
* **Review** lets you step between slides and individual diagram stages or clips. Replay a build, draw a box and leave a note. Click a note to return to the same reveal. Your agent can request a marked still of that moment. Capturing deck stills uses a Chromium-family browser. Set `CHROMIUM` to override detection.
* **Rehearse** opens the plugin’s [audience view](docs/sample-present.png). Press **N** in that window to open the synchronized [presenter view](docs/sample-notes.png) with notes, timer and controls. Share only the audience window. Use Up and Down for slides and Left and Right for reveals in the sample.
* **ZIP** includes all visible files in the draft folder, including speaker notes. For an audience copy, ask your agent to run the plugin's `package --without-notes` export and verify it before sharing.

The live player accepts decks from the [supported presentation engine](https://github.com/jedbjorn/ai-plugins/tree/6231acae566ab782a92ac4f11677bcece53772ca/plugins/arch-linux/presentation-pipeline), with its two runtime scripts unmodified. Keep the whole built folder together at `Drafts/Slides/<version>/index.html`. Review other formats as PDFs or slide images. Editing the story changes the brief for the next build. It leaves reviewed drafts intact.

## Try a walkthrough

1. Choose **Product walkthrough**. Write a brief, arrange a few beats and attach screenshots or recordings in **Assets**. Drag files from your file manager, use **Add files**, or put files in the production folder directly.
2. Set **Global style** for the library and override individual fields in **Style**. The project wins over library defaults, then the template fills any gaps. Privacy instructions accumulate. Clear an override to inherit again.
3. Use the **Agent** sidebar, or use **Connect agents** to register the library with Codex, Claude Code or OpenCode. See [agent setup](docs/agents.md) for installing the optional [ai-plugins](https://github.com/jedbjorn/ai-plugins) checkout, pipeline dependencies, permission scope and disconnection. Agents can use the stdio MCP service while the UI is closed.
4. Ask your agent to read the story, style and selected assets, use the video pipeline, and register a fresh draft in `Drafts/Video`. Click **Refresh** when the change appears. You can also upload a draft directly.
5. In **Review**, pause, click **Mark start**, seek forward, choose **Draw box**, drag over the frame and add a note. Ask your agent to address the open feedback. It can extract the exact marked frame without loading a whole video. Compare versions using the draft menu. You decide when to resolve each note.
6. Switch to **Slides**. Use **Agent brief** on the story to request a live presentation from the same beats. Your agent and pipeline do the adaptation and rendering. Each build belongs in a fresh draft folder.
7. Use **Copy to Release** to keep an independent copy of a draft, or put completed files directly in the release folder. Download, reveal a folder, copy a path or text, or select files and check the ZIP contents. You control uploads and publication.

![Starter templates](docs/library.png)

## Learn a style from references

The [plugins](https://github.com/jedbjorn/ai-plugins) work on their own. Add Storybench when you want a shared library, review tools and reusable direction. Your agent can use its own readers, local plugin tools or other integrations you choose. Storybench needs no provider account.

1. Open **Global style → References** for your library or **Style → References** within a production. Drop a brand guide, screenshot or video, paste a web address, or select an existing production file with **Use asset**.
2. Mark each source as **Requirement**, **Example** or **Inspiration**. A useful note for a walkthrough might be “Follow our PDF for colours. Borrow only the pacing of this video. Skip the intro.”
3. Click **Prepare** on the sources you want analyzed. **Copy agent brief** and paste it into your connected agent. You can close the app while the agent works. Storybench never fetches saved URLs. Give your agent permission separately to use websites or external services.
4. Open **Proposal** to compare the proposed fields with your current style. Review attached samples like other drafts. Approve or dismiss the proposal. Changing the evidence, sample or underlying style blocks outdated approvals.

![Global references with a brand guide, cached findings and a website waiting for the agent](docs/references.png)

The agent can reuse saved findings between sessions. For a changed website, use **Prepare again**. Local file changes invalidate old findings automatically. See [the agent handoff](docs/agents.md#develop-a-style-from-references) for the tools, permissions and examples.

![Project style proposal with a sample slide and the current and proposed directions](docs/style-proposal.png)

## Compare options without leaving the library

Under **Assets → Compare images**, add PNG, JPEG, SVG or WebP assets and choose one for the production. Your agent can register previews directly. Check them at 320 or 168 pixels, click to enlarge and make your pick. The selection follows you between modes. Replacing the selected file on disk clears that choice.

Canva is optional. Ask your agent to supply local proofs and, if you opt in to its Canva connector, approved edit links or locally saved page exports. A local proof can differ from a Canva import. Storybench displays the supplied source label and opens **Edit in Canva** only when clicked. The app has no Canva login, automatic sync or upload. See [the agent workflow](docs/agents.md).

![Two locally stored graphic options and the selected design](docs/compare.png)

## Keeping your work

Open the folder beside a production title to see the actual files. Back up the entire library including hidden JSON manifests. History is an activity log. Use fresh filenames to keep versions. Renaming a file outside Storybench can break its attachments. [Storage and retention](docs/storage.md) explains the layout and recovery limits.

**Automatic cleanup starts off.** Preview eligible files in **Storage**. Opting in permanently removes eligible files on server startup and hourly. The suggested ages are seven days for managed work files and thirty days after a managed standalone draft is superseded. Pin anything you need. Files merely discovered on disk are protected. A small set of video pipeline intermediates can be explicitly registered after release acceptance.

Update by rerunning the installer from a newer checkout. Stop the old process first. Uninstall with the command below. It preserves creative libraries and leaves client registrations for you to remove. Older releases remain until uninstall.

```sh
./install.sh --uninstall
```

## Development and verification

```sh
npm ci
npm start -- --open --root "$HOME/Storybench"
export STORYBENCH_TEST_SOURCE="$HOME/Repos/ai-plugins"
export STORYBENCH_TEST_PLUGINS="$STORYBENCH_TEST_SOURCE"
if [ "$(uname -s)" = Darwin ]; then
  export STORYBENCH_TEST_PLUGINS="$HOME/.local/share/storybench-next/ai-plugins"
  export PATH="$(brew --prefix python@3.14)/libexec/bin:$(brew --prefix)/bin:$PATH"
fi
npm test
npm run test:browser
```

The optional plugin path enables real video, thumbnail and deck builds, plus local PDF, SVG and video reference readers. Without it, the video test uses small fixtures and the real presentation, thumbnail and reference reader tests skip. The browser tests use Chromium, disposable libraries, private browser profiles, synthetic media and an actual MCP subprocess. The sample runs independently. Live build and embedded clip checks also run when a compatible plugin checkout is available. Set `HEADED=1` for a visible run and `CHROMIUM` to change the executable. Screenshots land in `test-results/`. No model credentials are required.

For a second Mac pass, install Playwright WebKit with `node_modules/.bin/playwright-core install webkit`, then run `STORYBENCH_BROWSER=webkit npm run test:browser`. This exercises H.264 playback. Chromium still prints the PDF fixtures and handles headless deck captures. On a disposable test machine with all three clients installed, `node test/installed-clients.js` exercises real registration in temporary profiles and starts a desktop stdio session.

The browser UI in `web/` and stdio server in `lib/mcp.js` share `lib/store.js`. Project manifests use relative paths. Platform opening, client command generation and desktop launchers live in `lib/platform.js`, `lib/agents.js` and `scripts/`. Windows and in-app updates are on the [release roadmap](docs/desktop.md#release-roadmap).

### CLI integration checks

The standard browser run exercises the sidebar using a scripted agent and a real project MCP subprocess. On a test machine with all three clients installed, the following also checks the real executables against isolated local model fixtures. This does not test your subscription, billing or cloud login.

```sh
export STORYBENCH_TEST_CODEX="$(command -v codex)"
export STORYBENCH_TEST_CLAUDE="$(command -v claude)"
export STORYBENCH_TEST_OPENCODE="$(command -v opencode)"
node --test test/chat*.test.js
node test/chat.native.js
node test/workers.native.js
# Set STORYBENCH_TEST_PLUGINS to the local checkout (prepared copy on Mac).
node test/plugins.native.js
```
