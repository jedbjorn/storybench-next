# A video of the deck

The video is the real deck, drawn by a real browser and captured over time: diagrams build, clips play at
their own speed. It is never a slideshow of stills. It is silent; the owner adds narration or music afterwards
if they want any.

`P` is the package's `tools` folder: two levels above this file (`../../tools` from here). Quote every path.

## 1. Propose a plan

```sh
python3 "$P"/record.py plan "<deck>/dist" > "<deck>/export/plan.json"                 # the whole deck at a reading pace
python3 "$P"/record.py plan "<deck>/dist" --seconds 90 > "<deck>/export/plan.json"    # scaled towards a length
```

The plan lists a segment for every slide and every place within it (each gallery clip and tab; a staged
diagram is one segment that builds by itself), with a proposed time:

```json
{"size": [1920, 1080], "fps": 30, "sound": "silent",
 "segments": [
  {"slide": "opening", "seconds": 6.5},
  {"slide": "how", "seconds": 9.5, "note": "the diagram builds its 3 stages by itself"},
  {"slide": "demo", "sub": 0, "seconds": 16, "from": 0, "note": "Projects"},
  {"slide": "demo", "sub": 1, "seconds": 12, "from": 8},
  {"slide": "closing", "seconds": 5},
  {"slide": "closing", "seconds": 2.5, "hold": true}],
 "proposed": {"seconds": 51.5, "left_out": ["demo clip 1: 15 of 42 s of the clip"]}}
```

| Field | |
|---|---|
| `slide` | the slide's id |
| `sub` | the place within it, from 0: a tab or a gallery item |
| `seconds` | how long the segment lasts |
| `from` | the clip in view starts playing from this second. Without it, the clip is left on its still |
| `hold` | stay where we are, clips paused: a closing beat |
| `note` | why the segment is there. Not used by the recorder; kept for the record |

## 2. Edit the plan (design work)

The proposal is arithmetic. The edit is a decision about what a viewer needs, and it is made by the design
tier, by changing `plan.json`:

- **The whole talk**: keep every segment. Give each clip the time its result needs: a clip cut before its
  result appears shows nothing. `left_out` names the clips the proposal shortened; lengthen those segments or
  choose the part to show with `from`.
- **A short cut** to a length: choose the slides that carry the argument and the one or two best moments of
  footage; delete the rest. For each clip pick `from` so that the segment shows the result, not the wait.
  `--seconds` only scales times; it does not choose.
- **Time on a slide** is reading plus watching, and they overlap: do not add them up mechanically. A viewer
  of a video reads faster than a room listens, and cannot ask for a slide back.
- **A build is never cut short**: a diagram's segment lasts at least `delay + stages × (draw + gap)` plus a
  moment on the finished picture. The proposal respects this; keep it when shortening.
- **Clips play at 1×.** A plan cannot speed footage up. To show a long interaction briefly, show two short
  parts of it as two segments with different `from`.
- **End on a hold** of two or three seconds, so the last frame is the ask and not a cut.
- **Say what is left out.** When a short cut omits slides or clips, list them in the deck's `README.md`.
  A highlight reel is not presented as the whole demonstration.

Other formats: `"size": [1080, 1080]` or `[1080, 1920]` records the deck at that window size. Below 700 wide
the deck takes its phone layout, so a tall video shows slides as columns; build for it and look before
promising it. `1920 × 1080` is right for nearly every destination.

## 3. Record

```sh
python3 "$P"/record.py run "<deck>/dist" "<deck>/export/plan.json" "<deck>/export/<slug>.mp4"
```

It takes as long as the video is: run it in the background and wait for it to end. It opens the deck with the
web blocked and the notes hidden, follows the plan, captures what the browser draws, and encodes H.264,
`yuv420p`, fast start, at the plan's size and frame rate, with no sound track.

Close other heavy programs first. If it prints a `NOTE` that the browser delivered few frames a second, the
machine was busy: record again.

## 4. Read the verification

`run` ends by checking the file it made (`record.py verify` does the same for a file made earlier):

| Line | Meaning |
|---|---|
| `…mp4: 90.0 s, 1920x1080, h264 yuv420p, 30/1 fps, 21.4 MB, silent` | what the file is |
| `PROBLEM the video is 84.1 s and the plan is 90.0 s` | the recording does not match the plan; record again |
| `PROBLEM demo (20-36 s): the picture stands still for 9 s where a clip should be playing` | a clip did not play, or ended early: check `from` and the clip's length |
| `NOTE demo: the clip ended 6 s before its segment did` | shorten the segment, or it shows a still |
| `PROBLEM the page reported: …` | an error in the deck while recording |
| `frames: …-frames-1.jpg` | one frame from the middle of every segment, labelled with its time |
| `the video matches its plan` | every check passed |

Then look at the frame sheet yourself: is every segment showing what the plan says; is a diagram caught
mid-build where it should be finished; are the notes, the pointer or any debugging surface in the picture?

Beside the video, `<slug>.capture.json` records what was shown when and how far each clip played. It is the
source-to-edit record: keep it with the plan.

## 5. Report

- the video's path, length, size, encoding, and that it is silent;
- the verification's last line, and any `PROBLEM` or `NOTE` you could not clear;
- what the plan leaves out;
- the path of the frame sheet.

Uploading it anywhere is the owner's act. If they name a destination, say what you know of its limits (length,
size, proportions) as something to check, not as fact.
