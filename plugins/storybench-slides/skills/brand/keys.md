# brand.json, key by key

The file every deck is drawn from. It has the same shape as the video-pipeline's `brand.json`, so one file can
serve both packages; the blocks marked *deck* are read only here. `deck.py show` prints the file as resolved,
with `PROBLEM` lines for colours that will not read.

```json
{
 "name": "Northfield Studio",
 "site": "northfield.example",
 "taken_from": "Brand guide v3 (PDF, 2026); the site's stylesheet; the owner's choices on the specimen, 2026-12-11",

 "colors": {"paper": "#F2EDE3", "ink": "#2A251D", "clay": "#B5532F", "sky": "#3F6FBE", "card": "#FBF8F1"},
 "roles":  {"background": "paper", "text": "ink", "accent": "clay", "highlight": "clay", "secondary": "sky", "surface": "card"},

 "fonts": {"display": "Instrument Serif", "body": "Manrope", "label": "DM Mono"},
 "mark": "logo/mark.svg",

 "type": {"label_case": "upper", "separator": "/", "emphasis": "italic",
          "heading_weight": 400, "heading_tracking": -0.02, "heading_case": "as-written", "heading_scale": 1.1},

 "deck": {"chrome": "rail", "backdrop": "soft", "radius": 0, "keys": "updown", "transition": "rise",
          "motion": {"delay_ms": 1000, "draw_ms": 1000, "gap_ms": 1000, "slide_ms": 1000, "video_delay_ms": 1000}},

 "graphics": {"diagrams": "Thin single-weight lines, square corners, one accent per drawing.",
              "imagery": "Real product screens and site photographs. No stock, no generated pictures."},
 "voice": {"tone": ["plain", "warm", "exact"], "say": ["we build", "on site"], "avoid": ["solutions", "leverage", "world-class"]},

 "style": ["A few sentences on how the brand looks and sounds, for whoever writes slides later."],
 "notes": {"2026-12-11": "Owner: 'never the orange on dark backgrounds'."}
}
```

## Colours

`colors` is the palette under the brand's own names. `roles` gives each job to one of those names (or to a
`"#rrggbb"` directly).

| Role | Job | If left out |
|---|---|---|
| `background` | the slide's ground | required |
| `text` | headings and body; 7 to 1 against the background | required |
| `accent` | rules, small labels, numbers, the active item, diagram accents; 2.6 to 1 | required |
| `highlight` | emphasised words in a heading (`*like this*`); 3 to 1 | the accent |
| `secondary` | a second colour in diagrams and for focus | the highlight |
| `surface` | frames, panels, the notes window | a step from the background towards white (light) or text (dark) |
| `muted` | secondary text | mixed from text and background at the lightest step that still reads (4.6 to 1) |
| `line` | hairlines | mixed from text and background |

A dark brand is the same file with a dark `background` and a light `text`. Nothing else changes.

A brand colour that fails as text can still be the accent of a diagram or a filled shape. When a guide's
primary colour will not read on the ground (`PROBLEM … contrast`), show the owner and offer: a darker or
lighter step of it for text, keeping the true colour for fills; or a different ground.

## Fonts

`fonts` names three families: `display` (headings), `body`, `label` (small capitals, numbers, the index).
One family for all three is a sound choice.

A family needs its file to travel with the deck: put `.ttf` or `.otf` files in `brand/fonts/`, with their
licence text beside them. Names, weights and italics are read from the files; a variable font covers its whole
weight range. For `.woff` or `.woff2`, list them under `font_files`:

```json
"font_files": [{"family": "Aktiv", "file": "fonts/aktiv-400.woff2", "weight": "400", "style": "normal"}]
```

A family with no file prints a `NOTE` and falls back to the viewer's system font: acceptable for a stand-in,
never for a deck going to a client. `deck.py fonts` lists the open-licence families that come with the package
(Manrope, Instrument Sans, Instrument Serif, DM Mono) and copies them in.

## The mark

`mark` is a file in `brand/logo/`, shown at the head of the index beside the slides, before the brand's
name. An SVG is best (it is drawn into the page and also becomes the tab's icon); a PNG works. It should be the
version for this background and legible about 30 pixels high. With `null`, the name alone is set in the
display face. If the mark already spells the name, set `"mark_is_wordmark": true` in the `deck` block and the
name is not written a second time. With `"chrome": "minimal"` there is no index and the mark is not shown;
put it on the title and closing slides as a `visual` if it must appear.

## type

| Key | Values | Meaning |
|---|---|---|
| `label_case` | `upper`, `as-written` | small labels in spaced capitals, or as typed |
| `separator` | any short string | between a slide's number and its label: `01 / Opening` |
| `emphasis` | `plain`, `italic` | whether `*emphasised*` words in a heading are also italic (they always take the highlight colour) |
| `heading_weight` | 300 to 800 | the weight of headings |
| `heading_tracking` | em, e.g. `-0.05` | letter spacing of headings; tight for a grotesque, near 0 for a serif |
| `heading_case` | `as-written`, `upper` | |
| `heading_scale` | about 0.85 to 1.2 | a narrow face reads small at the standard size and a wide one large; this corrects it everywhere |

## deck

| Key | Values | Meaning |
|---|---|---|
| `chrome` | `rail`, `minimal` | an index of the slides down the left side, or slides alone with a thin bar |
| `backdrop` | `soft`, `flat` | a faint light behind the slide, or the plain background |
| `radius` | pixels at 1920 wide | corner radius of frames and panels; 0 is square |
| `keys` | `updown`, `linear` | `updown`: Up/Down change slide, Left/Right move within one. `linear`: Right/Down/Space go forward through everything, for a clicker |
| `transition` | `rise`, `fade`, `none` | how a slide arrives |
| `mark_is_wordmark` | `true`, `false` | the mark already spells the name, so the name is not written beside it |
| `motion.delay_ms` | | the wait after arriving before a build starts |
| `motion.draw_ms` | | how long each stage takes to draw |
| `motion.gap_ms` | | the rest between stages. Stage *n* starts at `delay + n × (draw + gap)` |
| `motion.slide_ms` | | the slide transition |
| `motion.video_delay_ms` | | the wait before a clip starts by itself |

One deck can differ from the brand: the same keys under `chrome`, `keys`, `transition` and `timing` at the top
of its `deck.json`.

## graphics, voice, style, notes

Read by whoever writes and draws, not by the build. `graphics.diagrams` is how a drawing of the owner's should
look; `graphics.imagery` is what pictures may appear. `voice` is how the words sound. `style` is the short
briefing. `notes` holds the owner's own statements, dated, so that later sessions do not ask again.
