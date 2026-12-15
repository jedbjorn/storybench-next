# Reading brand sources

For whoever runs the reading: the Storybench research worker, or the main session when there are one or two small sources.
The goal is a short, true account of what the sources show. Nothing here decides the brand.

`P` is the package's `tools` folder: two levels above this file (`../../tools` from here). Quote every path.

## 1. Run the tool once, on everything

```sh
python3 "$P"/ingest.py <source>... --out "<workspace>/brand/sources"
```

A source is a web address, a file or a folder; give them all in one call so their colours are merged.

| Source | What is read |
|---|---|
| a web address | the page, its stylesheets (colours with what they are used for, variables, font families, declared font files), icons and logo pictures, and a picture of the page as drawn |
| `.pdf` | typefaces in the file, its words (`text.txt`), the first pages as one sheet (`pages.jpg`) and their colours |
| `.docx .pptx .xlsx .potx .dotx` | the theme's colours and fonts, colours and fonts used in the file, the pictures inside, its words |
| `.png .jpg .webp .gif` | the picture's colours by area |
| `.svg` | its colours; kept as a logo candidate |
| `.css .scss .html .md .txt .json` | colour codes, variables and font names written in it |
| a folder | every file above inside it |
| a `brand.json` (this package's or the video-pipeline's) | its roles and fonts, marked as already decided |

Options: `--no-shot` skips the picture of a web page; `--fonts` also downloads the font files a page declares
(only when the brief says the owner asked for it: a web font's licence rarely covers copying it).

What cannot be read by the tool is said in a `NOTE` line. Then read it yourself: open a PDF directly when
poppler is missing; look at a photograph of a printed guide; open a design file's exported pictures.

A page behind a login cannot be read. Say so; ask for a saved copy or screenshots instead. Do not try to sign in.

## 2. Look at what it saved

The printed counts say how often a colour appears in a stylesheet. Framework defaults, hover states and
greys outnumber the brand's own colours there. So look, in this order:

1. `swatches.png`: the strongest colours after merging, with their codes and names.
2. `page.jpg` (a site) or `pages.jpg` (a PDF): what a person actually sees. Which colour is the ground? Which
   one is used once, for the thing that matters? That is usually the accent, whatever its count.
3. Each logo candidate: is it the mark, or an icon that happened to sit in the header? Light or dark version?
4. `text.txt` and the `written` lines in `report.json`: a guide's own statements ("Primary: #C8102E", "never
   place the logo on a photograph", "we write in the first person") are rules and outrank every count.

Variables with names (`--brand-primary`, a theme's `accent1`) are a stronger sign than raw usage.
A typeface named `…Bold`, `…Regular` is one family: report the family.

## 3. Report

Fifteen lines or fewer, in this shape:

```
sources     3 read: the site, guide.pdf, proposal.pptx (1 could not be read: <which, why>)
ground      #f2ede3 (the site's body background; the guide's pages)
text        #2a251d (site --ink; guide "Ink")
accent      #c8102e (guide: "Primary"; the logo; site buttons)
second      #00539b (theme accent2; used for links)
others      #e7e6e6 panels · #1f3864 dark sections
type        headings Georgia (guide p.6, theme major) · body Calibri (theme minor) · no font files supplied
logo        02-…/logo.svg looks like the full mark (dark on light); favicon.svg is the symbol alone
rules       guide p.4: clear space = height of the symbol; p.9: never on a busy background
voice       "plain spoken and warm" (guide p.2); site headings are short imperatives
disagree    the site's blue (#3776ab) is not the guide's (#00539b)
look at     <workspace>/brand/sources/swatches.png, 01-…/page.jpg, 02-…/pages.jpg
```

Say where each value came from. Where two sources disagree, report both and choose neither. Where nothing was
found for a line, write "nothing found". No tool output, no file contents.
