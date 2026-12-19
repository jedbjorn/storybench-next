---
name: storybench-video-draft
description: Plan and cut footage in Storybench.
---

# Plan and cut footage

Read the request, relevant story beats, privacy rules and open feedback first.
Use the working copy from the redact step for sensitive footage. For speech,
reuse word times or follow `pipeline_skill`'s local speech instructions.
Do not pass voice recordings to an external service.

For “all Shorts” or a batch revision, read every page of `project_context`
scope `files` with `kind: draft` and `mode: video`. Work on active cuts only.
If a Short was replaced, revise its active successor. Never restore, re-render
or recreate retired Shorts under any name unless the creator explicitly asks
for those retired Shorts. Ignore gaps in numbering and outdated plans.

When the story is open, use `delegate_iteration` with scope `arcs` if available.
Set `storyFormat` to `long` or `short` for one format. Use `both` for three
long plans and three companion shorts plans in one pass over the same material.
For a series, repeat Open, Beats and Close per video in each plan.
For `project_context` scope `story`, refinement and drafting, use the relevant
single format and respect its own choice and beat order. Draft one requested
episode at a time. If delegation is unavailable, discuss options in this session.
For recordings without useful speech use `sources` and `glance` only with
permission to show sampled frames. For transcripts keep `glance` off by
default. Let the creator refine or choose under Proposed options in Story.
A new pitch is a new round. Follow the latest Story edits when drafting.

For an agreed direction use a fresh name, the chosen round and first-cut or
edit. Exact fixes reuse the existing timeline and direction. In a manual
session, inspect only needed passages with `video_transcript`, preserve
exclusions and use `video_rough_cut` or `video_revision`. For custom assembly
use `video_timeline`, validate and render. Keep stable IDs. Inspect actual
joins and frames with `video_review`. State any unverified details.

For bespoke graphics inspect the relevant tool's usage before rendering.
Use `title_card.py`, `lower_third.py`, `callout.py` or `overlay.py` sparingly.
[Custom paper edits](cut.md) describe the separate Python cutlist format.
Keep source files, privacy masks and decisions for the next revision.
