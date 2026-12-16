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

Plugin setup uses the files packaged with the app and runs without a Git
checkout or a download. The Storybench installer handles optional production
dependencies and local speech recognition. [Desktop setup](desktop.md)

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

Run `node --test test/plugin-setup.test.js` for the migration and ownership
checks. Set `STORYBENCH_TEST_CODEX` or `STORYBENCH_TEST_CLAUDE` to an installed
executable to exercise that CLI in a disposable profile. Set both variables
and `STORYBENCH_TEST_OPENCODE` to run `node test/plugins.native.js` for browser
onboarding and OpenCode skill discovery. These fixtures use temporary profiles
and require no model calls.
