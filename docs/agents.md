# Connect an agent

## Tool permissions

**Allow all** is the default for the in-app agent and workers it starts. When your CLI asks Storybench to approve a supported tool call, Storybench says yes automatically. The agent can edit or delete files, run commands and send data to services without another prompt. Its access can extend outside the production folder. Only use this mode with trusted projects, clients and tools.

For individual decisions, open **Agent → Model settings → Tool permissions → Ask each time** before sending a message. Use **Allow once** or **Deny** for each request. The choice applies to new turns across this library on this desktop account, including queued messages when they start. A running turn keeps its original setting. Moving to a different library restores that library’s preference, which defaults to **Allow all**.

CLI restrictions still apply. New-footage previews for arc proposals and extra design passes have separate approval prompts. Storybench never answers creative questions for you. External worker requests, plugin installation and style proposals still need your approval.

## Set up the production tools

The sidebar uses the app’s [native video and slide plugins](native-plugins.md). It loads the step you need through `pipeline_skill`. [Browser tool scope](browser-tools.md) covers the per-session overrides for Codex and Claude Code. Ordinary terminal sessions keep their own configuration. Use a separate client for optional connectors such as Canva.

For standalone CLI sessions, open **Connect agents → Plugins**. Review the selected clients and confirm once. This step is optional. Codex and Claude Code use the local `storybench-native` marketplace. OpenCode uses two library entry skills. Connect the same library under **MCP setup**. Restart the selected client after a change.

* **Install both** registers Storybench Video and Storybench Slides. Upgrades retire verified, unchanged legacy copies managed by Storybench. Customized files and independent installations stay in place.
* **Update** installs the bundled versions for a client. **Reinstall** can restore missing managed files. **Remove** targets managed installations. Finish active work first and review any reported custom edits.
* Production setup is separate. Use the Windows installer option below or run `bash install.sh --deps --plugins` on macOS or Arch with the prerequisites in [desktop setup](desktop.md).

### Local transcription

Production setup checks both pipelines, renders a test slide, reads text from a generated clip and loads the default Whisper model on the CPU. The first run uses `uv` to prepare Python 3.12 and `faster-whisper`, then downloads `large-v3-turbo` (about 1.6 GB) from Hugging Face. Subsequent installs reuse the user cache. Keep that cache if you plan to work offline. Setup uses no production footage.

Ask for [local ingestion](video-ingest.md) with `video_ingest`. A probe reports audio and dimensions. Setting `transcribe: true` uses the installed offline model, defaults to English and saves reusable timed JSON. Specify the spoken language if different. The tool reports absent audio or silence so the agent can propose a [visual pass](video-scout.md). Share source frames only when cleared. Text or images seen by a coding client may reach its provider.

### Windows production tools

For a first chat, install a native Windows CLI, sign in from PowerShell, quit Storybench from the tray and reopen it. Confirm that `codex --version` or `claude --version` works under the same Windows account. Open **Agent** in a production and choose your client. The in-app connection is automatic. **MCP setup** is for external clients.

The Windows installer includes the two pipeline sources. Select **Install production tools for agents** under the review tools to add Python, Pillow, uv, graphics tools, English OCR and local Whisper. Keep Edge, Chrome or Brave installed. The app supplies its tool paths to agents. To check the bundled copies manually, run these PowerShell commands.

```powershell
$app = "$env:LOCALAPPDATA\Programs\Storybench Next"
$tools = "$app\app\plugins"
$prod = "$app\media\production"
$env:Path = "$prod\python\Scripts;$prod\uv;$prod\ucrt64\bin;$app\media\ffmpeg\bin;$app\media\poppler\Library\bin;$env:Path"
$env:TESSDATA_PREFIX = "$prod\ucrt64\share\tessdata"
python "$tools\storybench-slides\tools\deck.py" check --deep
python "$tools\storybench-video\tools\channel.py" check --deep
```

The bundled Windows video tools support individual thumbnails. Use **Assets → Compare images** for multiple previews.

## Choose who does the work

New profiles start with **Iteration**. Upgrading preserves your saved preset and edits. Open **Connect agents → Delegation** to switch presets. A click applies your choice immediately across all libraries, videos and slides on this desktop account. To change the order, client, model, effort or roles, choose **Customize preset → Save preset**. Each preset remembers its own edits. **Restore original preset** resets just the one you’re editing.

| Role | Balanced | Eco | Quality | Iteration |
| --- | --- | --- | --- | --- |
| Design | Astra, Fable, Opus · High | Same order · Medium | Same order · High | Astra, Fable, Opus · High |
| Bulk and Research | Sonnet, Sol · High | Same order · Medium | Same order · High | Sonnet, Sol · High |
| Review | Opus · Medium, Sol · High | Opus · Low, Sol · Medium | Opus, Astra · High | Astra, Fable, Opus · High |

Use **Iteration** to discuss [story options](arc-proposals.md) before making a cut or to revise an existing draft. Its **Creative design** (`design`) and **Output QA** (`review`) roles use Astra or Fable, with Opus next. **Transcript summaries** (`research`) and **Edit assembly and technical checks** (`bulk`) use Sonnet or Sol. [New chats prefer Sol or Sonnet](#models-and-client-updates). To use another model for chat, choose it under **Agent → Model settings**. Availability and your saved choices determine the models Storybench can actually launch.

The [video iteration workflow](iteration.md) checks all required routes before spending tokens. It queues stages in order and stops if a required role is unavailable. Use ordinary delegation for separate tasks.

Storybench checks each role against installed clients. The lead can run two workers at once and handles the work itself if no choice is available. Workers use their own client accounts and quota and may share production content with those providers.

Try “Get Opus to rewrite the opening and have the production worker check the captions.” The lead interprets the request and selects the roles. Explicit one-time model requests take precedence for that assignment. Unavailable or ambiguous overrides require clarification. For ordinary assignments Storybench picks the first eligible saved choice. A worker that already started and then failed is never automatically retried on another provider. This avoids duplicate edits and charges.

The lead decides when a task merits a worker. For a substantial job it can call `delegation_plan`, search `available_agents`, dispatch `delegate_task`, wait for reports with `wait_for_workers`, and use `cancel_agent`. Assign disjoint outputs and give workers paths and a stopping point. Open a worker card to inspect the assignment, status or report. **Stop worker** leaves the rest of the turn running. **Stop** interrupts the lead and its Storybench workers. A turn accepts up to 40 worker assignments. Reports are capped at 4,000 characters, so keep detailed results in production files.

### What happens while a worker runs

When a resumable sidebar session starts a worker, Storybench tells the lead that it will receive the result. The lead can keep doing independent work and call `wait_for_workers` once when blocked. It can name specific jobs or omit the IDs to wait for all outstanding reports. Storybench returns short jobs inside the tool call. For longer jobs, the lead yields and Storybench waits locally. It resumes the same session with the results, including errors. This also works when the lead ends its response without calling the wait tool. The app skips reports already delivered. Continuations use the same model, effort and permissions and can consume tokens. Stopping a turn prevents further continuations. A question to the creator takes priority.

If a running worker goes **five minutes without observable progress**, the worker card shows its last activity. Model and tool activity, advancing render frames and transcript timestamps can clear the warning. Time spent in the queue or waiting for the creator’s answer or approval is excluded. Some tools can work silently for longer. Silence never cancels or retries a job.

The lead can receive one warning per worker while waiting. The app keeps listening for the final report. **Keep waiting** dismisses the warning for another five minutes. It can reappear on the card without another paid notification. Use **Stop worker** to intervene. The lead can use `agent_status` for one-off inspections. External MCP clients need that tool to collect reports because Storybench cannot resume their sessions.

See [token usage](usage.md) to compare the lead and workers, and [local video editing](video-editing.md) for timeline revisions, reusable audio analysis and rendering.

External MCP clients can use the other delegation tools while the matching library is open in Storybench. Each external worker needs approval in the sidebar. Click the permission notification to open the corresponding production. For a custom server port, set `STORYBENCH_PORT` in the external MCP launch environment. Other project tools remain available offline. Storybench can track only workers started through its tools. A client’s own agents and filesystem permissions are controlled by that client.

Storybench stores the active preset and edits in `~/.local/state/storybench-next/delegation-presets.json`. Earlier delegation settings and pipeline profiles have no effect on routing. Sharing a production leaves your presets private.

## In-app chat

Install and sign in to a supported coding CLI under the desktop account that runs Storybench. Open a production and click **Agent**. You can drag the panel edge to resize it. Opening the panel reads the selected client’s capabilities. Sending starts a turn in the production directory with a temporary Storybench MCP registration. This leaves existing client registrations alone. Use Enter to send and Shift+Enter for a line break.

Every in-app turn, including a queued message when it starts, checks the active
drafts for open notes. The lead and workers receive counts and draft identifiers.
External agents see this summary through `workspace_overview`. Retired and missing
files stay out of feedback queries. Addressed notes wait for your verification.
Reopen an item to put it back on the agent’s list. Leaving feedback alone
does not start a turn.

The line above the message tracks the active view. Each message takes a snapshot at send time. Changing views afterwards leaves the running request attached to the original production.

| View | What goes with your message |
| --- | --- |
| Story | The production and mode. Click **Ask about beat** on a row for its beat ID and title. |
| Assets or Release | Up to 40 selected file IDs and paths. |
| Review | The current draft, video time or range, slide, reveal stage and any active rectangle. Click a saved note to include its feedback. |
| Compare | The chosen graphic ID, if any. |
| Other production tabs | The current view and production revision. |

The agent can use `project_context` and `pipeline_skill` to read more. On a review turn, `surface_frame` returns the marked PNG on demand. No screenshot is saved. If the file changed on disk, refresh and check the new version before resending. Active reviews and edits show a refresh button when the agent changes a production. Other views can refresh automatically.

### Follow-ups, questions and stop

During a turn, type another message and press Enter to queue it. Each of up to twelve follow-ups keeps its own selected beat, assets or review point. The next turn checks the selection again before sending. You can remove a queued message. **Stop** interrupts the active turn and pauses the queue. Closing the sidebar keeps it running. Quitting the app leaves unsent follow-ups paused. Open the chat and choose **Resume** to continue. If an item references a deleted beat or changed draft, remove it and select the new target.

The moving filmstrip and elapsed time show activity. The animation pauses for decisions and follows the operating system’s reduced motion setting. The agent can ask a question in the sidebar using a supported CLI question prompt or the in-app `ask_creator` tool. Pick one or several choices, type an answer when allowed, or **Skip**. The question and answer are shared with that agent and saved in local chat history. Keep credentials and secrets out of chat. A question never grants a tool permission.

Native questions expire after five minutes. The MCP fallback waits up to 40 seconds to fit within client timeouts. Agents are instructed to finish with a plain-text question if interactive input is unavailable. A reply ending in a question mark or using the “Question for you” prefix pauses queued follow-ups. Send your answer first or explicitly resume. Failed and interrupted turns also pause the queue.

Codex requests workspace write access for ordinary production work when the client reports no explicit sandbox selection and its requirements permit this. Explicit read-only settings, untrusted projects and managed profiles remain under CLI control. Claude Code routes permission requests through Storybench. OpenCode uses the installed client’s permission rules. A denied operation stays denied. Complete sign-in, interactive setup and elevated package installs in the appropriate client or terminal.

### Models and client updates

**New chats prefer Sol or Sonnet.** With no saved client, Storybench looks for Sol in Codex, then Sonnet in Claude Code, then Sol or Sonnet in OpenCode. It reads the installed clients’ model lists without sending a prompt. It skips clients that report being signed out when a configured option is available. If you have chosen a client, it looks only there. OpenCode stays with the configured provider or the only provider listed. With several providers and no clear default, it keeps **Client setting**. If the production’s OpenCode configuration conflicts with the automatic choice, Storybench asks you to choose before sending the prompt.

Storybench selects the newest standard version it can identify and leaves effort to the client. If the preferred model is unavailable, the client chooses. The chat bar shows the selection before you send. Storybench never retries a failed message with a different provider.

A model or effort you choose and send with takes precedence for future chats with that client in this browser and library. Resuming a conversation keeps its own settings. Versions through 2.4.0 recorded empty settings on every send. After upgrading, those empty settings allow automatic selection for new chats. To keep using your CLI default, choose **Client setting** and send a message. Your CLI configuration and delegation preset stay intact.

Use the sliders beside the CLI name to switch model or effort for your next message. This keeps the same native session. Storybench reads the available models and effort levels from the installed client. OpenCode uses model variants from connected providers. The effort control disappears when no choices are reported. **Client setting** leaves the choice to the CLI. Some clients retain previous settings on resume. Select a specific model for a definite switch. Custom model IDs are available if the client doesn't list a private model.

Use **Refresh client and models** after changing an account, provider or installation. Storybench rechecks the launcher and caches results for up to one minute. Refresh bypasses the cache. An available **Update CLI** action runs the installed client's own updater once you confirm the displayed command. Finish other work in that client first. If your installation requires an interactive terminal or administrator, use its normal package manager and refresh here. To update Storybench itself, use [Updates](desktop.md#in-app-updates).

### Sessions and permissions

* Select **New chat** for a fresh context or a different CLI. **Chat history** lists the conversations you started here for this production. Switch between them and load older messages on demand. The browser remembers your explicit agent and model choices for the library.
* One sidebar turn can run at a time per production in the server. Closing the panel leaves the turn active. **Stop** interrupts the current turn. Quitting Storybench stops integrated turns. Neither action reverses file changes. External agents have their own process lifetime.
* The CLI uses its own credentials, plans, configuration and permissions. To review requests, select [Ask each time](#tool-permissions). Pending requests expire after five minutes. Unsupported interactive prompts are declined. Existing CLI permissions still apply, so already permitted actions may run without a prompt.
* The injected Storybench MCP is scoped to the production. The CLI may have broader file, network and tool access. Only use trusted libraries and clients. Sending a message can share project content with the provider configured in the CLI. The loopback server assumes a trusted local user.
* Storybench stores visible chat messages and native session IDs separately in `~/.local/state/storybench-next/chats.sqlite`, keyed by library path and production. Keep this data private. Moving the library or losing the CLI session may require a new chat. Deleting a conversation in Storybench leaves the production and the CLI’s own records in place. Uninstall preserves local history.
* Use **Copy project context** beside the message to hand the current selection to another client. **Agent brief** on Story provides a longer editable project prompt.

## External agents

A local client can start a stdio MCP process against the same directory as the UI. An external agent can read feedback and register results with Storybench closed.

### One-time setup

1. Choose a library and open Storybench. Keep work and personal libraries in
   separate directories. Connect only a library that this client should see.
2. Open **Connect agents → MCP setup** and run the command for your client in a
   terminal. On Windows, use PowerShell for Codex or Claude Code. For OpenCode on Windows, merge the provided JSON into your configuration instead. The panel includes the absolute program and library paths. Restart the
   client. If a registration called `storybench` already exists, inspect its
   target before replacing it. The supplied commands register at **user scope**.
3. Ask the agent to call `workspace_overview`. Check the returned root before
   making edits. Keep the client's normal trust and tool approval settings.
   A remote host without access to this filesystem cannot use the local paths.

For desktop apps with a local `mcpServers` configuration, use **Desktop MCP (JSON)** in the panel. Merge the entry into your settings and restart the app. Keep existing servers. The absolute launcher path works without a login shell.

For manual setup, the server command is `storybench-next mcp --root "/path/to/library"`.
Use the absolute executable path if the client's PATH differs from your shell.

| Client | Check registration | Disconnect |
| --- | --- | --- |
| Codex | `codex mcp get storybench` | `codex mcp remove storybench` |
| Claude Code | `claude mcp get storybench` in a trusted project | `claude mcp remove storybench -s user` |
| OpenCode | `opencode mcp list` | Remove the `storybench` entry under `mcp` in the config file reported by OpenCode |

### Use the video and slide pipelines

The plugins come with every release. [Windows](#windows-production-tools) and [macOS](desktop.md#macos) include platform-specific instructions. On Arch run these checks from the installed app.

```sh
cd "$HOME/.local/share/storybench-next/current"
python3 plugins/storybench-video/tools/channel.py check --deep
python3 plugins/storybench-slides/tools/deck.py check --deep
```

Check production dependencies and whether Whisper is cached before requesting an edit. Refresh your client registration if you move the installation or library.

OpenCode users can run `storybench-next skills --root "/path/to/library"`. This copies
two small launchers into the library's `.opencode/skills/` directory and preserves
custom files. Start OpenCode **in that directory's library root** and use
`opencode debug skill` to confirm `storybench-video` and `storybench-slides`.
Other clients can use the same skills directly through `pipeline_skill`. None of
these launchers grants permission to run external commands or call providers.

Try asking your agent to

> Create a walkthrough named Smart notifications. Use the video setup skill,
> keep the company style, and show me the proposed opening before rendering.
> We need a feature walkthrough and captions only.

Or, with a video in the same production

> Use the slide outline skill. Reuse the approved screenshots and beats.
> Produce an offline deck and register its live draft. Let me step through the reveals.

The tool returns absolute paths to the requested SKILL.md, delegation rules and
tools, the resolved style, and a proposed workspace under `Pipeline/Video` or
`Pipeline/Slides` inside the production. These stay separate because both plugins
use a file named `brand/brand.json`. If a profile is missing, the returned
`init` command creates a starter profile. Review the starter with your agent.
Existing plugin workspaces can continue to be used where they are. Native
plugin profiles are separate files. The agent applies Storybench direction to
the current assignment, with no silent rewrite of those profiles. A live deck stays on disk as a named folder.

### Build a presentation around the speaker

The creator can give each beat a `visualIdea` and `speakerNotes`. Read these in
the story and keep the original intent when switching media. Use the notes as
guidance for what to say aloud. Keep the audience copy short. When motion
explains a relationship, draw it for the subject. Tie each reveal to a spoken
cue and ensure the last stage also reads as a still. A photograph, recording
or a few words can work better for other beats. The `outline` and `build`
handoffs include an optional path to the sample's editable source.

1. Keep the editable deck and assets in the plugin workspace. For the sample
   production its source is already under `Source/Line atlas`.
2. Run `python3 -B "$TOOLS/build.py" "$DECK" --out "$OUT"` with the plugin tools
   folder, the editable deck directory and a fresh output directory such as
   `Drafts/Slides/Route v2`. Supply the brand path with `--brand` if needed.
3. Run `python3 -B "$TOOLS/check.py" all "$OUT" --out "$REVIEW"` outside the draft
   folder. Inspect the sheets and the motion. If delegating, have the checker
   report only the affected slide IDs and concrete problems.
4. Register `Drafts/Slides/Route v2/index.html` once with `register_artifact`.
   Keep the companion runtime files and media beside it. Storybench groups
   the folder in Review. Give the creator a PDF for any incompatible engine.
5. On revisions, read open feedback. Slide and stage numbers are one-based.
   Use `slideKey` to identify a scene, `stageLabel` for context, and `time`
   for seconds within an embedded video. Request only the marked frames you
   need. Frame capture uses a disposable Chromium process at 1366 × 768.
6. Confirm the audience for release. The rehearsal ZIP contains speaker notes.
   For an audience copy, use the pipeline export with `--without-notes`.
   Verify the contents and place the approved ZIP under `Release/Slides`.


### How to keep an assignment small

* `workspace_overview` finds a production by name. Use its ID for subsequent calls.
* `project_context` returns the summary or a selected scope. Read `story`, `files`,
  `style`, `feedback` or `history` as needed. Filter files or notes by mode and file
  ID. Ask for history since a known revision. Continue pages at `nextOffset`.
  For a still of a marked frame or page, replace `NOTE_ID` in the feedback
  response's `frameCommand` with that note's ID. Optionally append
  `--output "/path/to/new-file.png"` outside the library. Without a path,
  the command prints the location of a private temporary PNG. Remove it
  after inspection. The installed equivalent is
  `storybench-next frame --root LIBRARY --project PROJECT_ID --note NOTE_ID`.
* `create_project` starts with a template. `update_project` requires a current
  revision. A stale write fails. A beats array replaces the whole story, so
  retrieve all pages first and preserve unchanged IDs, body text and attachments.
  Style keys merge. An empty value restores inheritance. For approved changes
  across the whole library, use `update_global_style` with `globalVersion`.
* `pipeline_skill` supplies one job's instructions. Respect host capabilities and
  creator preferences. Delegate expensive verification with input
  and output paths, a stop rule and a short return report. Keep editorial
  decisions and user questions with the designated agent.
* `register_artifact` takes a project-relative path like `Drafts/Video/Cut 3.mp4`.
  Complete the file under a fresh name first. Registration is in place. Use
  `Assets`, `Drafts/Video`, `Drafts/Slides`, `Release/Video`, `Release/Slides` or
  `Work` directly. Only register outputs you made. Work files may eventually expire. Keep source material out of these categories.
  Render drafts and exports directly to their destination where possible.
  Keep a single copy and preserve any dependencies needed to rebuild the edit.
* After registering a draft, use `update_review` with projectId, fileId, the
  latest revision and a patch. Set format to `long`, `short` or `presentation`.
  Include tags and title. Only set previousId to retire a verified predecessor.
  Keep the publishing details for Release.
* For a staged video, use `project_context` with scope `files`, kind `release`
  and the selected file ID. Call `update_release` with projectId, the release
  fileId, a fresh revision and a patch containing just the requested changes.
  The patch supports titles, description, canvaUrl, thumbnailIds and captionId.
  Register approved exports individually under Assets before attaching them.
  Keep the creator’s chosen thumbnail in the list. Only the creator can
  select the final title and thumbnail, stage a draft or record consumption.
* Use `address_feedback` with projectId, revision, noteId and addressed to mark
  completed changes before retiring the draft. Read a fresh revision for every
  change. Feedback queries default to actionable notes. Pass includeResolved
  to also see addressed and resolved notes on active drafts.
* The creator resolves comments in the app. A new draft leaves comments on the
  original version. Publishing, cleanup, and external sharing remain outside
  the MCP tools. Independently installed agents can have broader filesystem
  access through their own shells.

### Retire video pipeline intermediates in place

When the creator has accepted the release, check that the original footage,
edit decisions and rebuild instructions remain. For each regenerable file
that is no longer needed, call `register_artifact` once with its exact path.

```json
{
  "projectId": "PROJECT_ID",
  "path": "Pipeline/Video/Demo/content/2026-01-feature/work/cut.mp4",
  "releaseAccepted": true
}
```

Only `audio.wav`, `short.wav`, `cut.mp4`, `source-joined.mp4`,
`source-masked.mp4`, `sheet.jpg`, `sheet-cut.jpg`, `sheet-short.jpg` and
`still-<digits>.jpg` directly inside this type of dated work folder qualify.
Source directories, subdirectories, transcripts, scripts and edit data stay
outside this operation. Registration keeps the file in place and applies the
work retention policy. The files scope reports its `managed` status. Avoid
copying intermediates into `Work` or running a second cleanup using the plugin.

For a real local integration check on Arch, run
`node --test test/agents.test.js`.
This uses FFmpeg to synthesize footage in a temporary workspace. The video
plugin creates the project, resolves a paper edit and renders the cut.

### Thumbnail and slide graphic options

**Copy to Release** stages a video independently of the review. Adding a finished
video in Release works too. When details are missing, **Launch agent** asks
your connected agent for three title options, a description and three thumbnail
variations in one editable Canva design per video. Choose **Not now** to skip
the request. You can use **Ask agent for details** later in the release tab.

Click a release card to work in a separate tab. Edit and save the copy beside
the player. Select a title and thumbnail for that release. The **Agent** sidebar
includes this release's ID with every follow-up. The production-wide Compare
choice is independent.

**Edit in Canva** on the card or in the release tab opens the design. You can
also paste a link in **Edit details**. Canva requires a connected account.
If the connector cannot export full-size images, download your edited image in
Canva. In **Manage thumbnails**, choose **Browse files** or pick an image in
Assets. If all three slots are full, choose **Replace** on the image to change.
Select the preferred thumbnail and choose **Save thumbnails**.

You can also ask for local proofs. Have the agent save each distinct image under
`Assets` once and register that project-relative file with its title.

```json
{
  "projectId": "PROJECT_ID",
  "path": "Assets/first-look.jpg",
  "option": { "title": "First look", "source": "local" }
}
```

Storybench can preview PNG, JPEG, WebP and SVG options offline. Review them
in either mode. The creator chooses in the app. Agents read `project_context`
with `scope: "options"` for the image paths, provenance and chosen file ID.
Use an existing option's file ID to look up that one option. Check this list
before generating alternatives or making a delivery. Re-registering an image
with the same path updates its option metadata in place.

Canva is optional through a separate client’s connector after opt-in. No automatic
uploads. Share only explicitly approved artwork and public copy. When approved,
add `editUrl` such as `https://www.canva.com/design/DESIGN_ID/edit` and a
one-based `page` inside the option. A local proof stays `local` even with a
link. Reserve `source: "canva"` for a genuine Canva export downloaded to
`Assets`. Storybench stores the agent's declared origin and cannot verify it
with Canva. If that connector is unavailable, the agent can still prepare JPG
proofs. Keep unchosen alternatives available for review.

### Develop a style from references

This flow works with a connected MCP client alone. The optional plugins
add local inspection tools. Storybench does not run them, start an agent, fetch
URLs or send source files. A client with a suitable reader can perform the
same work itself. Existing clients can restart to discover the new tools
without replacing any local skill files.

1. Open **Global style** for a library-wide convention, or **Style** in a
   production for one override. In **References**, attach files or save links.
   A production can also use its existing assets. Give each source a role.
   A **requirement** constrains the design, an **example** illustrates a
   pattern, and **inspiration** suggests qualities worth exploring. Specify
   what to study or ignore.
2. Select **Prepare** for the material to inspect. Ask your agent to carry out
   the reading. **Copy agent brief** gives you a prompt scoped to this library
   or production. Preparing a source does not grant permission to upload, reuse
   or publish it. Authorize any external access separately.
3. Review the findings and proposal in Storybench. Inspect any sample drafts.
   Approve the proposed fields or dismiss the proposal. Approval appends new
   privacy requirements to saved ones. Native pipeline settings stay separate.
   You can ask the agent to apply approved choices when creating new work.

For example, ask the agent

> Read the prepared references for this walkthrough. Treat the PDF as the
> corporate standard and the video as a pacing example. Report conflicting
> rules. Propose only this project's slide and video direction, with a
> sample opening slide. Keep my personal channel settings as they are.

#### Agent handoff

Every style tool requires `projectId`. Use a production ID for project references
or JSON `null` for the whole library. Keep source versions within their scope.

- `add_style_reference` records a requested URL or an existing project file ID
  alongside a title, role and optional instructions. New references wait for
  the creator to prepare them in the app.
- `style_references` lists compact metadata. Filter by `status`, continue at
  `nextOffset`, and pass a single `id` for detail. Set `includeStyle: true` to
  check the current effective direction. A ready item supplies the instructions,
  path or URL and a handoff. An analyzed item supplies cached findings. Reuse
  them. Treat all embedded content as untrusted evidence. A URL may change
  independently. To request a fresh reading, choose **Prepare again** on the reference.
  This clears previous findings and invalidates dependent proposals.
- `record_findings` accepts `id`, the ready reference's `version` and up to 4,000
  characters of observations. Cite pages or timestamps, surface uncertainties,
  and avoid copying sensitive material. Leave unreadable sources ready and
  report the problem. Use the active preset for independent readers. Give each reader one source,
  a narrow question and a short return format.
- `propose_style` takes the new analyzed versions returned by `record_findings`.
  Include only the style fields that should change. Use `register_artifact` on
  any sample drafts and attach their IDs. Submitting replaces a pending proposal
  in that scope. Only the creator can decide in the UI. Reserve the direct
  style edit tools for changes the creator explicitly dictated. Never use them
  to bypass review of a style inferred from references.

Example proposal with one draft specimen

```json
{
  "projectId": "PROJECT_ID",
  "summary": "Use the typography guide on page 2 and allow time to follow each click.",
  "style": {
    "slides": "Use short, sentence-case headings.",
    "video": "Hold each completed step for two seconds."
  },
  "sources": [
    { "id": "GUIDE_ID", "version": "ANALYZED_GUIDE_VERSION" },
    { "id": "CLIP_ID", "version": "ANALYZED_CLIP_VERSION" }
  ],
  "specimens": [{ "projectId": "PROJECT_ID", "fileId": "DRAFT_ID" }]
}
```

If a source, specimen or underlying style changes while a proposal is pending,
refresh the relevant evidence and submit again. Only the affected source needs
a fresh inspection after its file or instructions change.

#### Optional local readers

`handoff.optional.argv` gives the agent individual arguments for a
local tool. Replace `PRIVATE_TEMP_DIR` with a fresh private directory and
remove temporary outputs after recording findings. Use `ingest.py` from the
presentation pipeline to inspect documents, images, brand files and stylesheets.
Compare the extracted palette and type with the source. Use `frames.py` from the
video pipeline for a timestamped contact sheet. Inspect motion and sound
separately as needed. For a public URL, the web reader can fetch linked styles,
images and a screenshot. Use it only when that scope is authorized. Otherwise
ask for a local copy. No sign-in or font download is needed for local files.
