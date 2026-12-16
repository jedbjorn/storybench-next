# Working on a series

Create a project for related videos and decks. In **Project brief**, describe what every production should have in common. The brief is optional and stays separate from learned preferences. Give the agent footage, a one-line brief, a script or any combination you like. You can ask for [story options](arc-proposals.md) before you decide how to tell the story, or ask directly for a draft.

## Tell the agent what should carry forward

Try “For this series, open with a question. Our viewers like a puzzle.” Then choose **Add production** and name the next episode. In a fresh chat, ask “How should we open this one?”

Each production has its own Story, proposed options, files, reviews, releases and chat. You can start from a blank Story or pick a template. A companion production starts with a copy of the brief, beats and linked assets and sources. Changes stay independent. The project brief, style and creative decisions apply across productions.

- “From now on, lead with the result. We're losing people in the first few seconds.” This changes the series direction and keeps the previous choice in history.
- “For this episode only, use monochrome titles.” This applies to one production. A local exception takes priority over a general decision.
- “Move the experiment before the interview.” Edit the beats in **Story** or ask the agent to make the edit. A one-off edit can stay in the Story.
- “How did we settle on that opening?” The agent can look up the earlier decisions and their recorded reasons.

Start a separate project for work with its own direction. Switch episodes in the sidebar under **Videos** and **Decks**. You can rename the project from its overview and each production from its own menu.

## What the agent learns as you work

You can simply give feedback on drafts. If you keep asking for quicker openings because viewers want to see the result, the sidebar agent can learn to start with the result next time. Cutting four seconds from a particular clip is just an edit.

The agent looks for repeated corrections, strong reactions with a reason and deliberate rejections that reveal lasting tastes. It can save at most one inferred preference per turn. Most turns need none. These preferences stay within the project and apply across its productions. Current feedback, Story edits, explicit decisions, style profiles, requirements and privacy rules take priority. Learning never grants permission to share material.

There is no review queue. In **Style & memory → Memory**, choose **Retire** to stop using a learned preference. Editing or restoring it makes it an explicit decision. Explicit decisions and production exceptions stay outside automatic distillation.

### How distillation works

When a preference is saved, Storybench captures short excerpts of the current creator message, answers, two preceding exchanges and relevant review context. These stay in the local chat database. Deleting a chat removes its excerpts. The preferences themselves travel with the project and remain available until retired or replaced.

At 40 active learned preferences, a separate background session checks them against the original evidence. It merges related ideas, drops one-off details and keeps up to 20 preferences from the eligible batch. Preferences without available excerpts from that client stay untouched. An incomplete reply leaves the entire set in place. It can revisit the original excerpts in later rounds. A concurrent change to your decisions invalidates the result.

This session uses your existing client and provider quota. Codex uses Sol and Claude Code uses Sonnet. Only excerpts from the same client, library and project are eligible. OpenCode can record preferences but does not launch a distillation session. If the required model is unavailable, the 40 preferences stay in use. Storybench pauses further inferred writes at the cap and can retry on a later compatible chat turn.

## Check what the agent is using

Open **Style → Decisions** to inspect active choices, their scope, and any recorded reasons. You can add or edit a decision yourself. **Retire** removes it from the active set. Open **Decision history** to see earlier versions. **Restore** makes a new active copy and replaces the current version of that decision. Other choices on the same topic remain in place.

The agent receives recent active choices plus a list of topics to consult when needed. It can miss a relationship or misunderstand the scope of a request. Check the list if a choice appears twice or affects the wrong production. The agent is instructed to consult retired decisions only when you ask. Earlier messages can still appear in a resumed chat. Retiring a decision leaves existing drafts and chat messages intact.

Keep the project and production folders together when [moving or backing up the library](storage.md). The project folder holds the shared decisions.

## Running the live checks

The [tool guide](browser-tools.md) describes the receipt and recall behaviour. The following optional trials use the installed clients and their accounts. They consume provider quota, create disposable libraries and send synthetic material to the selected provider. Each trial prints the temporary report directory. The media checks use FFmpeg and compare actual pictures and audio with the order specified only in Story.

```sh
node scripts/benchmark-direction.js --live sonnet
node scripts/benchmark-direction.js --live gpt-6.2-sol
```

Append `learning` to check a routine edit, an inferred preference and fresh-chat recall. Use `decisions` to check explicit decisions or `arcs` to run the proposal and draft checks separately. Append `empty` to pitch from footage with a blank Story, check that selecting an arc fills the beats, and verify a later edit in a fresh chat without rendering.

### Observed decision calls

The December 15, 2026 trials used fresh sidebar chats with Sonnet and GPT-6.2 Sol at high effort. Each row counts Storybench tool calls for one request. Both clients left exactly one active opening rule and kept the title exception confined to one production.

| Creator request | Sonnet | Sol |
| --- | ---: | ---: |
| Set a series opening rule | 1 | 1 |
| Reverse that rule from a second production, including confirmation | 2 | 2 |
| Repeat the same preference in different words | 0 | 1 |
| Set a title exception for one episode | 1 | 1 |
| Ask for the current opening and titles | 0 | 0 |
| Ask for an older active subtitle preference | 1 | 1 |
| Ask how the opening changed and why | 1 | 1 |

Only the last request fetched retired or superseded decisions. These counts describe the observed runs. A model can choose to make additional calls.
