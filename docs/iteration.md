# Revising a video with delegated workers

The in-app video lead runs the workflow with the active [delegation preset](agents.md#choose-who-does-the-work). **Balanced** is the default. Switch presets beside the composer or choose **Edit presets** to change each role’s model choices, including the coordinator under **Main chat**. The selection applies across libraries on this desktop. Click the model beside Send to change the coordinator for one conversation. Workers still follow the preset.

## Decide on the story in chat

Ask for [two or three story options](arc-proposals.md) from a recording, a timed transcript, an existing cut or silent footage. The coordinator can use `video_ingest` for local speech or metadata. A single research worker drafts checked Markdown documents. Discuss them in the same chat and choose under **Story → Proposed options**. Ask separately for the cut.

The lead requests `delegate_iteration` with scope `arcs` and a proposed draft name. Pass `transcript` with optional `source`, `sources` with `glance: true` for silent footage, or `from` for a rethink. With a transcript and cleared source, optional `glance: true` permits up to three unmasked frames at citations. New footage previews need explicit approval. The proposal turn stops before production. A later request for `first-cut` or `edit` should pass the chosen `round`, a fresh name and the creator’s latest direction. Supply the synchronized source if the pitches used a transcript alone. A fully specified cut can skip proposals.

## Making a cut

For an agreed direction, ask the lead to “Make a first cut called `demo` from `Source/demo.mp4` and `Work/transcript.json`. Keep the corrected result and the caveat. Leave the draft for me to review.”

On a later turn, select a range on the draft and ask for a precise correction, or describe a larger editorial change. For example, “Take 0.4 seconds off the silence before the first line in `demo`. Keep the rest exactly as it is. Call the new draft `demo-tight`.”

A fully specified move such as “Move the fourth shot to the front, keep every other shot in order” can use `fix`. “Choose the strongest opening” calls for `edit` and a designer. Both include output review.

## Which workers run

| Request | Brief | Creative direction | Assembly | Output review |
| --- | --- | --- | --- | --- |
| Story options | Prepare or reuse and pitch | Wait for creator | Skip | Skip |
| First cut | Prepare or reuse | Yes | Yes | Yes |
| Precise fix | Reuse if available | Skip | Yes | Yes |
| Editorial revision | Reuse if available | Revise affected decisions | Yes | Yes |
| Visual redesign | Reuse if available | New treatment | Preserve timing and sound | Yes |

- **Research** and **Bulk** use Opus at medium effort, then Sonnet or Sol at high effort with the default Balanced preset. Research writes a [brief with timestamped citations](video-brief.md). Assembly applies the direction to the timeline, runs checks and registers the draft.
- **Design** prefers Astra High and **Review** prefers Opus Medium with Balanced. The designer gets a compact brief and access to focused evidence. For an existing render, the designer can also receive the previous direction from local chat history. The render name, output hash, production and brief revision must match. Current feedback takes precedence. Deleting the originating chat removes the stored report.
- The reviewer has to call `video_review` on the assigned output. Storybench checks that the receipt refers to that file and records the frame numbers. The review report can still recommend changes. Completing this stage never marks a draft accepted, resolves creator notes or publishes a video.

The [delegation settings](agents.md) control which available models run each role. A workflow checks every required route before starting. If an assigned worker stops, fails, reports a blocker or omits required evidence, downstream stages stop. A fresh request can recover a saved brief or timeline. Failed jobs do not trigger automatic substitutions or retries. Use **Edit presets** to change the models for a role. Ordinary delegation uses those same choices.

The in-app lead starts the sequence with `delegate_iteration` and calls `wait_for_workers` without IDs. The stages run in order, within the same sidebar turn. Storybench [delivers results and flags quiet workers](agents.md#what-happens-while-a-worker-runs) so the lead can yield between requests. The lead can collect a full report with `agent_status`. The stage-specific Storybench tool lists keep the full transcript tool out of design and review. This narrows the ordinary handoff. A provider's own file tools, plugins and permissions still apply. The selected providers may receive production data, including actual review frames.

## Edit and review tools

In a regular video chat the lead can request a specific operation through `manual_video` without parameters for its schema, then supply those parameters to execute it. Assembly workers and standalone clients see the direct tools.

To map creator feedback to an edit, call `video_revision` with the project ID, `from` set to the prior render name, and an output `start` with optional `end`. The result includes stable segment IDs, neighboring IDs, source and output times, layouts and IDs of open timed notes. A time on a join belongs to the later segment. Query `project_context` with scope `feedback` for the notes themselves, including untimed comments.

To render a change, pass a fresh name and only the affected IDs. This example changes one source range.

```json
{
  "projectId": "PRODUCTION_ID",
  "from": "demo",
  "name": "demo-tight",
  "patches": [{ "id": "s1", "src": [5.4, 9.4] }]
}
```

A patch can also change an insert's `duration`, supply a finished PNG `picture`, set `mute`, move a segment using `after`, or remove it using `remove: true`. The tool checks brief exclusions and joins before saving the timeline. It inherits the prior render settings, encodes the necessary segments, verifies the assembled file and registers a separate draft. The same timeline revision can have multiple visual treatments.

For insertions, explicit privacy masks, crop changes or reviewed exceptions to the automatic audio checks, use [video_timeline](video-editing.md) and [render_video](video-render.md) with `inheritFrom`. Pass the bound brief when rendering the first draft. A saved timeline edit and its export are separate steps. If encoding fails after the edit, inspect the saved head and pass its `revision` explicitly to `video_revision` with the original `from` and any necessary layout overrides. Avoid applying the same timeline edit twice.

`video_review` checks the MP4 hash, full decode, frame and audio timing, proof hashes and current input identities. It returns up to three actual frames per request. Supply `times` in output seconds to inspect other points. The report compares segment settings with the parent, measures audio at up to twelve boundaries, compares source and output RMS levels, and checks exclusion windows. It maps claims to selected source ranges using the brief's citations. A matching timestamp cannot tell you whether the narration is persuasive or a graphic misstates a figure. The creator should watch and listen before accepting.

## Trying an older production

Keep a separate working copy of the project. Preserve the source, transcript, both plans, graphics and original exports. Use [the plan comparison command](revision-benchmark.md#compare-two-existing-plan-files) to count possible reuse. Import the original plan with `video_timeline`, bind the correct media and supply the actual graphics and masks as layouts. Render, register and inspect that baseline first. A standalone MP4 or a legacy plan alone does not establish a reusable Storybench render. Textual visual notes describe intent and cannot reconstruct custom animation or compositing. Keep the original custom implementation where needed.

For a controlled comparison, run a revision from that baseline and build the same target from scratch in a separate production. Use the same source, brief, privacy rules, models and effort settings. Download [production usage](usage.md) and compare lead and worker totals, cache reads and writes, and coverage. Review the two outputs without version labels. Check the facts, protected content, word endings, order, pace, graphics and audio. Keep both drafts available for the creator's choice.

See [the four-model arc comparison](arc-trials.md), [worker trials](iteration-trials.md) and [render reuse measurements](revision-benchmark.md) for what has been tested.
