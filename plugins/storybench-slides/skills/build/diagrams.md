# Drawing a diagram, and writing a custom slide

For whoever draws: usually the Storybench build worker. The description of what each stage shows comes from the
outline; draw that, and ask when it is unclear.

`P` is the package's `tools` folder: two levels above this file (`../../tools` from here). Quote every path.

## First: does a generator cover it?

Four shapes need no drawing. They are written as data in `deck.json` and take the brand's look by themselves:

```json
{"kind": "flow",     "nodes":  [{"label": "Capture", "sub": "Email, meetings", "kicker": "01"}, …]}
{"kind": "layers",   "items":  [{"label": "Data", "sub": "One structured store"}, …, {"label": "People", "accent": true}]}
{"kind": "hub",      "center": {"label": "The project", "sub": "…"}, "items": [{"label": "Contacts"}, …]}
{"kind": "timeline", "points": [{"label": "Before", "sub": "…"}, …], "goal": "Decide"}
```

- One stage per node, item or point, in order. `"step": n` on a part puts it in stage *n*, so two parts can
  arrive together.
- `layers` lists the bottom layer first. `"accent": true` marks the part that matters.
- `"\n"` in a label starts a new line. Keep labels to about 16 characters and `sub` to about 28.
- On a `story` slide the diagram is drawn wide (1200 by 460); as a `visual` beside copy, 800 by 520.

To look at one alone: `python3 "$P"/diagram.py spec.json out.svg --wide`.

## A drawing of its own

Write an SVG file in `<deck>/assets/diagrams/` and name it in `deck.json` (`"diagram": "assets/diagrams/x.svg"`).
The build puts it inside the page, so it is styled by the deck's stylesheet. That is what makes it follow the
brand: **use the classes below and no colours, fonts or styles of your own.**

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 460">
  <g data-step="1">
    <rect class="d-fill" x="60" y="130" width="300" height="200" rx="5"/>
    <rect class="d-line draw" x="60" y="130" width="300" height="200" rx="5"/>
    <text class="d-caption" x="78" y="156">01</text>
    <text class="d-label" x="210" y="222" text-anchor="middle">Capture</text>
    <text class="d-small" x="210" y="252" text-anchor="middle">Email, meetings</text>
  </g>
  <g data-step="2">
    <path class="d-second draw" d="M372 230 L448 230"/>
    …
  </g>
</svg>
```

Rules:

- **`viewBox` 0 0 1200 460** for a `story` slide; **0 0 800 520** for a `visual`. No `width` or `height`.
- **Every part belongs to a stage**: wrap it in `<g data-step="n">`, n from 1. A stage is what appears on one
  beat. Parts with no `data-step` are there from the start (use this for a faint frame or axis only).
- **Strokes that should draw themselves** carry `draw` beside their class. Each is measured on its own, so a
  short tick and a long curve both draw across the whole beat. Put `draw` on shapes with a stroke (`path`,
  `line`, `rect`, `circle`, `polyline`), never on a group or on text.
- **A filled shape under a drawn outline**: the fill (`d-fill`) and the outline (`d-line draw`) are two
  elements with the same geometry, fill first.
- **No `<style>`, no `style=""` colours, no `fill="#…"`, no `font-family`.** No scripts, no links to the web,
  no embedded bitmaps. The build refuses a diagram that loads anything from the web.
- **Text sizes**: `d-label` (19), `d-small` (15), `d-caption` (12.5, spaced capitals). Nothing smaller: at
  1366 pixels wide a 12.5 unit caption is already about 9 pixels on a story slide. Use `text-anchor`, and
  `<tspan x dy>` for a second line.
- **Keep 20 units clear** of every edge; a stroke on the edge is cut in half.

| Class | Draws |
|---|---|
| `d-line` | a main stroke, in the text colour |
| `d-fine` | a thin secondary stroke, muted |
| `d-guide` | a faint construction line |
| `d-accent` | a stroke in the accent colour |
| `d-second` | a stroke in the second colour: arrows, connections |
| `d-fill` | a panel: the surface colour with a hairline |
| `d-fill-accent`, `d-fill-second`, `d-fill-text` | solid fills |
| `d-label`, `d-small`, `d-caption` | text at the three sizes |
| `d-on-accent` | text on top of an accent fill (add it beside the size class) |
| `d-flow` | a line of dots that keeps travelling along a path: movement through a connection |
| `d-breathe` | a slow pulse, for the one part that is alive |

How it should look is the brand's `graphics.diagrams` line. Without one: thin lines, plenty of room, one
accent, the fewest words that carry the meaning. A diagram is finished when its last stage explains itself to
someone who missed the talk.

Tell the story with the stages: each one adds one idea, earlier ones stay, and the last is the whole picture.
Three to five stages. The number of stages must equal the number of `stages` labels on the slide.

Use `d-flow` and `d-breathe` once per diagram at most. Motion that never stops pulls the eye from the speaker.

Then build and check that slide:

```sh
python3 "$P"/deck.py build "<deck>"
python3 "$P"/check.py shots "<deck>/dist" --out "<deck>/review" --only <slide id>
```

Look at the pictures of each stage in `review/shots/`: is every stage's addition visible, is any label cut,
does the finished state read at 1366 wide?

## A custom slide

When no layout carries the idea, a slide can be a file of markup: `"layout": "custom", "html":
"assets/slides/x.html"`. The file is a fragment (no `<html>` or `<body>`) placed inside the standard slide,
under the eyebrow. It can use:

- a heading with `id="<slide id>-h"` (the slide is named by it for screen readers): `<h2 id="pricing-h">…</h2>`;
- `<em>` in a heading for the brand's emphasis;
- the deck's variables: `var(--text)`, `var(--muted)`, `var(--accent)`, `var(--highlight)`, `var(--secondary)`,
  `var(--surface)`, `var(--line)`, `var(--font-display)`, `var(--font-body)`, `var(--font-label)`;
- sizes in `em`, never `px`: the whole slide scales with the window (1em is 16 pixels at 1920 by 1080);
- `data-reveal style="--i:0"`, `--i:1`, … on blocks that should arrive one beat after another;
- an inline `<svg>` with the diagram classes above;
- files under `assets/`, by relative path; nothing from the web.

Rules of its own go in a stylesheet named by `"css"` at the top of `deck.json`, scoped to the slide's id
(`#pricing .tier{…}`). Check a custom slide at all three sizes: nothing adapts it to a phone for you; below
700 pixels wide, stack it with a media query in that stylesheet.
