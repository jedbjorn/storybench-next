---
name: storybench-slides
description: Use Storybench and the Arch presentation pipeline to outline, build, review or export a deck. Use also for turning an existing Storybench video into slides.
---

Call Storybench's workspace_overview, then project_context on the selected project.
Use its shared story and assets. Read style and unresolved feedback for slide work.
When converting a video, use the transcript for speaker notes and preserve footage.

Call pipeline_skill with the project ID, mode slides, and only the step you need
(setup, brand, outline, footage, build, export). Follow the returned skill file and
handoff guidance. Resolve CLAUDE_SKILL_DIR as the directory of the returned file.
Use the equivalent OpenCode subagent only when authorized by the user and profile.
Keep design decisions distinct from bulk build and check loops. Respect privacy
settings. Register review images or the draft deck and the requested exports.
Leave approvals and delivery to the creator.

For requested thumbnails or slide graphics, check project_context scope options
and reuse existing work. Save each distinct option under Assets. Call
register_artifact with option title and source local for a JPG proof or canva
only for a genuine, locally saved Canva export. Include an approved Canva edit
URL and one-based page if available. Canva is optional through your connector
after opt-in. Never upload automatically. Share only explicitly approved artwork
and public copy. The creator picks the option in Storybench. Keep alternatives.
