# {{project}}

One line on what this project is about.

## Layout

```
{{project}}/
├── source/                      raw footage and other material as it arrived; never edited here
├── assets/graphics/             title card, chapter cards, callouts and clips made for reuse
├── assets/montage/, broll/      only with the clips skill: other people's clips and pages (src/) and what was built from them
├── content/YYYY-MM-<slug>/      one video in the making (a draft)
│   ├── paper-edit.html          the review page: open this first
│   ├── rough-cut-vN.mp4         the cuts
│   ├── thumbnails/              headshot.jpg (picked by the owner) and the chosen thumbnail
│   ├── edit/                    the edit as data, kept out of the way: paper-edit.json, paper-edit-notes.json,
│   │                            overlays.json, mask-boxes.json, reel.json, scripts written for this video
│   └── work/                    intermediates that can be made again (audio, transcript, working copy, renders)
└── published/YYYY-MM-<slug>/    what goes online: the video, thumbnails, upload text; made by the publish skill
```

Raw footage comes in to `source/`, the draft skill turns it into a draft under `content/`, the owner picks their
headshot from it, and the publish skill packages the approved draft into `published/`. Options that are not
chosen are deleted; after release `work/` is cleared.

## The recording

Clips, lengths, where each starts in the joined recording, audio tracks, where the camera is in the picture.

## The cut

Build commands, run from the video folder. Which file every render is cut from.

## What is blurred

What, from when to when; what was searched for and not found; what is on screen and not covered.

## Transcript spellings

How the transcriber spells the names in this recording (phrases in the paper edit must use them).

## The release

What is in `published/`, which thumbnail was chosen, how to rebuild the Short.
