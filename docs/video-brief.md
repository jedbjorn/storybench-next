# Reuse a grounded video brief

Use `video_brief` to hand the retained facts and editorial decisions from a
transcript pass to design and QA. A named brief belongs to one Storybench
production and one local transcript file identity. Any timeline revision in
that production with the same transcript can use the brief.

## Save the transcript pass

Use `video_transcript` to read relevant passages. Save the short facts and
constraints that affect the cut, titles, overlays or review. Each entry has
a `cite` array of one to three short verbatim excerpts, with `start` and `end`
in source seconds. Pick a narrow range that contains each excerpt.

| Kind         | What to provide                                                                                                                                  |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `claim`      | A concise `text` summary and its evidence.                                                                                                       |
| `correction` | The corrected `text`, its supporting `cite`, and `supersedes` evidence for the earlier statement.                                                |
| `private`    | The range to omit and a short quote contained in it. The optional `reason` can be `personal`, `confidential` or `creator-request`.               |
| `avoid`      | A range to omit for an editorial reason. The optional `reason` can be `false-start`, `repeated`, `off-topic`, `unverified` or `creator-request`. |

For example, the transcript pass can save a correction before a timeline
exists. Use `"timeline": "long-cut"` and optionally `revision` in place of
`transcript` when the timeline already binds the transcript.

```json
{
  "projectId": "PRODUCTION_ID",
  "brief": "editorial",
  "transcript": "Work/transcript.json",
  "change": {
    "entries": [
      {
        "kind": "correction",
        "text": "Four jars spoiled.",
        "cite": [{ "start": 5, "end": 6, "quote": "Four jars spoiled." }],
        "supersedes": [{ "start": 0.9, "end": 1.8, "quote": "Three jars spoiled." }]
      }
    ]
  }
}
```

The tool checks the quotes against the timed transcript and records matching
word timestamps for approved evidence. For older transcripts with segment
timings, it records the enclosing segment. It preserves the supplied windows
for private, avoid and superseded passages. Those passages are stored and
returned as timestamps and optional reason codes. Public evidence that overlaps
an excluded window is rejected. Editors still judge whether a quote supports
the proposed summary and whether it is fit for the intended audience.

## Give design and QA a focused read

Call `video_brief` with `projectId`, `brief` and the target `timeline` and
`revision`. Reads default to eight entries. Use `kind` and `search` to focus the
read, and pass the returned `nextOffset` as `offset` for another page. The default
response shows approved summaries and timestamps. Set `includeQuotes: true`
when reviewing the support for a specific claim. A read with only `projectId`
and `brief` uses the saved transcript binding, which also works before the edit
exists.

The brief keeps omitted passages out of its design response. The original
transcript and footage still contain those passages. Keep the pre-pass and raw
transcript with the editor, and give design the brief. Audition edits around
omission windows and check privacy in the rendered draft. [Video editing workflow](video-editing.md)

## Refresh a brief when its source changes

If the transcript was edited or is unavailable, or a requested timeline uses
a different transcript, the read returns `stale: true` and a reason. Save an
updated brief with fresh evidence and `change.baseRevision` set to the returned
`briefRevision`. The optional top-level `revision` selects a timeline revision.
The brief file lives in `.storybench-video/briefs/` inside the production.
