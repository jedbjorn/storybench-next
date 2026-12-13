# Connect an agent on Arch Linux

Storybench has no provider account or built-in conversation. A local client starts
a stdio MCP process against the same directory as the UI. An agent can read
feedback and register results while the window is closed. Restarting a session
leaves the production intact.

### One-time setup

1. Choose a library and open Storybench. Keep work and personal libraries in
   separate directories. Connect only a library that this client should see.
2. Open the agent connection panel and run the command for your client in a
   terminal. It includes the absolute program and library paths. Restart the
   client. If a registration called `storybench` already exists, inspect its
   target before replacing it. The supplied commands register at **user scope**.
3. Ask the agent to call `workspace_overview`. Check the returned root before
   making edits. Keep the client's normal trust and tool approval settings.
   A remote host without access to this filesystem cannot use the local paths.

For manual setup, the server command is `storybench-next mcp --root "/path/to/library"`.
Use the absolute executable path if the client's PATH differs from your shell.

| Client | Check registration | Disconnect |
| --- | --- | --- |
| Codex | `codex mcp get storybench` | `codex mcp remove storybench` |
| Claude Code | `claude mcp get storybench` in a trusted project | `claude mcp remove storybench -s user` |
| OpenCode | `opencode mcp list` | Remove the `storybench` entry under `mcp` in the config file reported by OpenCode |

### Use the video and slide pipelines

The optional [ai-plugins](https://github.com/jedbjorn/ai-plugins) checkout supplies
the actual Arch skills and production tools. The companion reads these in place.
It works with an existing checkout, including your own changes. If you need a copy,
install it before connecting your agent.

```sh
git clone https://github.com/jedbjorn/ai-plugins "$HOME/Repos/ai-plugins"
cd "$HOME/Repos/ai-plugins/plugins/arch-linux"
python3 video-pipeline/tools/channel.py check
python3 presentation-pipeline/tools/deck.py check
```

The check commands report production dependencies. If the checkout is elsewhere,
set `STORYBENCH_PLUGINS` to its absolute top-level directory when launching
Storybench. Reopen the agent connection panel and register again after moving
the installation, library or plugin checkout.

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
> Produce an offline deck and put its PDF in Drafts/Slides for review.

The tool returns absolute paths to the requested SKILL.md, delegation rules and
tools, the resolved style, and a proposed workspace under `Pipeline/Video` or
`Pipeline/Slides` inside the production. These stay separate because both plugins
use a file named `brand/brand.json`. If a profile is missing, the returned
`init` command creates a starter profile. Review the starter with your agent.
Existing plugin workspaces can continue to be used where they are. Native
plugin profiles are separate files. The agent applies Storybench direction to
the current assignment, with no silent rewrite of those profiles. A slide
pipeline's HTML deck stays on disk. Use its PDF or slide images for review.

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
  creator preferences. If permitted, delegate expensive verification with input
  and output paths, a stop rule and a short return report. Keep editorial
  decisions and user questions with the designated agent.
* `register_artifact` takes a project-relative path like `Drafts/Video/Cut 3.mp4`.
  Complete the file under a fresh name first. Registration is in place. Use
  `Assets`, `Drafts/Video`, `Drafts/Slides`, `Release/Video`, `Release/Slides` or
  `Work` directly. Only register outputs you made. Work files and superseded
  drafts may eventually expire. Keep source material out of these categories.
  Render drafts and exports directly to their destination where possible.
  Keep a single copy and preserve any dependencies needed to rebuild the edit.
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

For a real local integration check from a checkout, run
`STORYBENCH_TEST_PLUGINS="$HOME/Repos/ai-plugins" node --test test/agents.test.js`.
This uses FFmpeg to synthesize footage in a temporary workspace. The Arch video
plugin creates the project, resolves a paper edit and renders the cut.

### Thumbnail and slide graphic options

Ask your agent for local proofs. Have it save each distinct image under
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

Canva is optional through the agent's own connector, after opt-in. No automatic
uploads. Share only explicitly approved artwork and public copy. When approved,
add `editUrl` such as `https://www.canva.com/design/DESIGN_ID/edit` and a
one-based `page` inside the option. A local proof stays `local` even with a
link. Reserve `source: "canva"` for a genuine Canva export downloaded to
`Assets`. Storybench stores the agent's declared origin and cannot verify it
with Canva. If that connector is unavailable, the agent can still prepare JPG
proofs. Keep unchosen alternatives available for review.
