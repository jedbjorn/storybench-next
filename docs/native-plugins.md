# Storybench plugins for local CLIs

Storybench ships Storybench Video and Storybench Slides. The browser sidebar
uses the bundled tools directly. Use **Agents → Plugins** to add the two entry
skills to Codex, Claude Code or OpenCode when you also work in your own CLI
sessions. Restart the CLI after installation.

Codex and Claude Code register `storybench-video@storybench-native` and
`storybench-slides@storybench-native` in the selected user profile. Each plugin
provides one entry skill. The step guides are resources used by
`pipeline_skill`. OpenCode reads the two entry skills from
`.opencode/skills/` inside the library. Connect the CLI to the same Storybench
library to use its MCP tools. [Agent connections](agents.md)

Both entry skills can find and create interactive HTML assets. Try asking
“Find the trail map in this project and build an interactive elevation chart
beside it in Assets.” The agent can list pages with `project_context` scope
`html`, put the new page in `Assets/<name>/index.html` with relative links to
local files inside that folder, and call `register_artifact` once for the page.
Open **Assets → HTML** to preview it. Live slide decks still use `Drafts/Slides`.

Plugin setup uses the plugins of this app version and runs without a Git
checkout. The Storybench installer handles optional production
dependencies and local speech recognition. [Desktop setup](desktop.md)

## Plugin updates between releases

**Updates** also checks GitHub for signed plugin releases for the running app
version. Choose **Update plugins** to install one without reinstalling the app.
Storybench verifies the release signature and checksum, then stages the
plugins in `~/.local/share/storybench-next/plugins/`. New agent sessions use
them immediately. Finish active work first. Storybench keeps the previous
plugin release for sessions that already started. If the files change on disk
or the app is updated, Storybench returns to the plugins bundled with the app.
A source checkout always uses its own `plugins/` folder.

Storybench automatically refreshes managed CLI plugins after a plugin update
and when you open the updated desktop app. It checks the current Codex and
Claude Code profiles and the current library’s OpenCode skills. Disabled,
removed and locally edited copies stay untouched. Reopen external sessions
to use new versions. If a client is unavailable, Storybench retries on the
next launch. Check **Agents → Plugins** for status.

## Manage productions

Both plugins can organize videos and decks. Try “Make a companion deck
from the Trail guide video” or “Archive the rehearsal video and keep its files.”
The creator can confirm **Retire production** in Storybench to schedule
permanent deletion after 72 hours. **Retire project** schedules deletion
of the entire project and all its productions.

From a CLI, library or project session, the agent uses `workspace_admin`.

- `discover` returns the production ID and revision. Set `includeArchived` to
  `true` to find productions to restore. Filter by `section` (productions,
  videos, shorts or decks) or `status` (pending, review, published
  or consumed) for a work list. Filters apply before pagination. A mixed
  production can have a different status in each section.
- `create_productions` takes the project ID and a list of new productions.
  Supply a `sourceId` within the same project to duplicate a production in
  its current mode or create a companion in the other mode.
- `edit_production` takes the `productionId`, latest `revision` and requested
  changes to `name`, `brief` or `archived`. Set `archived` to `true` to archive
  the video or deck, or `false` to restore it.

In a production chat, the agent can edit only that production. It uses
`edit_production` without `productionId` and reads the latest revision from
`project_context`. Use the project or library to manage sibling productions.

## Upgrade an earlier installation

Choose **Install both** for each CLI. After Storybench verifies that both new
plugins are enabled, it retires unchanged managed copies of
`video-pipeline@storybench-local` and `presentation-pipeline@storybench-local`
from that CLI profile. It verifies the old marketplace path, ownership record,
version and cache contents before retiring either plugin. A failed install
leaves the old plugins available for another attempt.

Storybench keeps customized copies, standalone plugins, project-scoped
Claude Code plugins, and older marketplace files on disk. Existing OpenCode
skills are refreshed only when their contents match an earlier Storybench
installation record. Use **Remove** to uninstall the managed entry points from
that client.

## Verify the integration locally

Run `cargo test --offline --locked --bin storybench plugins::tests`
for native migration and ownership checks. Build the release executable and
set the three CLI paths to run browser onboarding, preset selection and
OpenCode skill discovery through the native server.

```sh
cargo build --offline --locked --release --bin storybench
export STORYBENCH_TEST_CODEX="/path/to/codex"
export STORYBENCH_TEST_CLAUDE="/path/to/claude"
export STORYBENCH_TEST_OPENCODE="/path/to/opencode"
node test/plugins.native.js
```

For an installed build, set `STORYBENCH_BIN` to its absolute executable path
and run `node test/installed-clients.js` with the same three CLI paths or with
all three CLIs on your path. Add
`--server-only` to run the installed server and desktop stdio MCP checks
without the three CLIs. These checks use disposable profiles and require no
model calls. Set `STORYBENCH_TEST_OUTPUT` to save browser screenshots.
