# Browser chat tool scope

The Agent sidebar launches Codex and Claude Code with tools for the current Storybench task. The Storybench MCP server supplies the production context and workflow tools. During a structured iteration, research, design and review use the narrower evidence tools. Assembly and ordinary chat still support local production commands and file edits.

The launch keeps the CLI’s selected provider and account, native conversation, permission rules, and Storybench’s approval flow. Your usual terminal launch uses your usual tools and plugins. The Agent sidebar can load a specific local pipeline step through `pipeline_skill`.

## Creative decisions

The lead can use `record_posture` in video, slides and Arcs. It records a settled decision directly. If an active decision in the same scope might overlap, the tool returns a short receipt and up to four candidates. The lead compares their meaning and uses the same tool to confirm a duplicate, refine or replace a decision, or keep both. If a pending production decision applies only to the current output, the lead can resolve it as an `exception`. The tool checks it against local decisions before saving. A receipt belongs to one MCP session and output. If the decisions change before confirmation, the lead must submit the proposal again.

The sidebar lead can also call `record_observation` once per turn for a significant inferred preference. Use a short topic, a decision of at most 450 characters and one trigger from `repeated_correction`, `reasoned_reaction` or `deliberate_rejection`. Storybench attaches conversation evidence automatically. Workers and external MCP sessions have no observation tool. [How learning and distillation work](creative-decisions.md#what-the-agent-learns-as-you-work)

The lead and workers receive up to three recent explicit choices and two learned preferences, up to three older local exceptions on those shared topics and a topic index. The index flags any additional exceptions with `moreExceptions`. Agents can read missing context through `project_context` with scope `postures` and an optional topic. Only the lead can record decisions. Explicit creator requests and current Story edits take priority. Each output sees its own exceptions, which override shared decisions. The model is instructed to request `includeHistory` for superseded and retired versions only when the creator explicitly asks.

## Codex

Storybench reads the app-server’s effective server names, disables the other entries for the thread, and supplies its project-bound MCP server on both start and resume. If a server already uses the Storybench name, the sidebar uses a separate name so its transport and tool settings stay isolated. The launch disables plugin and Apps tools, native delegation, web search, and the automatic skill catalogue. Evidence stages also disable native command tools. The remaining built-ins depend on the Codex version and model. [Codex configuration reference](https://developers.openai.com/codex/config-reference)

## Claude Code

The launch uses strict MCP configuration, disables skills and slash commands, and selects built-ins with `--tools`. Research, design, review and the Arcs sidebar use Storybench evidence tools and the creator-question tool when available. They omit native file and shell access. They load the small Storybench tool set directly. Other launches keep file, shell and tool search capabilities. The sidebar disables Claude.ai connectors and skill and plugin synchronization. It also disables optional plugins named in the local install record and applicable settings, while retaining built-in and managed policy. Personal and project settings and their ordinary hooks can still apply. [Claude Code CLI reference](https://code.claude.com/docs/en/cli-reference) · [Claude Code settings](https://code.claude.com/docs/en/settings-reference)

Managed client policy still determines which tools can start. An exclusive Claude Code MCP policy can prevent the sidebar from loading its project-bound server. Tools or skills already used in a resumed conversation can still occupy space in that history. [Claude managed MCP policy](https://code.claude.com/docs/en/managed-mcp#exclusive-control-with-managed-mcpjson)

The local adapter tests use disposable CLI homes and loopback model servers to verify provider selection, resuming, approvals, and the tool list. This scope reduces the tool definitions sent to the model. The exact token effect depends on the client’s tool search and cache behavior.

## OpenCode and other sessions

OpenCode receives the same project and role filter on Storybench MCP. Its existing native tools, connectors and permissions still apply. The per-launch filters in Codex and Claude Code reduce the catalogue and constrain the usual routes to evidence. Keep using trusted projects and clients. The sidebar is not an operating system sandbox.

## Activity during a wait

The sidebar listens for [worker progress](agents.md#what-happens-while-a-worker-runs). Advancing FFmpeg and offline speech timestamps signal activity over the local connection. A signal contains no frames, transcript, or model output. It adds no tool to the model’s catalogue.

## Local measurements

The fixture compared the same project-bound Storybench server with and without the sidebar’s tool filter. It counted each returned tool definition and measured the UTF-8 bytes of the `tools/list` response’s serialized `tools` array. The fixture used a new production without a marked draft frame.

| Scope | Storybench tools | Serialized bytes |
| --- | ---: | ---: |
| Project-bound, without browser filtering | 33 | 42,883 |
| Video lead | 26 | 26,101 |
| Slides lead | 19 | 17,421 |
| Arcs lead | 13 | 12,445 |
| Ordinary video worker | 23 | 34,206 |
| Transcript Arc worker, with brief | 4 | 7,357 |
| Visual Arc worker | 3 | 3,568 |
| Escalated Arc design worker, with brief | 3 | 3,483 |

The video lead gets eight advanced editing operations through `manual_video`, loading schemas individually on demand. A worker’s rules can further constrain a schema, for example to one known transcript. These are MCP catalogue sizes. Clients translate or defer their definitions, so the byte counts are neither provider prompt sizes nor token counts. The same test also sends a synthetic sidebar request, verifies the worker’s actual catalogue, grounds a brief and saves two Markdown pitches for creator review.

```sh
node --test test/browser-tools.test.js
```

The installed-client tests exercise the local wire protocols with mock models. Use absolute CLI executable paths. The browser test also needs local Chromium.

```sh
export STORYBENCH_TEST_CODEX="/path/to/codex"
export STORYBENCH_TEST_CLAUDE="/path/to/claude"
node --test test/chat-codex.test.js test/chat-claude.test.js
node test/chat.native.js
node test/workers.native.js
```
