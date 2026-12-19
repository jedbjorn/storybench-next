---
name: storybench-video-redact
description: Protect private details in Storybench.
---

# Protect private details

Use local tools on the unshared original. Inspect the profile’s privacy
patterns and confirm any uncertain exclusions. Search the transcript for
spoken details and exclude the complete passage with handles. A blur alone
cannot remove speech.

1. Run `screen_text.py read SOURCE DUMP.json` using the relevant language.
   Use `find DUMP.json --pattern REGEX --expect-hits` for known positives.
   Check sensitive regions and quick transitions by hand. OCR misses text.
2. Run `screen_text.py boxes DUMP.json -o BOXES.json --pattern REGEX`.
   Inspect the padded regions with `frames.py boxes SOURCE BOXES.json DIR`.
   Correct motion, coordinates, timing and missing entries.
3. Run `mask.py SOURCE BOXES.json SAFE.mp4` to a new name. Recheck the
   corresponding regions, entry and exit frames and OCR on the result.
   Keep the source and masks private. Bind subsequent cuts to the safe copy.
   In an episode use `privacy/work/<recording>/source-masked.mp4`, then run
   `screen_text.py read` and `audit` on it with `--workdir masked`. Keep
   `source-masked.mp4.json` beside it. The masked copy keeps every audio
   track and becomes the master: after a cut is released the creator may
   delete the original recording. For a copy made by an earlier mask.py run
   `mask.py seal SOURCE source-masked.mp4`, then scan and audit it again.
4. Check the final export again, including captions, metadata and thumbnails.
   Block delivery when masking or exclusion coverage is uncertain.
