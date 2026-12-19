# Canva production

Use this workflow for Generate Publish Info with Canva connected, a direct Canva
request or the channel setting `publish.thumbnails.mode = canva`. Respect local-only
instructions. Use the connected Canva app or MCP tools available here.
Ask before uploading files.
Never use a public intermediary for a file. No credentials belong in the channel or ZIP.

1. Read the channel's guide, master page map and portrait library. Check the connector's
   current tools. Inspect the relevant pages or local examples. The configured master,
   example designs and shared headshots are read-only references for episode work.
2. Keep the same episode's revision history in its edit folder. If an edit link or
   pending import already exists, check it before retrying. Avoid duplicate designs.
3. For channels with `thumbnail-templates/layouts.json`, prefer a single multi-page static HTML
   ZIP from the episode command below. Without layouts, make [classic proofs](../publish/thumbnails.md)
   and use the design creation tool in step 4 if available. Preview
   locally. Only include the public-facing words and reviewed JPEG or PNG crops. Check
   for sensitive metadata too. Exclude source videos, personal identifiers, working
   paths, raw stills, transcripts and the profile. Never attach the entire workspace.
4. Import that ZIP as a new YouTube thumbnail design (a 1080×1920 portrait design for a Short) through the supported local file
   input. Give it a topic and revision. If the host only supports remote references,
   use existing Canva media and the design creation tool with the relevant master as
   a style reference. Specify a real presenter and evidence by asset ID, exact words,
   placement and separate editable layers. Follow tool-specific previews, approvals
   and job instructions. Never substitute stock people, invented results or a fake UI.
5. File the episode in `canva.drafts`. If unavailable use the configured folder or
   leave the new design in place and report its location. Read back page count, 1280×720
   dimensions (1080×1920 for a Short), text, media slots and the edit link. Inspect rendered previews if possible.
   Record the design ID, page-to-option mapping and evidence in the episode edit notes.
6. Save and return the verified edit link. Export each required page separately as PNG
   or JPG and check it. If exports are unavailable, download page previews when possible
   and label them as local proofs. Only call an actual export a Canva export.
   Never post, change shared masters, publish an organization-wide template or delete
   a remote design as part of routine cleanup.

If unavailable, name the connection or file limitation and deliver local JPGs plus the
Canva import package when available. Keep pending packages in the episode's `edit/`
folder so cleanup cannot remove them. Resume at import when connected. With only chat access, read the
supplied guide, use connected Canva references and produce a design there when possible.

## One editable file for multiple ideas

```sh
python3 "$P/thumbnail_set.py" "$B" work/thumbnail-v1 --episode edit/thumbnail-v1.json
```

The spec is a list of objects in review order. Each has a short public-facing `title`
for the Canva page, a `layout` key, and `fields` for every slot. Example for one page
of a channel with a discussion master, with relative paths starting at the spec folder.

```json
[
  {"title":"A / Practical value","layout":"discussion",
   "fields":{"portrait":"../thumbnails/headshot.jpg","line1":"Is it","line2":"worth it?","line3":"A week with the tool"}}
]
```

For custom composition, include a new `bg` hex colour and a full ordered `layers` array
on that page. For a Short, set `"canvas": [1080, 1920]` on the page or layout. All pages
of one set share a canvas. Start from the channel layout JSON. Adjust the placement, number of slots
and type to suit the episode. The base layout remains unchanged. Each box is
`[left,top,width,height]` in pixels. A solid needs `color`. An image needs `slot` and
`file` set to an empty string, with the path in fields. Text needs `slot`, empty `text`,
`x,y,w,size`, font role `font`, booleans `bold,italic`, tracking in pixels `k` and
`color`. Use one slot per line. Use pre-cropped media matching the box ratio. Keep
each element inside the canvas. Check the actual proof after editing. The renderer
allows deliberate overlaps and cannot judge graphic quality or factual accuracy.
