---
name: storybench-video-setup
description: Set up a video workspace in Storybench.
---

# Set up a video workspace

Use the shell and check from `pipeline_skill`. Use the returned inspect
command for an existing workspace. After running init in a new workspace,
use `channel.py show --json` there to read the profile and brand.

Confirm only missing choices with the creator. Check audience, language,
glossary, audio track, facecam coordinates, sensitive text and delivery format.
Respect the effective style. Use `channel.py specimen BRAND.json FRESH_DIR`
to verify typography and contrast for custom graphics. Leave optional channels
and downloads off until requested. Keep drafts and source files separate.
Use `import_source` with absolute paths to move recordings into Source
immediately. Report the final paths, skipped entries and any originals left
in place. Never copy footage into the workspace yourself.
