# deck.json: the fields of every layout

`deck.json` is the whole deck. `build.py` reads it and prints a `PROBLEM` for a field that is missing or wrong
and a `WARN` for text over its budget. `templates/specimen/deck.json` in the package has one working slide of
every layout to copy from.

## The deck

```json
{
 "title": "The talk's title",                    required; the browser tab and the notes window
 "description": "One sentence, for the page's metadata",
 "lang": "en",                                   default: the profile's language
 "name": "Northfield",                           default: the brand's name; shown at the head of the index
 "context": ["Sales conference", "Autumn 2026"], lines under the name in the index: the occasion
 "status": "Draft 2",                            a small line at the foot of the index; leave out when final
 "presenter": {"name": "…", "contact": "…"},     default: the profile's presenter
 "chrome": "rail", "keys": "updown", "transition": "rise",     only to differ from the brand for this deck
 "timing": {"delay_ms": 1000, "draw_ms": 1000, "gap_ms": 1000, "video_delay_ms": 1000},     likewise
 "css": "assets/extra.css",                      a stylesheet of this deck's own, for custom slides
 "slides": [ … ]
}
```

## Every slide

| Field | |
|---|---|
| `id` | required. Short, lower-case, no spaces, unique. The slide's address is `index.html#id`; a place within it is `#id/2`. |
| `title` | required. The name in the index and the notes window. Up to 24 characters. |
| `layout` | required. One of the layouts below. |
| `eyebrow` | the small label above the heading: `02 / How it works`. The number is added for you. |
| `notes` | a list of paragraphs: what the presenter says. Shown only in the notes window. |
| `minutes` | how long the presenter spends here. Summed for the deck and shown in the notes window. |
| `class` | an extra class on the slide, for a deck's own stylesheet. |

## Text

In any text field: `*words*` are emphasised (the brand's highlight colour, and italic if the brand says so),
`**words**` are strong, and `\n` breaks the line. Everything else appears as typed; there is no HTML.

Use emphasis once per heading, on the words that carry the turn. Break heading lines by hand: two or three
lines of similar length read best, and on a phone the breaks become spaces.

The budgets below are characters, counted without the marks. They are what fits and reads at room size.

## title

The opening.

| Field | Budget | |
|---|---|---|
| `heading` | 48 | required |
| `lede` | 150 | the promise of the talk |
| `byline` | | a name, a date, an occasion; sits under a short rule |
| `visual` | | `{"diagram": …, "alt": "…"}` or `{"image": "assets/x.jpg", "alt": "…"}`; without it the copy takes the width |

## points

A claim and its reasons. The rows arrive one after another.

| Field | Budget | |
|---|---|---|
| `heading` | 60 | required |
| `statement` | | `{"label": "The principle", "text": "The sentence to remember", "body": "Support, up to 220"}` |
| `list_label` | | a small label over the rows |
| `items` | | 2 to 5 of `{"title": up to 42, "text": up to 90}` |
| `reveal` | | `false` shows the rows at once |

## story

A diagram that builds in stages while the presenter talks. Left and Right move through the stages; it plays
once on arrival and holds the finished picture.

| Field | Budget | |
|---|---|---|
| `heading` | 60 | required |
| `aside` | 110 | a short line at the right of the heading |
| `diagram` | | required. A generator spec, or the path of an SVG (`assets/diagrams/x.svg`); see the build skill's `diagrams.md` |
| `alt` | | one sentence saying what the finished diagram shows |
| `stages` | 34 each | one label per stage, shown as the controls under the diagram. Their number must equal the diagram's stages |

A diagram from a spec, in the wide format a story slide gives it:

```json
"diagram": {"kind": "flow", "nodes": [{"kicker": "01", "label": "Capture", "sub": "Email, meetings"},
                                      {"kicker": "02", "label": "Organise", "sub": "One project record"},
                                      {"kicker": "03", "label": "Act", "sub": "Tasks and follow-ups"}]}
```

Kinds: `flow` (steps in a row), `layers` (a stack, first item at the bottom), `hub` (a centre and what
surrounds it), `timeline` (points on a line, with an optional `goal`). Three to five parts read well; six is
the limit. Labels are short: about 16 characters, `sub` about 28.

## split

Copy on one side, a picture on the other.

| Field | Budget | |
|---|---|---|
| `heading` | 54 | required |
| `lede` | 130 | |
| `body` | 240 each | a paragraph, or a list of paragraphs |
| `visual` | | as for `title`; required |
| `note` | | `{"label": "…", "text": "…"}` under the picture |
| `flip` | | `true` puts the picture on the left |

## media

The product, in a frame. Every clip on such slides is drawn the same size, so they can be compared.

| Field | Budget | |
|---|---|---|
| `heading` | 60 | required |
| `aside` | 110 | |
| `media` | | one media item (below) |
| `tabs` | | instead of `media`: 2 to 5 media items, each with a `label`; tabs in the frame's bar switch between them. `tabs_label` names the set |
| `copy` | | blocks beside the frame: `{"eyebrow", "title", "lede", "text"}`; text up to 260 |
| `contact` | | `{"label", "text", "href", "name"}`: a link under the copy |
| `aspect` | | the frame's proportions, e.g. `"16/10"`; default: the first clip's own |

A **media item** has exactly one of:

```json
{"video": "assets/demo.mp4", "alt": "Creating a project from an email", "label": "Projects"}
{"image": "assets/screen.png", "alt": "…", "fit": "cover"}
{"placeholder": "Recording of the weekly report", "aspect": "16/10"}
```

- `video`: MP4 (H.264) or WebM. It starts by itself a moment after the slide arrives, silent, once, with its
  own controls. `"autoplay": false` leaves it to the presenter. `"poster": "assets/x.jpg"` sets the still
  shown before it plays; without one, a frame is taken at `"poster_at"` seconds (default 1).
- `image`: shown whole inside the frame; `"fit": "cover"` fills the frame and crops.
- `placeholder`: a stand-in that says what is coming. Each one is a `WARN` at build until it is replaced.

## gallery

Several clips or pictures, one at a time, each with its own caption. Made for tall footage (a phone, a chat),
which keeps its proportions.

| Field | Budget | |
|---|---|---|
| `heading` | 60 | required |
| `aside` | 110 | |
| `aspect` | | the frame for all items, e.g. `"9/16"`, `"4/5"`; default: the first item's own |
| `items` | | 2 to 6 media items, each also with `label` (its tab), `title` (up to 44), `lede`, `text`, `more` |

## quote

| Field | Budget | |
|---|---|---|
| `quote` | 200 | required; set large under a short rule. Type quotation marks only if the brand wants them |
| `by` | | who said it |
| `role` | | their role and organisation |

## numbers

| Field | Budget | |
|---|---|---|
| `heading` | 60 | required |
| `aside` | 110 | |
| `items` | | 2 to 4 of `{"value": "42", "unit": "%", "label": "What it measures", "text": up to 120}` |
| `source` | | where the figures come from, or that they are illustrative. The evidence rule wants one or the other |

## section

A chapter break in a longer talk.

| Field | Budget | |
|---|---|---|
| `number` | | e.g. `"02"` |
| `heading` | 48 | required |
| `lede` | | |

## closing

| Field | Budget | |
|---|---|---|
| `heading` | 48 | required: what happens next |
| `lede` | | |
| `body` | | |
| `contact` | | `{"label": "Start a conversation", "text": "name@example.com", "href": "mailto:name@example.com", "name": "Name · Organisation"}` |
| `visual` | | as for `title` |

## custom

The way out when no layout carries the idea: a file of markup placed inside the standard slide.

```json
{"id": "pricing", "title": "Pricing", "layout": "custom", "html": "assets/slides/pricing.html", "notes": ["…"]}
```

The build skill's `diagrams.md` says what that markup may use. Reach for it rarely: a custom slide is not
measured against budgets, and it has to be kept in the brand by hand.
