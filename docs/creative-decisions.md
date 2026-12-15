# Working on a series

Start with a single production. Give the agent footage, a one-line brief, a script or any combination you like. You can ask for [alternative arcs](arc-proposals.md) before you decide how to tell the story, or ask directly for a draft.

## Tell the agent what should carry forward

Try “For this series, open with a question. Our viewers like a puzzle.” Then choose **New output** and name the next episode. In a fresh chat, ask “How should we open this one?”

Each output has a separate Story, Arcs, files, reviews, releases and chat. Its video and slides share that Story. Production decisions carry over. A new output starts with an empty brief and beats, the current video or slides view, and a copy of the first output’s template and style overrides. You can change those separately. Library defaults still apply.

- “From now on, lead with the result. We're losing people in the first few seconds.” This changes the series direction and keeps the previous choice in history.
- “For this episode only, use monochrome titles.” This applies to one output. A local exception takes priority over a general decision.
- “Move the experiment before the interview.” Edit the beats in **Story** or ask the agent to make the edit. A one-off edit can stay in the Story.
- “How did we settle on that opening?” The agent can look up the earlier decisions and their recorded reasons.

Start a separate production for work that should have its own direction. To switch episodes within a production, use the **Output** menu. The production name and individual output names can be changed independently.

## Check what the agent is using

Open **Style → Decisions** to inspect active choices, their scope, and any recorded reasons. You can add or edit a decision yourself. **Retire** removes it from the active set. Open **Decision history** to see earlier versions. **Restore** makes a new active copy and replaces the current version of that decision. Other choices on the same topic remain in place.

The agent receives recent active choices plus a list of topics to consult when needed. It can miss a relationship or misunderstand the scope of a request. Check the list if a choice appears twice or affects the wrong output. The agent is instructed to consult retired decisions only when you ask. Earlier messages can still appear in a resumed chat. Retiring a decision leaves existing drafts and chat messages intact.

Keep all output folders together when [moving or backing up the library](storage.md). The first folder holds the production’s shared decisions.

## Running the live checks

The [tool guide](browser-tools.md) describes the receipt and recall behaviour. The following optional trials use the installed clients and their accounts. They consume provider quota, create disposable libraries and send synthetic material to the selected provider. Each trial prints the temporary report directory. The media checks use FFmpeg and compare actual pictures and audio with the order specified only in Story.

```sh
node scripts/benchmark-direction.js --live sonnet
node scripts/benchmark-direction.js --live gpt-6.2-sol
```

Append `decisions` to run only the creative decision checks or `arcs` to run the proposal and draft checks separately. Append `empty` to pitch from footage with a blank Story, check that selecting an arc fills the beats, and verify a later edit in a fresh chat without rendering.

### Observed decision calls

The December 15, 2026 trials used fresh sidebar chats with Sonnet and GPT-6.2 Sol at high effort. Each row counts Storybench tool calls for one request. Both clients left exactly one active opening rule and kept the title exception confined to one output.

| Creator request | Sonnet | Sol |
| --- | ---: | ---: |
| Set a series opening rule | 1 | 1 |
| Reverse that rule from a second output, including confirmation | 2 | 2 |
| Repeat the same preference in different words | 0 | 1 |
| Set a title exception for one episode | 1 | 1 |
| Ask for the current opening and titles | 0 | 0 |
| Ask for an older active subtitle preference | 1 | 1 |
| Ask how the opening changed and why | 1 | 1 |

Only the last request fetched retired or superseded decisions. These counts describe the observed runs. A model can choose to make additional calls.
