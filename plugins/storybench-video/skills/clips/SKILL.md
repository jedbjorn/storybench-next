---
name: storybench-video-clips
description: Select clips and cutaways in Storybench.
---

# Select clips and cutaways

For “all Shorts” or a batch revision, read every page of `project_context`
scope `files` with `kind: draft` and `mode: video`. Work on active cuts only.
If a Short was replaced, revise its active successor. Never restore, re-render
or recreate retired Shorts under any name unless the creator explicitly asks
for those retired Shorts. Ignore gaps in numbering and outdated plans.

Use the approved arc and resolve the intended fact or action for each beat.
Reuse existing assets. With permission, use `video_scout` for a numbered
overview of footage. Inspect a promising interval in more detail before
choosing the actual in and out points. Source IDs, timestamps and permission
belong in the edit record.

Check speech at both ends, faces, privacy, captions, audio levels and changes
of aspect ratio. Use `video_revision` to replace only affected ranges.
For a custom montage see [clip assembly](build.md), `montage.py` and
`broll.py`. Use `clips_words.py` for exact dialogue. Only use
`clips_fetch.py` for specifically authorized sources with usable rights.
Do not disclose project material or use saved browser credentials.
