# Agent token usage

The Agent sidebar shows **Chat usage** across the selected conversation, including earlier turns that are outside the visible history page. **Turn usage** shows the lead and Storybench worker subtotals for one request. Open a worker card to see its role, model, assignment, and token breakdown.

Input counts include repeated context and cache reads. Uncached input includes cache writes, which also appear as a separate count when the CLI reports them. Reasoning tokens are part of output. A dash means the CLI did not supply the count. A reported zero remains visible. The ≥ symbol marks a subtotal with missing observations. Partial coverage can also indicate a stop, a provider failure, or older chat history with no token records.

Storybench stores these counts with completed chat and worker records in its local `chats.sqlite`, keyed to the library path. If you move a library, export any reports you want to take with you before switching paths. An external MCP lead runs outside the sidebar, so the sidebar can show only its Storybench worker usage. Provider-native background work may fall outside the counts exposed for the lead. [Moving a library](4.0.md#move-a-library)

To compare production revisions or editing approaches, use a fresh chat for each run and compare the reported totals and their coverage. For estimated dollars across the whole library, open **Settings → Cost**. See [estimated cost](cost.md).

## Tokens through an acceptable cut

Use a fresh chat for each cut and keep revisions in that chat. When you are satisfied, expand **Chat usage** and choose **Mark acceptable cut**. This saves the reported totals through the latest completed turn, including earlier attempts and worker runs. Later messages do not change the saved count. Use **Clear cut marker** to remove it before marking a later revision. This measurement is independent of staging and publishing.

The production export includes `acceptedCutTotals` on the marked turn and the starting `preset` on newly recorded turns. Check the actual models and efforts when comparing custom presets. A marker covers one chat only. Separate conversations and external CLI leads are outside that count. Deleting the chat removes its marker.

## Compare a production

Expand **Chat usage** and choose **Download production usage**. The JSON file covers saved turns from all remaining chats in this production and library. It excludes the current unfinished turn, chat text, assignments, worker reports, paths and native session IDs. It includes local turn and worker IDs, the production revision at the start of the turn, start time in Unix milliseconds, model and role details, available counters and production totals. The production revision is independent of each video timeline's revision. Older records can have missing counters, times or revisions. Multiple lead calls for the same sidebar turn count as one combined lead entry.

For a [delegated video iteration](iteration.md), group workers by `iterationId` and `scope`. The report includes whether the brief was reused, the assembly worker’s segment reuse counts and the reviewer’s sampled output frames. A stopped stage that never started has no model usage. A completed review records inspection, while its qualitative findings stay in the sidebar.

## Provider inputs

- **Codex** uses app-server token usage scoped to the current thread and turn. Storybench uses the first event’s newest increment, then differences later cumulative snapshots so earlier turns and repeated events do not inflate the total. [Codex token accounting](https://github.com/openai/symphony/blob/main/elixir/docs/token_accounting.md)
- **Claude Code** uses the streaming-input result for the current main loop. If the result is missing, Storybench retains observations from unique assistant message IDs and their streaming output updates. [Claude Code token tracking](https://code.claude.com/docs/en/agent-sdk/cost-tracking)
- **OpenCode** counts each reported step once, including steps delivered in both the event stream and the final reply. An assistant message’s usage is a fallback when steps are unavailable. [OpenCode message and step schema](https://github.com/anomalyco/opencode/blob/dev/packages/schema/src/v1/session.ts)
