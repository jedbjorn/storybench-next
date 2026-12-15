---
name: storybench-slides-build
description: Build and prove a live deck in Storybench.
---

# Build and prove a live deck

Use the approved outline and existing deck.json. Keep editable sources
separate. Choose a new OUT under Drafts/Slides and run
`build.py DECK --out OUT`, then `check.py all OUT --out REVIEW` with a
fresh REVIEW outside OUT. Inspect the sheets, small screens and actual
stages. Check overflow, timing, speaker notes, links and offline playback.
Fix problems in the source and rebuild. Report remaining concerns.

Read only the relevant references for [layouts](../outline/layouts.md),
[diagrams](diagrams.md), [motion](motion.md) or [checks](checks.md).
Register OUT/index.html with its companion assets intact. Apply feedback
to the affected slides and keep earlier versions for comparison.
