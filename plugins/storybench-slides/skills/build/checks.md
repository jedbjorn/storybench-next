# The checks: what they print and what to do

For whoever runs the build-and-check loop: usually the Storybench build worker.

`P` is the package's `tools` folder: two levels above this file (`../../tools` from here). Quote every path.

```sh
python3 "$P"/deck.py build "<deck>"
python3 "$P"/check.py all "<deck>/dist" --out "<deck>/review"
```

Run both after every change. Stop when the second ends with `all checks passed`. Report the numbers on its
summary lines.

## What the build prints

| Line | Meaning | Do |
|---|---|---|
| `PROBLEM slide 03 demo: "heading" is missing` | a required field is absent or of the wrong kind; nothing was built | fix `deck.json` from `layouts.md` (in the outline skill's folder) |
| `PROBLEM … 'assets/x.mp4' is not a file inside the deck folder` | a file the deck names does not exist | find the file, or report it; do not point the field at something else |
| `PROBLEM … contrast of 2.9 to 1` | a brand colour will not read | report it: a brand value is not yours to change |
| `WARN … the heading is 71 characters; about 60 fit` | text over its budget; it may still fit | look at the slide on the sheets; if the check also flags it, report the field and the overrun |
| `WARN … a stand-in is still in place of real media` | a placeholder | leave it; list them in your report |
| `WARN … has no alt text` | a picture, clip or diagram without a description | report it; alt text is words |
| `NOTE fonts.display is 'X' and no file for it` | the typeface will show only where it is installed | report it |
| `built …: 12 slides, 19 states, about 18 min; 2 to look at` | the summary; states are slides plus the places within them | |

## What the check does

It opens `dist/index.html` from disk in a headless browser and visits every slide and every place within it
(each diagram stage, tab and gallery clip), finished, at 1920 by 1080, 1366 by 768 and 390 by 844.

**layout** measures each state:

| Finding | Usually means | Fix (without changing words) |
|---|---|---|
| `the content is 41px taller than the slide` | too much on the slide | re-break lines; give the frame a wider `aspect`; otherwise report |
| `"…" runs outside the slide` / `is cut off at its edge` | a long word or a line with no break | add or move a `\n`; in a diagram, move or wrap the label |
| `"…" overlaps "…"` | two blocks collide, usually inside a hand-drawn diagram or a custom slide | fix the geometry |
| `text is 8.4px; under 9.5px it cannot be read from a seat` | a label too small, usually in a diagram at 1366 wide | use `d-small` or `d-label`; fewer or shorter labels; never shrink text to fit |
| `the picture did not load` / `the clip did not load` | a wrong path, or a video in an encoding browsers do not play | re-encode: `ffmpeg -i in.mov -c:v libx264 -pix_fmt yuv420p -movflags +faststart -an out.mp4` |

The first two sizes are screens a deck is presented on: their findings are `PROBLEM`. On the phone size, small
diagram text is a `NOTE`: there the deck is read, the slide scrolls, and a diagram is a picture.

**offline** searches the built files for anything addressed to the web, then opens the deck with the network
blocked, visits every slide, starts every clip and opens the notes window. It passes with `nothing asked of
the web, nothing missing`. A finding names the file and the address; the cause is nearly always a custom slide
or a diagram that links to a font, script or image.

**runtime** drives the deck like a presenter and counts what passed:

- the arrow keys, Home and End, Page Down through every state in order, and that Shift with an arrow is left
  to the browser;
- every stage, tab and clip can be reached, and `index.html#id/2` opens that place;
- a diagram's stages start at `delay + n × (draw + gap)` within a tolerance, play once and hold;
- a clip starts after its delay, only one plays at a time, leaving a slide stops it, a clip the presenter
  paused stays paused;
- the notes window opens, follows the slide and the place within it, its buttons drive the deck, and a message
  from any other window is ignored.

A runtime failure is a fault in the deck's data (a `stages` list that does not match the diagram) or in a
custom slide's markup. If it is neither, it is a fault in the package: report the line as printed.

## The pictures

`review/sheet-<width>-<n>.jpg` shows every state at one size, labelled. Read the sheets, not the single
pictures: one image instead of forty. Open `review/shots/<width>-<number>-<slide id>-<place>.jpg` only for a state a finding
or a sheet pointed at. After changing one slide:

```sh
python3 "$P"/check.py shots "<deck>/dist" --out "<deck>/review" --only <slide id>
```

`review/check.json` holds every finding in full. Do not read it unless a printed line is not enough.

## When the browser will not start

`python3 "$P"/deck.py check --deep` says which browser was found and whether it could be driven.
`DECK_BROWSER=/path/to/chrome` names one in an unusual place. In a container running as root, set
`DECK_BROWSER_NO_SANDBOX=1`.

## What to report

- the build's summary line and each `WARN`, shortened;
- `layout: N states at 3 sizes, 0 problems`; `offline: …`; `runtime: N passed, 0 failed`;
- every field of `deck.json` you changed, and why;
- every finding you could not clear in three tries, with the slide, what you tried, and the sheet to look at.
