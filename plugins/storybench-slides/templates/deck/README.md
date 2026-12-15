# {{title}}

Made with the presentation-pipeline. `deck.json` is the deck; `dist/` is built from it and is never edited.

## State

- Brief: not started
- Outline: not started
- Built: no
- Checks: not run
- Delivered: no

## Decisions

(the owner's choices, with dates)

## What is real, illustrative and planned

(from the brief; kept current as media is added)

## Build

```sh
python "<package>/tools/deck.py" build .
python "<package>/tools/check.py" all dist --out review
```
