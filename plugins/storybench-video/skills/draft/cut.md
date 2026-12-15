# The cut, the graphics, the page (draft, steps 5 to 7)

For whoever builds the draft once the paper edit is written. What stays, the order and the words on the cards
are decided already (`edit/paper-edit.json`, `edit/paper-edit-notes.json`, the card lines you were given). This
file is how to turn them into a verified cut with its graphics and its review page. Move a cut point to make
it clean; change no keep and no wording. If a keep cannot be cut cleanly, say so and send it back.

`P` is the package's `tools` folder, two levels above this file's folder (`../../tools`).
Paths here can hold spaces (a folder named "Content Creation"): set it quoted, `P="…/tools"`, and keep the
quotes around `"$P"`, `"$B"` and every path you type.
`python3 "$P"/channel.py show` prints the brand file (`$B`) and the facecam box. Run from the video folder
(`content/YYYY-MM-<slug>/`). Every file you write goes in `edit/` (specs) or `work/` (anything that can be made
again); only the cut and the review page go at the top. The source for every render is the blurred working
copy (`work/source-masked.mp4`) when the project has one.

## 5. Resolve, render, verify

```sh
python3 "$P"/cutlist.py check work/transcript.json edit/paper-edit.json work/source-masked.mp4 --audio work/audio.wav
```

One command does the round: it turns the paper edit into cut points (`work/resolved.json`), renders
`work/cut.mp4`, transcribes the cut and compares what it says with what was meant. It prints a few lines and
keeps the rest in `work/check.log`.

- A `long` line is a keep far longer than its words: it carries a pause (see below).
- A `CUT` line is a word leaked in or clipped at a cut. Under it are the words and the quiet gaps around that
  cut. Pin the cut with `start_at` or `end_at` (seconds in the recording) on that keep in the paper edit.
- Run it again until the last line is `RESULT    clean`.

The steps also run on their own (`cutlist.py resolve`, `render`, `inspect`; `verify_cut.py`) when one needs a
closer look.

## 6. Graphics

All from the brand file; pass no colours, fonts or durations of your own. The brand decides how long cards
stay and whether they have sound. The lines on them are the ones you were given.

```sh
python3 "$P"/title_card.py "$B" ../../assets/graphics/title.mp4 --eyebrow "…" --line "…" --line "i:…"       # inserted: {"section": "Title", "insert": "…"}
python3 "$P"/title_card.py "$B" ../../assets/graphics/part-1.mov --overlay --eyebrow "Part 01" --line "…"  # laid over speech at a section's start
python3 "$P"/lower_third.py "$B" ../../assets/graphics/label.png --eyebrow "…" --title "…" --stat "…"      # label for a clip
python3 "$P"/callout.py "$B" ../../assets/graphics/callout.mov --eyebrow "Correction" --text "the way a *human* would"   # slides in over the picture; --no-star and another eyebrow for a note that is not a correction
```

A callout's `from` is a tenth of a second before the word it answers; where it sits and which edge it comes
from are `--pos` and `--from` (the top of `callout.py`), clear of the facecam and of what is being shown.

When the video has a montage or b-roll made from other people's clips (the `clips` skill), build those
first as `../clips/build.md` says. Its b-roll step writes its items into `edit/overlays.json` ahead of whatever
is listed there and leaves the cards and callouts alone, so add graphics to that file, do not replace it. The
montage and its quiet card are inserts in the paper edit; the check in step 5 reports the montage's own
speech as leaked words at that insert, which is expected and not pinned.

List the graphics with any b-roll in `edit/overlays.json` (format: `overlay.py`; times are in the recording)
and render:

```sh
python3 "$P"/overlay.py work/resolved.json work/cut.mp4 edit/overlays.json rough-cut-v1.mp4 --facecam W:H:X:Y
```

The camera corner can change size part-way through a recording. Check a still from late in the recording against
the profile's box; where it differs, give those overlays their own box (`"facecam": "W:H:X:Y"`) instead of `true`.

## 7. The review page and the checks

```sh
python3 "$P"/paper_edit_html.py work/transcript.json work/resolved.json edit/paper-edit-notes.json paper-edit.html \
        --overlays edit/rough-cut-v1.mp4.overlays.json
python3 "$P"/frames.py sheet rough-cut-v1.mp4 work/sheet-cut.jpg --count 24 --black
python3 "$P"/screen_text.py audit rough-cut-v1.mp4 --expect clean --workdir work      # when a blurred copy was made
```

- Look at the sheet: every card readable, nothing over the facecam. `--black` lists any black stretch; there
  should be none outside a card's fade.
- The audit's last line must be `RESULT    CLEAN`, with the control found.
- List the video folder: only the page, the cuts, `thumbnails/`, `edit/` and `work/` at the top.

## Send back

The cut's file and its length against the recording; the check's `verify` line and the cuts you pinned; the
black stretches or none; the audit's `RESULT` line; any keep that could not be cut cleanly; anything on the
sheet that looks wrong, with its time.

## Problems seen before

- **Whisper's word times drift by up to 0.4 s around pauses.** Snapping cuts to quiet (`--audio`) fixes most;
  the check finds the rest.
- **A word after a long silence can be timed at the start of the silence** (30 s early in one take, 1.5 s in
  another), so a keep that starts on it carries the pause, or the word leaks into a neighbour. Pin `start_at`.
  If a re-transcription hears a word the cut list does not expect, test by transcribing from two or three start
  points a few hundredths apart.
- **No quiet gap at a flagged cut**: print the loudness of `work/audio.wav` in 20 to 40 ms steps around it, find
  the dip between words and pin the cut there, or report that the cut needs to move to the nearest real silence
  and drop the word (that changes a keep, so it is not yours to do).
- **Hyphenated words are split** ("plug -in"): written as one word in a phrase, `to` ends a word early.
- **A phrase used twice** needs `near` (seconds) to pick the right one; an overlay on a line used twice needs
  `section` or `keep`.
- **Sound under a card** comes out hotter than the voice after loudness normalisation; if the brand uses one,
  measure the card's stretch of the finished cut against a stretch of speech and set the gain.
- **Long renders** run in the background; prepare the graphics meanwhile.
- **A round that never finishes.** One session wrapped `check` in its own script with the tools path unquoted;
  the path had a space, the script died on its first line, and the session polled eight minutes for a "done"
  file that was never written. Run `check` directly, with `"$P"` quoted, and wait on the command, not on a
  file.
- **Disk.** Test renders and frame dumps go when they have answered their question. Never write intermediates
  outside `work/`.
