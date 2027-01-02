# Explore story options

Open a video or slide deck and go to **Story**. The **Project brief** sets shared direction. **Production notes** and **Story beats** belong to the selected video or deck. You can write it yourself, ask the agent for options, or combine both approaches.

## Ask for options

Choose **Suggest story options**. Review the message in the Agent sidebar, add any requirements and send it. The agent considers your current Story and [creative decisions](creative-decisions.md).

- **Slide deck** — Start with the brief. For example, “Pitch two structures for a five-minute talk. Compare opening with the result against opening with the question.” The coordinator can suggest deck structures without footage, a transcript or a video worker.
- **Video** — Add a recording, timed transcript or existing cut. Try “Pitch three ways to tell this story in one minute. Keep the surprising correction and the limitation. Stop before making a cut.” Specify the spoken language if needed. Storybench can [check for audio and transcribe locally](video-ingest.md). A proposal round uses one research worker from your [delegation preset](agents.md#choose-who-does-the-work).

## Plan long videos and companion shorts

In a video production, choose **Long videos**, **Shorts** or **Both formats** beside **Suggest story options**. Import the footage once. For example, ask “Plan two long episodes and a series of five shorts from this shoot. Give each short a hook and a payoff that work on their own.”

**Both formats** requests three long-video plans and three shorts plans in one research pass. Each option can cover a whole series. You can choose long plan A and shorts plan C. The two lists share the footage, production notes and project brief. Each keeps its own choices, edits, file links and previous versions.

Story shows a format switch only when both formats have proposals or written beats. Existing video beats belong to **Long videos**. An untouched template stays hidden when you only request shorts. For a series, **Make draft** lets you pick which video to draft.

## Compare and refine

1. Open **Proposed options** in **Story**. Each card shows the pitch. Select one to preview the opening, ordered beats, ending and reasoning. Choose **Compare** to read alternatives side by side. **More options → Download .md** saves a copy.
2. Use **Discuss** to ask about the trade-offs or **Refine** to prepare a revision request. Try “Take the opening from B and the close from A. Save one revised pitch and explain what we lose.” Review and send the message. A revision creates a new round. Use the round selector to revisit earlier options.
3. Choose **Use these beats** to turn the opening, beats and ending into editable Story beats. If you have written beats, review the replacement before confirming. The options collapse and your brief stays intact. For video, **More options → Use sources only** keeps your written beats and selects the proposal’s source material.
4. Like more than one? Tick **Pick** on two or three cards, then choose **Use 2 options** or **Use 3 options**. For video, each option stays a complete plan and becomes its own numbered video, so **Make draft** lets you pick which one to draft. For a deck, the options join in order as one Story. To blend ideas into a single video, use **Refine** instead.
5. Edit or reorder beats, add visual ideas and speaker notes, or remove anything you no longer want. **Make draft** prepares a message for the current video or deck. Review it and send it when ready. Your latest edits and beat order guide the draft. A transcript-only video proposal needs its matching source before rendering.

Reading, comparing and choosing options make no model calls. Choosing never starts a draft. You can **Dismiss** a round or **Clear choice** later and keep your current beats. To apply the same option again, reopen its card and choose **Reapply beats**.

For video, **More options → Explore with a stronger model** prepares a request for another design pass. It can cost more. The worker receives the saved summaries, current Story and creative direction, the transcript brief when available and your request. Storybench asks for approval even with **Allow all**. New suggestions still need a decision.

## Restore previous beats

Before replacing a nonempty Story, Storybench saves the beats, their order, speaker notes, visual ideas and file links. Select **Restore previous beats** beside **Proposed options**, choose the saved version by date, beat count and opening title, then confirm **Restore beats**. Storybench saves the current beats first and clears the proposal choice. Links to files still in this production return with the beats. Restoring leaves the brief, files, drafts and proposal rounds alone.

## For footage without speech

Ask “Look at these silent clips. Show me two different visual stories with source names and times. Tell me what you couldn’t see.” The coordinator can pass up to 50 production videos. Storybench asks before sharing unmasked samples of new footage for proposals. Confirm only for footage cleared for model review. A worker can start with one [numbered scene overview](video-scout.md) and ask for a more detailed grid. Grid pages hold ten images, one from each ten-second interval. A sample can miss events between frames. The coverage information identifies gaps and unsampled sources.

A visual-only assembly is muted, even when some files have audio tracks. Use the transcript workflow for a spoken edit. When pitching from a transcript, previews of new footage are optional. If approved, the worker can request up to three unmasked frames at cited passages. A rethink of a visual draft uses the existing rendered cut.

## What gets saved

Both formats store the proposals inside the production at `Arcs/<round-id>/A.md`, `B.md` or `C.md`. Storybench’s [Markdown renderer](../crates/video/src/arcs/document.rs) checks the structure and renders each proposal. A single-video or deck document has a title and five headings in order, **TLDR Summary**, **Open**, **Beats**, **Close** and **Why this arc**. For a series, repeat **Open**, **Beats** and **Close** for each video within the same document. Each **Beats** section requires two to eight list items. Raw HTML, external links and images are rejected. Review the facts, evidence and creative choices yourself.

The app keeps the chosen option, evidence versions, revision history and previous beats in `.storybench-video/arcs/`. Use the in-app revision flow to change pitches. A modified document, video source, transcript or prior cut can invalidate a round. A selected option stays fixed while video workers use it. Stop the job or wait for it to finish to change your decision. Only the local browser can record your choice through Storybench.

## Agent tools

In a deck chat, the coordinator reads `story_options` with the production’s `projectId` to get the latest revision. It sends two or three Markdown `documents` with that `baseRevision` for a new round. For a refinement, it includes the parent `round` and sends one to three documents. A read with `round` and a zero-based `index` returns the full pitch. For video, the coordinator uses `delegate_iteration` with scope `arcs` and can discuss or revise options with `video_arcs`.

For video, pass `storyFormat` as `long`, `short` or `both` to `delegate_iteration` with scope `arcs`. For both, the worker submits three long plans in `documents` and three shorts plans in `shortDocuments` together. Use a single format for `project_context` scope `story`, `video_arcs` refinements and draft requests. In project chat, read each format’s revision using `workspace_admin` operation `production` and supply both `baseRevision` and `shortBaseRevision` when proposing both sets.

Open the [usage report](usage.md) to compare the coordinator with each worker. The [model comparison](arc-trials.md) and [edit trials](iteration-trials.md) use synthetic material. After making a cut, the [iteration workflow](iteration.md) can skip new design and reuse unchanged shots for precise trims.
