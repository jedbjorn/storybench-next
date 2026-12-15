# How a deck behaves, and why

What the engine does by itself, so that nobody rebuilds it by hand or files a behaviour as a fault. The times
come from the brand's `deck.motion` (or a deck's own `timing`).

## Moving through it

| Keys | `updown` (default) | `linear` (for a clicker) |
|---|---|---|
| Up, Down | previous, next slide | back, forward through everything |
| Left, Right | within the slide: diagram stages, tabs, gallery clips | back, forward through everything |
| Page Up, Page Down | back, forward through everything, in both mappings | |
| Home, End | first, last slide | |
| N | the notes window | |

- One function changes slide, and every control goes through it: keys, the index, the arrows on screen, the
  notes window, the address (`#id`, `#id/2`) and the recorder. They cannot disagree.
- Keys work wherever the focus is, including on a playing video. Keys with Shift, Ctrl, Alt or Cmd are left
  to the browser, and so is anything typed into a field.
- Slides stop at the first and last; they do not wrap. Within a slide, Left and Right stop at the ends too.
- Stepping forward (Page Down, a clicker) arrives at a slide's first place; stepping back arrives at its last.
- Slides that are not showing are hidden from the keyboard and from screen readers; each change is announced.

## Builds

A diagram with stages, and a list marked to reveal, builds once on arrival and then holds:

```
stage n starts at   delay + n × (draw + gap)        n from 0
1 s, 1 s, 1 s  ->   stages start at 1, 3 and 5 s; three stages are complete at 6 s
```

The draw time is how long one stage takes; the gap is the rest after it. They are separate on purpose: a
build whose stages start every second but take two seconds to draw overlaps itself.

- Each stroke is drawn over its own measured length, so a short line and a long one both take the whole beat.
- Earlier stages stay; the finished picture stays. Nothing loops.
- Choosing a stage by hand (its label, Left, Right) stops the automatic build at once. Replay starts it again.
- Leaving the slide cancels the build; coming back starts it from the beginning.
- With reduced motion switched on, everything is complete at once. In print, likewise.

## Clips

- A clip starts by itself after `video_delay_ms`, silent, once. Its own controls stay.
- Only one clip plays at a time. Changing slide, tab or gallery item stops the one that was playing and
  schedules only the new one.
- A clip the presenter paused or moved stays as they left it; the deck does not restart it.
- Hiding the browser tab pauses everything; coming back does not start anything by surprise.
- If the browser refuses to start a clip, the still and the play button remain.
- Every clip of a `media` slide is drawn in the same frame, so that sizes compare. Tall footage in a `gallery`
  keeps its own proportions; nothing is stretched or cropped unless `"fit": "cover"` says so.

## The notes window

Opened from the deck (the Presenter button, or N), it shows the current slide's notes, the next slide, the
place within the slide, a clock and controls. The audience window stays in charge: the notes window sends
requests and shows what comes back.

- It is a second window, so it needs two displays that are extended, not mirrored.
- Opened from a file on disk, the two windows can only trust each other by identity: each message is accepted
  only from the very window that was opened, carrying a random token made for that opening. A message from
  anywhere else is ignored. `check.py runtime` proves both.
- Reloading the deck ends the pairing; open Presenter again. If the pop-up is blocked, the deck says so.
- Notes are hidden from the audience's screen. They are not secret from someone who is given the folder:
  a deck sent to a client carries its notes. `deck.py package` says so, and `--without-notes` makes a copy
  with no notes and no notes window.

## Sizes

Everything on a slide is sized in `em`, and one em is 16 pixels on a 1920 by 1080 screen and scales with the
window, so a deck looks the same on a projector and a laptop. Below 700 pixels wide the slide becomes a
column that scrolls: for reading the deck on a phone, not for presenting from one.

## Print and PDF

One slide per page, every build complete, a still in place of each clip, the index and controls left out.
A slide with tabs or a gallery prints the item that is showing; the PDF export prints the first of each.
