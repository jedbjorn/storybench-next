# Browser chat tool scope

The Agent sidebar launches Codex and Claude Code with tools for the current Storybench task. The Storybench MCP server supplies the production context and workflow tools. During a structured iteration, research, design and review use the narrower evidence tools. Assembly and ordinary chat still support local production commands and file edits.

The launch keeps the CLI’s selected provider and account, native conversation, permission rules, and Storybench’s approval flow. Your usual terminal launch uses your usual tools and plugins. The Agent sidebar can load a specific local pipeline step through `pipeline_skill`.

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
| Project-bound, without browser filtering | 33 | 43,743 |
| Video lead | 25 | 25,716 |
| Slides lead | 18 | 17,036 |
| Arcs lead | 11 | 10,255 |
| Transcript Arc worker, with brief | 4 | 7,148 |
| Visual Arc worker | 3 | 3,359 |
| Escalated Arc design worker, with brief | 3 | 3,274 |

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
