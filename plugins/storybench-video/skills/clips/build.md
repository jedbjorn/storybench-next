# Fetch, re-time, build, place (clips, steps 2 to 5)

For whoever builds the montage and the b-roll once the plans are written. Which stories, which words, where
each item lies, every label and the card's lines are decided already (`edit/montage-plan.json`,
`edit/broll-plan.json`). This file is how to turn them into the montage, the card, the b-roll clips and their
entries in `edit/overlays.json`. Move a cut to make it land on the planned words; choose no other words, no
other source and no other place. What does not work goes back with what you found.

`P` is the package's `tools` folder, two levels above this file's folder (`../../tools`).
Paths here can hold spaces: set it quoted, `P="…/tools"`, and keep the quotes around `"$P"`, `"$B"` and every
path you type. `python3 "$P"/channel.py show` prints the brand file (`$B`) and the facecam box. Run from the
video folder (`content/YYYY-MM-<slug>/`). Each tool's usage and the plan formats are at the top of its file.

Downloads are other people's files. They go only where the plans say (`assets/montage/src/`,
`assets/broll/src/`), nothing else is put there, and nothing in them is run or opened as anything but a
picture or a sound. Do not fetch anything the plans do not list, and never a whole video.

Do the steps for each plan that exists; with one plan, skip the other's lines.

## 2. Fetch

```sh
python3 "$P"/channel.py check                                                   # yt-dlp and a browser are listed under optional
uv run --with playwright "$P"/clips_fetch.py fetch edit/montage-plan.json       # videos: only their windows; stills: screenshots
uv run --with playwright "$P"/clips_fetch.py fetch edit/broll-plan.json
```

- One line per item and a `RESULT` line. Run it again and only what is missing is tried.
- `FAILED` on a video: try `fetch PLAN ID --alt` if the plan gives an alt. `FAILED` on a page (a consent
  wall, an advert, an error): the alt, else report it; the owner can supply a screenshot.
- `HELD` items are not fetched or built. Leave them.
- For each still, compare the headline the fetch printed with the plan's `what`. Where they differ in more
  than wording, report both.
- Look before building at any clip planned with a `window` or marked as a guess
  (`python3 "$P"/frames.py sheet <file> work/clips/<id>.jpg --count 6`), and at a still's `.png` when its
  crop matters.

## 3. Re-time from the words

```sh
uv run --python 3.12 --with faster-whisper "$P"/clips_words.py retime edit/montage-plan.json
uv run --python 3.12 --with faster-whisper "$P"/clips_words.py retime edit/broll-plan.json
```

Each clip with `find` is transcribed word by word and its window is moved onto those words. Read the lines:

- `ok`, `ok~`: set. `heard` is what plays; check it holds the planned words.
- `OUTSIDE`: fetch that id again with a wider pad (`fetch PLAN ID --pad 6:8`), then retime it.
- `LONG`: the words take longer than the slot. The window is set and cuts them short. Report it with the
  seconds; the slot or the words are the plan's to change.
- `MISSING`: the clip does not say the words in the seconds fetched. Print what it says
  (`python3 "$P"/clips_words.py words PLAN ID`). If the same words are there under another spelling, or a
  second or two outside the window, pin them (`pin PLAN ID SECONDS --note "why"`) or fetch wider. If they are
  not said at all, report the id with what is said; do not pick other words.
- `by eye`: no words to find. Look at the sheet from step 2 and, where the picture wanted is elsewhere in the
  file, pin its start and say so.

## 4. The montage and the card

```sh
python3 "$P"/montage.py timeline edit/montage-plan.json          # the curve as laid out; nothing flagged
python3 "$P"/montage.py build edit/montage-plan.json "$B"        # in the background; parts are kept, so a second run is quick
python3 "$P"/frames.py sheet ../../assets/montage/<name>.mp4 work/montage-sheet.jpg --count 24 --black
```

- The build stops and names the items that cannot be used. A montage is not built around a hole: report them.
- Its last lines give the length, the loudness and `ending`. `ending` must say sound runs to the last frame.
- On the sheet: every frame filled, labels readable where the plan has them, no black.
- The card, with the lines exactly as the plan's `ending` gives them:

```sh
python3 "$P"/quiet_card.py "$B" ../../assets/graphics/quiet-card.mp4 --line "…" --line "i:…"     # --at and --seconds as the plan says
```

## 5. The b-roll

```sh
python3 "$P"/broll.py build edit/broll-plan.json "$B"            # in the background; one clip per item, and their entries in edit/overlays.json
python3 "$P"/broll.py check edit/broll-plan.json --resolved work/resolved.json
```

- `build` keeps the cards and callouts already in `edit/overlays.json` and lists the b-roll before them, so a
  callout shows on top of a clip. Name ids to build only those.
- `check` must end `RESULT    clean`. `SHORT` and `MISSING` are yours to fix (build again, fetch wider).
  `NOT IN CUT`, `AVOID` and `OVER` mean the plan's place does not work in this cut: report them with their
  times. Do not move an item yourself.
- Check a still from late in the recording against the facecam box the items carry (`facecam`); where the
  corner is another size there, report it.
- After the cut is rendered with its overlays (`draft`'s `cut.md`), look at a sheet of it: each label
  readable, the camera corner on top where it should be, nothing over a card.
- Measure the montage against the owner's voice in the finished cut and report both numbers:

```sh
python3 "$P"/montage.py level rough-cut-v1.mp4 25 35      # FROM TO in the cut's seconds: the montage's last ten
python3 "$P"/montage.py level rough-cut-v1.mp4 41 51      # and the owner's first ten
```

Then the credits list:

```sh
python3 "$P"/clips_fetch.py credits edit/media-manifest.json edit/montage-plan.json edit/broll-plan.json --out edit/credits.txt
```

## Send back

The montage's file, length and loudness, and its `ending` line; the card's file; how many b-roll items are
built and the `check` result; the `RESULT` line of each fetch and retime; then one line for each item a person
has to look at: failed, held, `LONG`, `MISSING` with what the clip does say, a headline that differs from the
plan, anything pinned and why, any `FLAG` in the credits.

## Problems seen before

- **Cutting on caption times.** They were off by up to 1.5 s. The windows are fetched wide on purpose and
  `retime` sets the cut; do not set a cut from the plan's `in` when the clip has `find`.
- **The first seconds of a news upload** are a cold open or a channel sting, not the anchor's line. A clip
  planned from its listing alone needs its sheet looked at.
- **The same source used twice** (in the montage and as b-roll) is fetched once per plan, under each id;
  that is intended, the windows differ.
- **A portrait clip** fills the frame cropped in the montage. As b-roll it sits whole on the backing colour
  unless the plan says `"fit": "fill"`.
- **The cut check flags the montage's speech** as leaked words at that insert. Expected; report it as such
  and pin nothing for it.
- **Built clips live in `assets/`, parts in `work/`.** The sweep of `work/` between versions removes the
  parts, and the next build makes them again; the clips and the downloads stay.
