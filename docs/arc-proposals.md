# Choose a story before making a cut

A proposal round uses one research worker. The default Balanced preset tries Sonnet, then Sol. It uses Astra, Fable and Opus for design and output review when you ask for a cut. Use **Edit presets** in the sidebar to adjust [the coordinator and worker choices](agents.md#choose-who-does-the-work).

## Try it with a recording

1. Open a production in **Video** and add your recording. Optionally use **Story** to describe your intent or set out some beats. The agent considers these and your [creative decisions](creative-decisions.md) when pitching. Open **Arcs** and the **Agent** sidebar.
2. Ask “Pitch three ways to tell this story in one minute. Keep the surprising correction and the limitation. Stop before making a cut.” Specify the spoken language if needed. Storybench can [check for audio and transcribe locally](video-ingest.md) or reuse an existing timed transcript.
3. Compare the summaries. Select a card to read the opening, ordered beats, close and the model’s reasons. Use **Download .md** for a copy. Reading or choosing a proposal makes no model call.
4. Use **Discuss this arc** or **Refine this arc**. For example, “Take the opening from B and the close from A. Save one revised pitch and explain what we lose.” Review and send the message. This uses the coordinator. A revision creates a new round and preserves the earlier options.
5. Click **Choose this arc**. Storybench fills an empty Story or untouched template with the opening, beats and close. Your brief stays intact. If you have written beats, preview the alternatives and choose **Keep my beats** or **Replace with this arc**. Replacing also replaces notes and links on those beats. Your files stay where they are.
6. Use **Edit Story** to change the order, add detail or remove a beat. Your current Story guides the next cut. You can reapply the original proposal from Arcs. When ready, use **Make draft** in Arcs or **Draft from Story** in Story, review the message, add any timing or style instructions and send. The selection alone never starts a cut. A transcript-only pitch needs the matching source before rendering.
7. Review the actual output and leave notes. For a precise trim, ask for a **fix** on the named draft. The [iteration workflow](iteration.md) can skip new design and reuse unchanged shots.

![A Sonnet proposal with three alternative stories and the selected document](story-arcs.png)

**More options → Explore with a stronger model** prepares a request for another design pass. It can cost more. The worker receives the saved summaries, your current Story and creative direction, the transcript brief when available and your request. Storybench asks for approval even with **Allow all**. New suggestions still need a decision. **Dismiss arc selection** lets you move on. Direct instructions for an already agreed cut can skip proposals.

## For footage without speech

Ask “Look at these silent clips. Show me two different visual stories with source names and times. Tell me what you couldn’t see.” The coordinator can pass up to 50 project videos. Storybench asks before sharing unmasked samples of new footage for proposals. Confirm only for footage cleared for model review. A worker can start with one [numbered scene overview](video-scout.md) and ask for a more detailed grid. Grid pages hold ten images, one from each ten-second interval. A sample can miss events between frames. The coverage information identifies gaps and unsampled sources.

A visual-only assembly is muted, even when some files have audio tracks. Use the transcript workflow for a spoken edit. When pitching from a transcript, previews of new footage are optional. If approved, the worker can request up to three unmasked frames at cited passages. A rethink of a visual draft uses the existing rendered output.

## What gets saved

Each document lives in the production at `Arcs/<round-id>/A.md`, `B.md` or `C.md`. A scoped [MD Converter fork](../lib/md-converter/README.md) checks the structure and renders each proposal before publication. Every document has a title and five headings in order, **TLDR Summary**, **Open**, **Beats**, **Close** and **Why this arc**. Beats require two to eight list items. Raw HTML, external links and images are rejected. The checks verify structure and rendering. Review the facts, evidence and creative choices yourself.

The app keeps the chosen option, evidence versions and revision history separately. Use the in-app revision flow to change pitches. A modified document, source, transcript or prior cut can invalidate a round. A selected arc stays fixed while workers use it. Stop the job or wait for it to finish to change your decision. Agents can discuss and propose changes, while only the local browser can record your choice through Storybench.

## Measuring the cost

Open the [usage report](usage.md) to compare the coordinator with each worker. The [model comparison](arc-trials.md) and [edit trials](iteration-trials.md) use synthetic material. They show how to measure a workload without assuming the same savings on your footage.
