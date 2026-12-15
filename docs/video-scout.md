# Scout silent video

Use `video_scout` to look at project footage without transcribing or sending
audio. The tool returns source paths, durations and sampled frame timestamps.
Set `preview: true` to include one annotated JPEG contact sheet. Each populated
cell is labeled with its number and decoded source timestamp. The accompanying
sample ID ties that cell to the source file version and timestamp.

## Ten-second snapshots

Grid mode samples the first available frame in each ten-second slot. It starts
at source second zero and samples the same way even when a scene stays still.
Each page has ten cells in two rows of five. Cells are numbered left to right,
then top to bottom. Numbering continues across pages and across clips in the
supplied order. Cells without a decoded frame stay blank.

```json
{
  "projectId": "<production ID>",
  "sources": ["Source/silent-footage.mp4"],
  "mode": "grid",
  "page": 2,
  "preview": true
}
```

With a long single clip, page 2 starts with cell number 11, at the slot for
source second 100. The label shows the frame's actual timestamp if the first
frame in that slot falls slightly later. The response includes the requested
page, available pages and slot count. Choose another page directly to inspect
a later part of the footage without generating the earlier pages.

## Overview and follow-up

The default overview makes a ten-cell budget cover as many supplied sources as
possible. When there are more clips than cells it spreads selections across the
input list, gives longer recordings more weight and reports how many clips were
omitted. A single representative frame per long clip is taken at varying
positions across the selected clips. Within a short span it
checks low-rate visual differences and favors frames near stronger changes.
For long clips it seeks to distributed times without analyzing the whole file.
Choose an overview `limit` from 1 to 16. The overview samples are partial
evidence for an arc.

To look closer, specify `focus` with `start` and `end` in source seconds. With
several scoped sources, include the chosen relative path in `focus.source`.
Grid paging starts at the focus start when a focus range is supplied.

```json
{
  "projectId": "<production ID>",
  "sources": ["Source/silent-footage.mp4"],
  "focus": { "start": 103, "end": 122 },
  "limit": 6,
  "preview": true
}
```

Use the listed sample IDs and timestamps when discussing the visible sequence.
Inspect surrounding ranges before turning a representative sample into an edit
point. The contact sheet can miss events between snapshots. It supplies no
dialogue, sound cues, identity judgments or full-footage privacy review.

The tool opens local production files through guarded file descriptors and checks
their identity before and after sampling. A scoped arc worker uses only the
captured sources for its round. When calling from a general production chat,
specify up to 50 project-relative MP4, MOV, M4V, MKV or WebM sources. A recent,
bounded index of source timestamps is stored per production. Preview images
remain in memory and are sent only when the call requests them.
