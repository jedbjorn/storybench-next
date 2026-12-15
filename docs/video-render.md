# Render a saved video timeline

Use `render_video` to turn a saved timeline revision into a local MP4. Supply
the production ID, timeline name, exact revision, fresh render name and output
dimensions. The same renderer handles landscape and portrait. For example, a
small landscape draft at 25 frames per second uses these inputs.

```json
{
  "projectId": "<production ID>",
  "timeline": "rough-cut",
  "revision": 1,
  "name": "rough-cut-r1-landscape",
  "width": 320,
  "height": 180,
  "fps": 25
}
```

A portrait draft could use a fresh name and a 1080 × 1920 canvas. Each cut fits
inside the canvas with its display aspect ratio preserved and black padding as
needed. The renderer follows the saved segment order. Each range starts at
`src[0]` and ends before `src[1]`, in source seconds. Output boundaries use the
nearest frame to the running total of selected time. The timeline's headline,
detail and visual fields remain editorial guidance. The result lists segment IDs
with visual guidance so it can be checked against the actual composition.

## Pictures, crop, mask and mute

For each segment with a duration and no source range, supply a finished PNG
in `layouts`, for example `{"segment":"title","picture":"Assets/title.png"}`.
The image fills the interval with silence. On a segment with a source range,
a picture replaces the video while the original or alternate narration plays.
Use an opaque PNG at the canvas aspect ratio for predictable results.
The renderer fits the whole image and checks the picture's identity again
during verification. Finish any crop or privacy treatment in the PNG before
using it. The renderer rejects missing inserts and crop or mask settings on
a replacement picture.

Add a `layouts` entry for a segment that needs explicit treatment. Crop and mask
coordinates are integer pixels measured from the top left of the oriented source
frame. A mask fills its rectangle with black before cropping and scaling. It
covers the same rectangle throughout the segment. Split the timeline where the
framing or visible content changes.

```json
{
  "audio": "source",
  "layouts": [
    {
      "segment": "screen-demo",
      "crop": { "x": 320, "y": 120, "width": 1280, "height": 800 },
      "masks": [{ "x": 340, "y": 140, "width": 400, "height": 56 }]
    },
    { "segment": "silent-insert", "mute": true }
  ],
  "proofTimes": [0.8, 24.4, 57.0]
}
```

The first audio track in the video is the default. Use `audio: "alternate"` to
choose the first audio track of the timeline's synchronized alternate input, or
`audio: "mute"` for silence. Each included audio interval follows the same
source clock as its video interval. Audio is resampled to 48 kHz stereo and
encoded as AAC once for the assembled draft. Mono audio is duplicated to
both stereo channels to retain the original per-channel level. A video with no audio gets a silent
track.

## Render a revision

Use `inheritFrom` with the name of a previous render from the same timeline
to carry forward its canvas, frame rate, audio mode, brief binding and layouts.
Choose a new render name and the exact revised timeline version. An override
applies only to the fields it supplies.

```json
{
  "projectId": "<production ID>",
  "timeline": "rough-cut",
  "revision": 2,
  "name": "rough-cut-r2-landscape",
  "inheritFrom": "rough-cut-r1-landscape",
  "layouts": [{ "segment": "screen-demo", "mute": true }]
}
```

Layouts follow segment IDs through reorders and trims. Removed segments drop
out. Use an explicit `null` to clear a picture, crop, mask list or mute setting.
An inherited picture keeps its recorded identity. To adopt a replaced file,
explicitly supply the picture path again. A new source or an expanded masked
range can require explicit crop or mask settings. If a revision reuses source
time that was previously protected, it checks that the new selection preserves
or explicitly updates those protections. Proof frames are sampled for each
revision. Set `proofTimes` to choose output times for that revision.

The renderer automatically reuses matching encoded segments within the
production, even without `inheritFrom`. Reuse requires matching media
identities, source intervals, canvas, frame rate, rounded segment frame
count and render treatments. Editorial notes can change while those settings
stay the same. Reordering can change which segment rounds up by a frame. A
changed trim, picture, audio binding, mask or crop can require encoding that
segment again. The result reports `reuse.encoded`, `reuse.reused` and
`reuse.total`.

The renderer checks cached segment bytes against the recorded SHA-256 before
assembly and encodes a fresh segment if a cache entry is missing or damaged.
The cache under `.storybench-video/render-parts/` retains up to 768 segments or
4 GiB. Every revision assembles, verifies and publishes its own MP4 and proof
manifest.

## Verify and register the draft

The tool creates `Drafts/Video/<name>.mp4` and returns that relative path for
`register_artifact`. Under `Work/Video/Renders/<name>/`, the render manifest
records the source timeline revision, explicit composition settings, frame
ranges, media properties and SHA-256 hashes. The adjacent PNGs come from the
encoded MP4. The default samples up to 12 segments. Supply `proofTimes` in
output seconds to choose specific frames or an empty array to omit them.

Use `verify_video_render` with the production ID and render name to recheck the
saved timeline and media identity, decode the complete MP4, verify its streams
and timing, and compare the MP4 and proof images to their recorded hashes.
Watch and listen to the draft to assess edits and check sensitive content
across the entire sequence. Use the existing review workflow to select a draft
or stage a release.

The renderer uses local FFmpeg and ffprobe with the seekable `fd` protocol,
libx264, AAC and the aspect-preserving `scale` filter. It accepts SDR MP4, MOV,
M4V, MKV and WebM sources in the supported codecs. Alternate audio can also use
M4A, WAV, MP3 or FLAC. A render can contain up to 500 cuts and six hours of
selected footage. Choose even dimensions and a frame rate from 1 to 60 that
divides 48,000, including 24, 25, 30, 50 and 60.

Keep the project's `Work` and `Drafts` directories on the same volume so the
finished MP4 can be published atomically. During assembly, disk use includes
the cached segments, temporary assembly copies, and final MP4. PCM audio in
segment files uses about 110 MiB per 10 minutes. The assembly copies are
removed after assembly. MCP clients that request progress receive updates by
render phase and by segment, and cancellation stops the running local FFmpeg
process.
