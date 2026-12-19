# Local video edit workflow

Use the Storybench MCP tools for an existing production. All input paths are
relative to that production folder and source times are in seconds. Use
`project_context` with scope `feedback` when revising an active draft. Keep the
recording you edit from and its transcript in the production so later edits can
use the same inputs. For a privacy-sensitive recording that is the masked copy:
once a cut is approved the creator may delete the original, and a timeline bound
to the original keeps it out of that cleanup.

For a simple cut with a privacy-safe recording, use `video_rough_cut`. Supply a
fresh lowercase `name`, project-relative `source` and optional `transcript`,
ordered `ranges` as `[start,end]` pairs, `width`, `height` and `fps`. The tool
saves the timeline, checks the cut boundaries, then renders and registers the
draft if the checks pass. If it reports suspect cuts, inspect the saved timeline
before revising it. Use the full workflow below for crops, masks and alternate
audio.

## Set up the timeline

Transcribe locally using the speech commands from `pipeline_skill` with mode
`video` and step `draft`. The existing pipeline produces a Whisper JSON file
with word timings and a WAV for analysis. Use inputs aligned to the same
recording, with source time zero at the same instant in each. The transcript's
embedded audio pathname is informational. [Local transcription](agents.md#local-transcription)

Create a named timeline with `video_timeline`. Use a project-relative plan JSON
array from a previous edit or supply inline `change.segments`. A segment has
either a `src` pair or a positive `duration` for a silent picture insert.
Segments play in array order. The optional `section`, `visual`, `headline` and
`detail` strings carry editorial context. Supply artwork for each insert at
render time. Setting `src` replaces an insert's duration and vice versa.

```json
{
  "projectId": "PRODUCTION_ID",
  "timeline": "long-cut",
  "change": {
    "op": "create",
    "source": "Source/recording.mp4",
    "audio": "Pipeline/Video/channel/content/2026-12-demo/work/audio.wav",
    "transcript": "Pipeline/Video/channel/content/2026-12-demo/work/transcript.json",
    "plan": "Pipeline/Video/channel/content/2026-12-demo/edit/long2/plan.json"
  }
}
```

When `audio` is omitted, analysis reads the first audio track in the source.
The production WAV is useful when it already contains the intended speech mix.
The render uses source audio by default. [Render options](video-render.md)

## Measure and revise

- Use `video_transcript` with a timeline and optional `revision`. Set a short
  `start` and `end` range with `view: "words"`, or set `search` to locate a phrase
  by timestamp. A project-relative `transcript` path also works before you
  create a timeline. Add a `plan` path to include a compact page of earlier
  ranges in the same response. Timed inserts appear as `{"duration":2}` in
  their original positions.
- Use `video_audio_analysis` for the same timeline or a project-relative
  `audio` input. It measures RMS and peak dBFS from FFmpeg-decoded PCM in 20 ms
  windows, keeping the highest level across channels. Ask for a source range
  to see its levels and quiet intervals.
  Add `targets` with the times of proposed cuts. Suggestions favor nearby quiet
  intervals and check the available word timings. `thresholdDb`, `minSilence`
  and `radius` adjust the quiet threshold and search window for room tone.
- Use `video_validate_timeline` for the selected revision. It checks bounds
  against the source video duration and reports cuts inside a word or in active
  audio. It also reports unavailable audio evidence. Silent inserts count
  toward duration and `pictureInserts`. They break source continuity.
  Listen around flagged cuts
  and check intended meaning before choosing a new source time.

Reports return paginated `items` and `nextOffset` when there is another page.
For focused timeline reads, pass `segmentIds`. Apply only the changes you want
to the current base revision. Each update uses the stable ID from a read.

```json
{
  "projectId": "PRODUCTION_ID",
  "timeline": "long-cut",
  "change": {
    "op": "edit",
    "baseRevision": 1,
    "edits": [{ "op": "update", "id": "SEGMENT_ID", "patch": { "src": [12.42, 17.68] } }]
  }
}
```

Use `remove` with an `id`, `insert` with a `segment`, and `move` with an `id`.
For inserts and moves, `after` is an existing segment ID. Pass `null` to place
the segment first or omit `after` to append. An update can clear optional text
fields by setting them to `null`.

For a historical read, pass `revision`. Add `compareRevision` to see changed
inputs, segments and the number of source ranges carried over.

## Render and review

After validation, call `render_video` with the exact timeline revision, a new
draft name and the desired output dimensions and frame rate. Supply explicit
layouts for segments that need crops, masks or mutes. View the visual proofs and
listen to the cut. Use `verify_video_render` with the draft name to check the
saved render, then `register_artifact` for its `Drafts/Video/` path. [Render guide](video-render.md)

The production's `.storybench-video/timelines/` directory holds readable revision
files. Include it with project backups. The `.storybench-video/audio/` files are
regenerable measurements keyed to the input file identity. Opening the same
timeline across MCP sessions reuses the saved analysis when its inputs match.
An edited or moved source, audio or transcript file must be explicitly rebound
with `video_timeline` and a current `baseRevision`. Binding new inputs creates
a new timeline revision. Older revisions retain their original file references.
