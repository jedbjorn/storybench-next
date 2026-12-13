# The Tideglass Line

A fictional coastal railway, illustrated for Storybench in three scenes. Open
`dist/index.html` offline. Use Up and Down to change scenes, Left and Right
to reveal individual stages, and N for the speaker notes.

## Change the story

Edit the headings, stage names and notes in `source/deck.json`. The diagrams
in `source/assets/diagrams/` each use three numbered `data-step` groups.
To change the route, adjust a path in `route.svg` and move its station marker
and label together. `source/brand.json` controls the page palette and timing.
The deck uses system fonts.

From this directory, set P to the Arch presentation-pipeline plugin directory
in your ai-plugins checkout. Build into a fresh output directory to keep the
sample intact.

```sh
python3 -B "$P/tools/build.py" source --out revised
cp "$P/LICENSE" revised/
python3 -B "$P/tools/check.py" all revised --out review
```

The generated deck includes the unmodified presentation-pipeline runtime
from [ai-plugins](https://github.com/jedbjorn/ai-plugins). Its Apache 2.0
license is included in `dist/LICENSE`.
