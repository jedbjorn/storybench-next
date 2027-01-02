# Browser chat tool scope

The Agent sidebar launches Codex and Claude Code with tools for the current Storybench task. The Storybench MCP server supplies the production context and workflow tools. During a structured iteration, research, design and review use the narrower evidence tools. Assembly and ordinary chat still support local production commands and file edits.

The launch keeps the CLI’s selected provider and account, native conversation, permission rules, and Storybench’s approval flow. Your usual terminal launch uses your usual tools and plugins. The Agent sidebar can load a specific local pipeline step through `pipeline_skill`.

## Agent administration

Library and project chats expose only `workspace_admin` and `ask_creator` through Storybench. They have separate conversation histories. The desktop sets the scope before starting the agent. Normal production chats expose editing, archiving, import, ingest and release operations for that production only. Workers and proposal discussions have no administration tool. [Walk through file import](projects.md#8-delegate-the-filing).

Call `workspace_admin` with an `operation` to see its input schema. Pass `parameters` to run it, using an empty object for defaults. In this tool, `projectId` is the parent and `productionId` identifies the individual video or deck. In older single-production tools, `projectId` still identifies the production.

Use `import_source` in a production chat to import local files immediately. Storybench moves originals into Source when possible and reports skipped files or originals left in place.

| Operation | Purpose |
| --- | --- |
| `discover`, `project`, `production` | Page through compact results, then fetch the requested material. |
| `create_project`, `create_productions` | Start an empty project from the library, then add productions in batches. A source ID starts a duplicate or companion. |
| `edit_project`, `save_brief`, `edit_production` | Use a fresh revision or the exact previous brief. Archive and restore individual productions. |
| `inbox`, `import_files`, `copy_shared` | Import selected files by temporary ID and copy shared assets into productions. |
| `ingest`, `transcript`, `propose` | Inspect videos, optionally transcribe locally, read timed excerpts and save alternative outlines for review. Video proposals require a transcript. |
| `releases`, `edit_releases` | Inspect format, state and missing materials. Edit staged releases by production with its current revision. |

## Projects and productions

To archive one video or deck, use `workspace_admin` operation `edit_production`
with its `productionId`, current `revision` and `archived: true`. The production
moves to **Archived productions** and keeps its files. Use `discover` with
`includeArchived: true` in the project or library to find the current revision,
then set `archived: false` to restore. A production chat can omit its own
`productionId` and use the revision from `project_context`. Only the creator can confirm **Retire production** or **Retire project**
in Storybench. Each schedules permanent deletion after 72 hours.

The MCP parameter `projectId` identifies the individual production. The shared `projectBrief` comes from the parent project’s `PROJECT.md` and is included in chat and in the summary and story scopes of `project_context`. The style scope includes the project defaults and effective production profile. Use `style_references` with `shared: true` and the same production ID to read project references. The stored decision scope values are `production` for the whole project and `output` for one video or deck.

In **Story**, the sidebar uses `story_options` for proposed deck structures. Video proposals use the video workflow and `video_arcs`. The creator chooses an option in Storybench.

## Creative decisions

The lead can use `record_posture` in video and deck productions, including when discussing story options. It records a settled decision directly. If an active decision in the same scope might overlap, the tool returns a short receipt and up to four candidates. The lead compares their meaning and uses the same tool to confirm a duplicate, refine or replace a decision, or keep both. If a pending project decision applies only to the current production, the lead can resolve it as an `exception`. The tool checks it against local decisions before saving. A receipt belongs to one MCP session and production. If the decisions change before confirmation, the lead must submit the proposal again.

The sidebar lead can also call `record_observation` once per turn for a significant inferred preference. Use a short topic, a decision of at most 450 characters and one trigger from `repeated_correction`, `reasoned_reaction` or `deliberate_rejection`. Storybench attaches conversation evidence automatically. Workers and external MCP sessions have no observation tool. [How learning and distillation work](creative-decisions.md#what-the-agent-learns-as-you-work)

The lead and workers receive up to three recent explicit choices and two learned preferences, up to three older local exceptions on those shared topics and a topic index. The index flags any additional exceptions with `moreExceptions`. Agents can read missing context through `project_context` with scope `postures` and an optional topic. Only the lead can record decisions. Explicit creator requests and current Story edits take priority. Each production sees its own exceptions, which override shared decisions. The model is instructed to request `includeHistory` for superseded and retired versions only when the creator explicitly asks.

## Canva

After [connecting Canva](agents.md#connect-canva), ordinary production chats get one additional Storybench tool, `canva`. The lead lists operations with just the bound `projectId`, adds `operation` to read its schema and supplies `parameters` to run it. The desktop handles authorization and forwards requests for the active turn. For the Codex connection, a separate ephemeral app-server thread calls only the enabled Canva connector without starting a model turn. For direct connections, Storybench calls Canva over HTTPS. The local `save-page` operation takes a temporary page reference from that turn and a filename, and saves an image under Assets. Workers, proposal discussions, library and project administration, and external clients do not receive this connection. The CLI’s own connector settings stay unchanged.

## Codex

Storybench reads the app-server’s effective server names, disables the other entries for the thread, and supplies its project-bound MCP server on both start and resume. If a server already uses the Storybench name, the sidebar uses a separate name so its transport and tool settings stay isolated. The launch disables plugin and Apps tools, native delegation, web search, and the automatic skill catalogue. Evidence stages also disable native command tools. The remaining built-ins depend on the Codex version and model. [Codex configuration reference](https://developers.openai.com/codex/config-reference)

## Claude Code

The launch uses strict MCP configuration, disables skills and slash commands, and selects built-ins with `--tools`. Research, design, review and story proposal requests use Storybench evidence tools and the creator-question tool when available. They omit native file and shell access. They load the small Storybench tool set directly. Other launches keep file, shell and tool search capabilities. The sidebar disables Claude.ai connectors and skill and plugin synchronization. It also disables optional plugins named in the local install record and applicable settings, while retaining built-in and managed policy. Personal and project settings and their ordinary hooks can still apply. [Claude Code CLI reference](https://code.claude.com/docs/en/cli-reference) · [Claude Code settings](https://code.claude.com/docs/en/settings-reference)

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
| Production-bound, without browser filtering | 34 | 44,166 |
| Video lead | 27 | 27,377 |
| Deck lead | 21 | 19,730 |
| Deck proposal lead | 6 | 6,798 |
| Video proposal lead | 13 | 12,715 |
| Ordinary video worker | 23 | 34,732 |
| Transcript proposal worker, with brief | 4 | 7,501 |
| Visual proposal worker | 3 | 3,712 |
| Escalated proposal design worker, with brief | 3 | 3,627 |

The video lead gets eight advanced editing operations through `manual_video`, loading schemas individually on demand. A worker’s rules can further constrain a schema, for example to one known transcript. These are MCP catalogue sizes. Clients translate or defer their definitions, so the byte counts are neither provider prompt sizes nor token counts. The same test also sends a synthetic sidebar request, verifies the worker’s actual catalogue, grounds a brief and saves two Markdown pitches for creator review.

```sh
node test/rust-launch-baseline.js unit test/browser-tools.test.js
```

Use the frozen baseline command to reproduce the catalogue measurement. For native provider and worker checks with synthetic clients, use `node test/client-parity/run.mjs native codex claude worker` after building the debug binary.

The optional installed-client checks launch the compiled Storybench server and use the real CLIs with loopback model fixtures and disposable profiles. Use absolute CLI executable paths. The sidebar check needs local Chromium.

```sh
cargo build --offline --locked --release --bin storybench
export STORYBENCH_TEST_CODEX="/path/to/codex"
export STORYBENCH_TEST_CLAUDE="/path/to/claude"
node test/chat.native.js
node test/workers.native.js
```

Set `STORYBENCH_BIN` to an absolute path to select another native build. Set `STORYBENCH_TEST_OUTPUT` to a directory to save browser screenshots.
