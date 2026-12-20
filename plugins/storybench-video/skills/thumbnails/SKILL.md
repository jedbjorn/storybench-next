---
name: storybench-video-thumbnails
description: Offer thumbnail options in Storybench.
---

# Offer thumbnail options

Work on the selected staged release. Follow the [direction guide](direction.md)
and reuse approved stills. Fill missing slots for three distinct images.
Keep existing choices. Check legibility at small size and verify private details
are absent.

Match the release format. A Short (release format `short`) gets portrait
1080×1920 (9:16) thumbnails built from 9:16 stills. Never deliver a landscape image
for a Short. Long videos keep 1280×720 (16:9). Check the dimensions of every image
before registering it.

Use Canva whenever connected unless the creator explicitly opts out.
The lead follows the [editable guide](canva.md) for new images, revisions
and missing links. Build editable pages in Canva without Canva AI or document imports. Follow the host tool permissions. Save the verified edit link in
`canvaUrl`. Download missing images and keep existing ones when adding a link.
If blocked, report pending work without local substitutes.

When disconnected or opted out, use [local JPG proofs](../publish/thumbnails.md)
or `thumbnail_set.py` for custom `thumbnail-templates/layouts.json` sets. For
a standalone release, use the tools directory from `pipeline_skill`. Run these
commands with Python, quoting paths. Choose a safe frame time in seconds and
fresh paths for the still and the final image.

```text
frames.py still VIDEO TIME STILL.jpg
thumbnail.py BRAND.json Assets/NAME.jpg --layout hero --image STILL.jpg --line "Headline"
thumbnail.py BRAND.json Assets/NAME.jpg --layout vertical --image TALL.jpg --line "Headline"
```

Use `--layout vertical` for every Short, whatever the brand's default layout. Crop
its still to 9:16 first. A channel layout for Shorts sets `"canvas": [1080, 1920]`.

Use the channel's brand file when available. Without a configured channel,
use `../templates/brand/brand.json` relative to the tools directory as a
starting point. Adapt a working copy to project style. Leave the template intact.

Save each image directly under Assets with a fresh name. Use `register_artifact`
with option title and source local for proofs, including clearly labeled Canva
previews. Use source canva and a one-based page only for genuine page exports.
Refresh the release revision. Merge the returned IDs into `thumbnailIds` with
`update_release` and verify the images are attached. Let the creator select.
