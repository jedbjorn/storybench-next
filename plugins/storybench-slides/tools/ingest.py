"""Reads whatever the owner has that shows their brand and reports what is in it: colours with how they are
used, typefaces, logo candidates, words that show the voice. It decides nothing; the brand skill and the
owner do, from this report and from looking.

    python ingest.py <source>... --out <workspace>/brand/sources [--fonts] [--no-shot]

A source is any of:
    a web address            the page, its stylesheets, its icons and logo pictures; a picture of the page
    .pdf                     a brand guide or a past deck: typefaces, text, pages as one sheet, their colours
    .docx .pptx .xlsx .potx .dotx   the theme's colours and fonts, colours and fonts actually used, pictures inside
    .png .jpg .jpeg .webp .gif      the picture's palette
    .svg                     its colours; kept as a logo candidate
    .css .scss .less .html .md .txt .json   colours, variables and fonts written in it
    a folder                 every file above inside it
Each source gets a numbered folder under --out holding what was taken from it and a report.json. Then
findings.json joins them (colours merged across sources, with a first guess at background, text and
accent) and swatches.png shows the strongest colours with their codes. What is printed is the short form.

--fonts also downloads font files a page declares (check their licence before a deck carries them).
--no-shot skips the picture of a web page. Only the address given is read, and files it links to.
Standard library; Pillow for palettes of pictures, poppler (pdftoppm, pdftotext, pdffonts) for PDFs and a
Chromium-family browser for the picture of a page are each used when present and named when absent.
"""
import colorsys
import html.parser
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.parse
import urllib.request
import zipfile

AGENT = "Mozilla/5.0 (compatible; brand-reader/1.0)"
LIMIT = 4_000_000
HEX = re.compile(r"#([0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})(?![0-9a-zA-Z_-])")
FUNC = re.compile(r"\b(rgba?|hsla?)\(\s*([^()]+?)\s*\)", re.I)
RULE = re.compile(r"([^{}@;]+)\{([^{}]*)\}")
DECL = re.compile(r"(--[\w-]+|[a-zA-Z-]+)\s*:\s*([^;{}]+)")
GENERIC = {"serif", "sans-serif", "monospace", "system-ui", "inherit", "initial", "unset", "cursive", "fantasy", "ui-sans-serif",
           "ui-serif", "ui-monospace", "-apple-system", "blinkmacsystemfont", "revert", "emoji", "math"}
PICTURES = (".png", ".jpg", ".jpeg", ".webp", ".gif")
OFFICE = (".docx", ".pptx", ".xlsx", ".potx", ".dotx", ".ppsx")
TEXTS = (".css", ".scss", ".sass", ".less", ".html", ".htm", ".md", ".txt", ".json", ".js", ".ts", ".yaml", ".yml")


# ---- colours -----------------------------------------------------------------------------------------
def to_hex(kind, body):
    parts = [p for p in re.split(r"[\s,/]+", body.strip()) if p]
    try:
        if kind.lower().startswith("rgb"):
            values = [float(p[:-1]) * 2.55 if p.endswith("%") else float(p) for p in parts[:3]]
        else:
            hue = float(parts[0].rstrip("deg")) / 360
            sat, light = (float(p.rstrip("%")) / 100 for p in parts[1:3])
            values = [v * 255 for v in colorsys.hls_to_rgb(hue % 1, light, sat)]
        alpha = parts[3] if len(parts) > 3 else "1"
        alpha = float(alpha[:-1]) / 100 if alpha.endswith("%") else float(alpha)
    except (ValueError, IndexError):
        return None
    if alpha < 0.5 or len(values) < 3:
        return None
    return "#" + "".join(f"{max(0, min(255, round(v))):02x}" for v in values)


def colours_in(text):
    out = []
    for match in HEX.finditer(text):
        raw = match.group(1).lower()
        if len(raw) in (4, 8):
            if int(raw[-1] * 2 if len(raw) == 4 else raw[-2:], 16) < 128:
                continue
            raw = raw[:3] if len(raw) == 4 else raw[:6]
        out.append("#" + ("".join(ch * 2 for ch in raw) if len(raw) == 3 else raw))
    out += [value for value in (to_hex(m.group(1), m.group(2)) for m in FUNC.finditer(text)) if value]
    return out


def rgb(colour):
    return tuple(int(colour[i:i + 2], 16) for i in (1, 3, 5))


def describe(colour):
    r, g, b = (v / 255 for v in rgb(colour))
    hue, light, sat = colorsys.rgb_to_hls(r, g, b)
    if sat < 0.12 or light < 0.06 or light > 0.96:
        return "near-black" if light < 0.2 else "near-white" if light > 0.88 else "grey"
    names = ["red", "orange", "yellow", "green", "teal", "blue", "violet", "magenta", "red"]
    return ("dark " if light < 0.3 else "light " if light > 0.75 else "") + names[round(hue * 8)]


def luminance(colour):
    parts = [c / 255 for c in rgb(colour)]
    parts = [c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4 for c in parts]
    return 0.2126 * parts[0] + 0.7152 * parts[1] + 0.0722 * parts[2]


def contrast(a, b):
    high, low = sorted((luminance(a), luminance(b)), reverse=True)
    return (high + 0.05) / (low + 0.05)


def saturation(colour):
    r, g, b = (v / 255 for v in rgb(colour))
    return colorsys.rgb_to_hls(r, g, b)[2]


class Tally:
    """Colours and fonts seen in one source, with what each was used for."""

    def __init__(self):
        self.colours, self.names, self.fonts, self.faces, self.hints = {}, {}, {}, [], []

    def colour(self, value, use, weight=1):
        entry = self.colours.setdefault(value, {})
        entry[use] = entry.get(use, 0) + weight

    def font(self, family, use, weight=1):
        family = family.strip().strip("\"'")
        if family and family.lower() not in GENERIC and not family.startswith("var(") and not family[0].isdigit():
            entry = self.fonts.setdefault(family, {})
            entry[use] = entry.get(use, 0) + weight

    def css(self, text, base=None):
        text = re.sub(r"/\*.*?\*/", "", text, flags=re.S)
        for block in re.finditer(r"@font-face\s*\{([^{}]*)\}", text, re.I):
            declared = {m.group(1).lower(): m.group(2).strip() for m in DECL.finditer(block.group(1))}
            if declared.get("font-family"):
                urls = [urllib.parse.urljoin(base, u) if base else u for u in re.findall(r"url\(\s*[\"']?([^\"')]+)", declared.get("src", ""))]
                self.faces.append(dict(family=declared["font-family"].strip("\"' "), weight=declared.get("font-weight", "400"),
                                       style=declared.get("font-style", "normal"), files=[u for u in urls if not u.startswith("data:")]))
        for selector, body in RULE.findall(re.sub(r"@font-face\s*\{[^{}]*\}", "", text, flags=re.I)):
            selector = selector.strip().lower()
            for prop, value in DECL.findall(body):
                prop = prop.lower()
                found = colours_in(value)
                if prop.startswith("--"):
                    for colour in found[:1]:
                        self.names.setdefault(prop, colour)
                        self.colour(colour, "named", 2)
                    if "font" in prop:
                        self.font(value.split(",")[0], "named")
                    continue
                use = ("background" if prop.startswith("background") else "text" if prop == "color" else
                       "line" if prop.startswith(("border", "outline", "box-shadow", "text-decoration")) else
                       "graphic" if prop in ("fill", "stroke", "stop-color") else "other")
                for colour in found:
                    self.colour(colour, use)
                if prop in ("font-family", "font"):
                    family = value.split(",")[0] if prop == "font-family" else re.sub(r"^.*?\d[\w.%/]*\s+", "", value).split(",")[0]
                    use = ("headings" if re.search(r"\bh[1-4]\b|title|heading|display|hero|headline", selector) else
                           "code" if re.search(r"code|pre|mono|kbd", selector) else
                           "body" if re.search(r"^(html|body|:root|\*|p)\b|,\s*(html|body|p)\b", selector) else "other")
                    self.font(family, use)

    def text(self, text):
        """Colours and font names a person wrote down: a brand guide's own words."""
        for line in text.splitlines():
            line = line.strip()
            if not 3 < len(line) < 220:
                continue
            found = colours_in(line)
            triple = re.search(r"\b(?:RGB)\s*:?\s*(\d{1,3})[\s,/]+(\d{1,3})[\s,/]+(\d{1,3})\b", line, re.I)
            if triple and all(int(v) <= 255 for v in triple.groups()):
                found.append("#" + "".join(f"{int(v):02x}" for v in triple.groups()))
            for colour in found:
                self.colour(colour, "written", 3)
            if found or re.search(r"\b(pantone|cmyk|typefaces?|font famil\w+|(?:primary|secondary|brand|accent) colou?rs?|clear ?space|"
                                  r"tone of voice|our voice|we (?:sound|write|speak)|(?:never|do not|don't) (?:use|say|write))\b", line, re.I):
                if len(self.hints) < 60:
                    self.hints.append(line)

    def loose(self, text):
        """Colour codes in a file that is neither a stylesheet nor prose (a script, a data file)."""
        for colour in colours_in(text):
            self.colour(colour, "written")

    def report(self):
        colours = sorted(self.colours.items(), key=lambda kv: -sum(kv[1].values()))
        fonts = sorted(self.fonts.items(), key=lambda kv: -sum(kv[1].values()))
        by_colour = {}
        for name, colour in self.names.items():
            by_colour.setdefault(colour, []).append(name)
        return dict(colours=[dict(hex=c, count=sum(uses.values()), uses=uses, names=by_colour.get(c, [])[:4], looks=describe(c))
                             for c, uses in colours[:40]],
                    variables=self.names, fonts=[dict(family=f, count=sum(uses.values()), uses=uses) for f, uses in fonts[:15]],
                    font_files=self.faces[:40], written=self.hints)


# ---- fetching ----------------------------------------------------------------------------------------
def fetch(url, binary=False):
    request = urllib.request.Request(url, headers={"User-Agent": AGENT, "Accept": "*/*"})
    with urllib.request.urlopen(request, timeout=25) as response:
        data = response.read(LIMIT + 1)
        if len(data) > LIMIT:
            raise ValueError("larger than 4 MB")
        if binary:
            return data
        charset = response.headers.get_content_charset() or "utf-8"
        return data.decode(charset, "replace")


class PageReader(html.parser.HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.sheets, self.styles, self.inline, self.icons, self.pictures, self.meta = [], [], [], [], [], {}
        self.headings, self.svgs = [], []
        self.stack, self.capture, self.svg_depth, self.svg_text = [], None, 0, ""

    def handle_starttag(self, tag, attrs):
        a = {k: v or "" for k, v in attrs}
        if self.svg_depth:
            self.svg_depth += tag == "svg"
            self.svg_text += self.get_starttag_text()
            return
        self.stack.append(tag)
        rel = a.get("rel", "").lower()
        if tag == "link" and "stylesheet" in rel and a.get("href"):
            self.sheets.append(a["href"])
        elif tag == "link" and "icon" in rel and a.get("href"):
            self.icons.append(a["href"])
        elif tag == "meta":
            key = (a.get("name") or a.get("property") or "").lower()
            if key in ("theme-color", "description", "og:image", "og:site_name", "og:title"):
                self.meta[key] = a.get("content", "")
        elif tag == "img" and a.get("src"):
            near = " ".join((a.get("src", ""), a.get("alt", ""), a.get("class", ""), a.get("id", ""))).lower()
            if "logo" in near or "brand" in near or any(t in ("header", "nav") for t in self.stack):
                self.pictures.append(a["src"])
        elif tag == "svg":
            near = " ".join((a.get("class", ""), a.get("id", ""), a.get("aria-label", ""))).lower()
            if "logo" in near or "brand" in near or any(t in ("header", "nav") for t in self.stack[:-1]):
                self.svg_depth, self.svg_text = 1, self.get_starttag_text()
        if tag in ("style", "title", "h1", "h2", "h3"):
            self.capture = [tag, ""]
        if a.get("style"):
            self.inline.append(a["style"])

    def handle_startendtag(self, tag, attrs):
        if self.svg_depth:
            self.svg_text += self.get_starttag_text()
        else:
            self.handle_starttag(tag, attrs)
            if self.stack and self.stack[-1] == tag:
                self.stack.pop()

    def handle_endtag(self, tag):
        if self.svg_depth:
            self.svg_text += f"</{tag}>"
            self.svg_depth -= tag == "svg"
            if not self.svg_depth and len(self.svgs) < 4:
                self.svgs.append(self.svg_text)
            return
        if tag in self.stack:
            while self.stack and self.stack.pop() != tag:
                pass
        if self.capture and self.capture[0] == tag:
            kind, text = self.capture
            text = re.sub(r"\s+", " ", text).strip()
            if kind == "style":
                self.styles.append(text)
            elif kind == "title":
                self.meta["title"] = text
            elif text and len(self.headings) < 14:
                self.headings.append(text[:120])
            self.capture = None

    def handle_data(self, data):
        if self.svg_depth:
            self.svg_text += data
        elif self.capture:
            self.capture[1] += data


def read_page(url, folder, tally, options):
    note = []
    page = fetch(url)
    reader = PageReader()
    reader.feed(page)
    tally.css("\n".join(reader.styles), url)
    tally.css("\n".join(f"x{{{style}}}" for style in reader.inline), url)
    if reader.meta.get("theme-color"):
        for colour in colours_in(reader.meta["theme-color"]):
            tally.colour(colour, "named", 3)
    queue, seen = [urllib.parse.urljoin(url, href) for href in reader.sheets], set()
    while queue and len(seen) < 14:
        sheet = queue.pop(0)
        if sheet in seen:
            continue
        seen.add(sheet)
        family = urllib.parse.parse_qs(urllib.parse.urlparse(sheet).query).get("family")
        for name in family or []:
            tally.font(name.split(":")[0].replace("+", " "), "web font service")
        try:
            css = fetch(sheet)
        except Exception as err:
            note.append(f"could not read {sheet} ({err})")
            continue
        tally.css(css, sheet)
        queue += [urllib.parse.urljoin(sheet, target) for target in re.findall(r"@import\s+(?:url\()?\s*[\"']?([^\"');]+)", css)]
    saved = []
    wanted = reader.icons + reader.pictures + ([reader.meta["og:image"]] if reader.meta.get("og:image") else [])
    for i, href in enumerate(dict.fromkeys(wanted)):
        if len(saved) >= 8 or href.startswith("data:"):
            continue
        address = urllib.parse.urljoin(url, href)
        name = re.sub(r"[^\w.-]", "_", os.path.basename(urllib.parse.urlparse(address).path)) or f"picture-{i}"
        try:
            with open(os.path.join(folder, name), "wb") as handle:
                handle.write(fetch(address, binary=True))
            saved.append(name)
        except Exception as err:
            note.append(f"could not fetch {address} ({err})")
    for i, markup in enumerate(reader.svgs):
        name = f"inline-logo-{i + 1}.svg"
        if "xmlns" not in markup[:300]:
            markup = markup.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"', 1)
        with open(os.path.join(folder, name), "w", encoding="utf-8") as handle:
            handle.write(markup)
        saved.append(name)
        for colour in colours_in(markup):
            tally.colour(colour, "logo", 2)
    fonts_saved = []
    if options["fonts"]:
        for face in tally.faces:
            for address in face["files"][:1]:
                name = re.sub(r"[^\w.-]", "_", os.path.basename(urllib.parse.urlparse(address).path))
                try:
                    with open(os.path.join(folder, name), "wb") as handle:
                        handle.write(fetch(address, binary=True))
                    fonts_saved.append(name)
                except Exception as err:
                    note.append(f"could not fetch font {address} ({err})")
    shot = None
    if options["shot"]:
        try:
            import browser
            if browser.find():
                with browser.Browser() as b:
                    view = b.page((1440, 900))
                    view.goto(url, timeout=40)
                    view.wait(1.2)
                    view.shot(os.path.join(folder, "page.jpg"))
                    shot = "page.jpg"
                    palette(os.path.join(folder, "page.jpg"), tally, "page as drawn")
            else:
                note.append("no browser found, so no picture of the page")
        except (SystemExit, Exception) as err:
            note.append(f"no picture of the page ({err})")
    return dict(kind="web page", title=reader.meta.get("title") or reader.meta.get("og:title"), site=reader.meta.get("og:site_name"),
                description=reader.meta.get("description"), headings=reader.headings, logo_candidates=saved, fonts_saved=fonts_saved,
                picture=shot, stylesheets=len(seen), notes=note)


# ---- files -------------------------------------------------------------------------------------------
def palette(path, tally, use="picture"):
    """The picture's main colours by area. False when Pillow is missing."""
    try:
        from PIL import Image
    except ImportError:
        return False
    with Image.open(path) as image:
        image = image.convert("RGBA")
        image.thumbnail((180, 180))
        flat = Image.new("RGB", image.size, "#ffffff")
        flat.paste(image, mask=image.split()[3])
        quantised = flat.quantize(8, method=Image.Quantize.MEDIANCUT)
        colours = quantised.getpalette()
        total = flat.width * flat.height
        for count, index in sorted(quantised.getcolors(), reverse=True):
            if count / total >= 0.015:
                value = "#" + "".join(f"{v:02x}" for v in colours[index * 3:index * 3 + 3])
                tally.colour(value, use, max(1, round(40 * count / total)))
    return True


def read_pdf(path, folder, tally, options):
    note, fonts, pages = [], [], None
    if shutil.which("pdffonts"):
        out = subprocess.run(["pdffonts", "-l", "40", path], capture_output=True, text=True, encoding="utf-8", errors="replace").stdout.splitlines()[2:]
        for line in out:
            name = re.sub(r"^[A-Z]{6}\+", "", line.split()[0]) if line.split() else ""
            family = re.sub(r"[-,](Regular|Bold|Italic|Medium|Light|Semi[Bb]old|Black|Book|Roman|MT|PS|Oblique|Extra\w+|Thin|Heavy|It).*$", "", name)
            family = re.sub(r"(?<=[a-z])(?=[A-Z])", " ", family).strip()
            if family:
                tally.font(family, "in the PDF")
                fonts.append(name)
    else:
        note.append("pdffonts is not installed: typefaces were not read")
    if shutil.which("pdftotext"):
        # -enc UTF-8: xpdf's pdftotext (the one Git for Windows ships) writes Latin-1 unless told otherwise
        text = subprocess.run(["pdftotext", "-l", "40", "-layout", "-enc", "UTF-8", path, "-"], capture_output=True, text=True,
                              encoding="utf-8", errors="replace").stdout
        with open(os.path.join(folder, "text.txt"), "w", encoding="utf-8") as handle:
            handle.write(text)
        tally.text(text)
    else:
        note.append("pdftotext is not installed: open the PDF itself to read the guide's words")
    if shutil.which("pdftoppm"):
        subprocess.run(["pdftoppm", "-r", "45", "-l", "12", "-jpeg", path, os.path.join(folder, "page")], capture_output=True)
        files = sorted(f for f in os.listdir(folder) if re.match(r"page-\d+\.jpg$", f))
        for file in files:
            palette(os.path.join(folder, file), tally, "page as drawn")
        try:
            from PIL import Image
            tiles = [Image.open(os.path.join(folder, f)).convert("RGB") for f in files]
            if tiles:
                width = max(t.width for t in tiles)
                height = max(t.height for t in tiles)
                columns = min(4, len(tiles))
                sheet = Image.new("RGB", (columns * (width + 6) + 6, ((len(tiles) + columns - 1) // columns) * (height + 6) + 6), "#1b1b1f")
                for i, tile in enumerate(tiles):
                    sheet.paste(tile, (6 + (i % columns) * (width + 6), 6 + (i // columns) * (height + 6)))
                sheet.save(os.path.join(folder, "pages.jpg"), quality=80)
                pages = "pages.jpg"
        except ImportError:
            note.append("Pillow is not installed: the pages are single pictures and their colours were not read")
        for file in files:
            if pages:
                os.remove(os.path.join(folder, file))
    else:
        note.append("pdftoppm is not installed: open the PDF itself to see its pages")
    return dict(kind="PDF", fonts_in_file=sorted(set(fonts))[:30], pages_sheet=pages, text="text.txt" if os.path.exists(os.path.join(folder, "text.txt")) else None, notes=note)


def read_office(path, folder, tally, options):
    note, saved, theme, text = [], [], {}, []
    with zipfile.ZipFile(path) as archive:
        names = archive.namelist()
        for name in names:
            low = name.lower()
            if re.search(r"theme/theme\d*\.xml$", low) and not theme:
                xml = archive.read(name).decode("utf-8", "replace")
                for slot, body in re.findall(r"<a:(dk1|lt1|dk2|lt2|accent[1-6]|hlink)>(.*?)</a:\1>", xml, re.S):
                    value = re.search(r'(?:srgbClr val|lastClr)="([0-9A-Fa-f]{6})"', body)
                    if value:
                        theme[slot] = "#" + value.group(1).lower()
                        tally.colour(theme[slot], "theme", 4)
                        tally.names.setdefault("theme " + slot, theme[slot])
                for slot in ("major", "minor"):
                    face = re.search(rf'<a:{slot}Font>.*?<a:latin typeface="([^"]+)"', xml, re.S)
                    if face:
                        tally.font(face.group(1), "headings" if slot == "major" else "body", 4)
            elif re.search(r"(word/document|word/styles|ppt/slides/slide\d+|ppt/slideMasters/slideMaster\d+|ppt/slideLayouts/slideLayout\d+|xl/styles)\.xml$", name):
                xml = archive.read(name).decode("utf-8", "replace")
                for value in re.findall(r'<(?:w:color w:val|a:srgbClr val|w:shd [^>]*w:fill|color rgb)="(?:FF)?([0-9A-Fa-f]{6})"', xml):
                    tally.colour("#" + value.lower(), "used in the file")
                for face in re.findall(r'(?:w:ascii|<a:latin typeface|<w:rFonts w:hAnsi)="([^"+]+)"', xml):
                    tally.font(face, "used in the file")
                if re.search(r"word/document|ppt/slides/slide", name):
                    for para in re.findall(r"<(?:w:p|a:p)[ >].*?</(?:w:p|a:p)>", xml, re.S):
                        line = html.unescape(re.sub(r"<[^>]+>", "", para)).strip()
                        if line:
                            text.append(line)
            elif low.endswith("presentation.xml"):
                size = re.search(r'<p:sldSz[^>]*cx="(\d+)"[^>]*cy="(\d+)"', archive.read(name).decode("utf-8", "replace"))
                if size:
                    note.append(f"slides are {int(size.group(1)) / int(size.group(2)):.3f} wide to 1 high")
        media = sorted((n for n in names if "/media/" in n and n.lower().endswith(PICTURES + (".svg", ".emf", ".wmf"))),
                       key=lambda n: -archive.getinfo(n).file_size)
        for name in media[:12]:
            target = os.path.join(folder, os.path.basename(name))
            with open(target, "wb") as handle:
                handle.write(archive.read(name))
            saved.append(os.path.basename(name))
            if target.lower().endswith(PICTURES):
                try:
                    palette(target, tally, "picture in the file")
                except Exception:
                    pass
    if text:
        with open(os.path.join(folder, "text.txt"), "w", encoding="utf-8") as handle:
            handle.write("\n".join(text))
        tally.text("\n".join(text))
    return dict(kind="Office file", theme=theme, pictures=saved, text="text.txt" if text else None, notes=note)


def read_file(path, folder, tally, options, keep=True):
    """keep: copy a picture into the source's folder as something to look at (always, for a named logo or mark)."""
    low = path.lower()
    keep = keep or bool(re.search(r"logo|mark|brand|icon|wordmark", os.path.basename(low)))
    if low.endswith(".pdf"):
        return read_pdf(path, folder, tally, options)
    if low.endswith(OFFICE):
        return read_office(path, folder, tally, options)
    if low.endswith(PICTURES):
        done = palette(path, tally)
        if keep:
            shutil.copyfile(path, os.path.join(folder, os.path.basename(path)))
        return dict(kind="picture", logo_candidates=[os.path.basename(path)] if keep else [],
                    notes=[] if done else ["Pillow is not installed: the picture's colours were not read; look at it instead"])
    if low.endswith(".svg"):
        with open(path, encoding="utf-8", errors="replace") as handle:
            markup = handle.read()
        for colour in colours_in(markup):
            tally.colour(colour, "logo", 2)
        tally.css(" ".join(re.findall(r"<style[^>]*>(.*?)</style>", markup, re.S)))
        if keep:
            shutil.copyfile(path, os.path.join(folder, os.path.basename(path)))
        box = re.search(r'viewBox="([^"]+)"', markup)
        return dict(kind="SVG", logo_candidates=[os.path.basename(path)] if keep else [], viewbox=box.group(1) if box else None, notes=[])
    if low.endswith(TEXTS):
        with open(path, encoding="utf-8", errors="replace") as handle:
            text = handle.read(LIMIT)
        if low.endswith(".json"):
            try:
                data = json.loads(text)
            except ValueError:
                data = None
            if isinstance(data, dict) and isinstance(data.get("colors"), dict) and isinstance(data.get("roles"), dict):
                for role, value in data["roles"].items():
                    value = data["colors"].get(value, value)
                    if isinstance(value, str) and HEX.match(value):
                        tally.colour(colours_in(value)[0], "named", 6)
                        tally.names.setdefault("role " + role, colours_in(value)[0])
                for role, family in (data.get("fonts") or {}).items():
                    if isinstance(family, str):
                        tally.font(family, "headings" if role == "display" else "body" if role == "body" else "other", 6)
                return dict(kind="brand file", notes=["this is already a brand file in this package's format (the video-pipeline writes the same): "
                                                     "keep its values and add only the parts a deck needs"])
        if low.endswith((".css", ".scss", ".sass", ".less")):
            tally.css(text)
        elif low.endswith((".html", ".htm")):
            reader = PageReader()
            reader.feed(text)
            tally.css("\n".join(reader.styles))
            tally.css("\n".join(f"x{{{style}}}" for style in reader.inline))
            return dict(kind="HTML file", title=reader.meta.get("title"), headings=reader.headings, notes=[])
        elif low.endswith((".md", ".txt")):
            tally.text(text)
        else:
            tally.loose(text)
        return dict(kind="text file", notes=[])
    return None


def read_folder(path, folder, tally, options):
    read, skipped, kept = [], 0, []
    for root, dirs, files in os.walk(path):
        dirs[:] = sorted(d for d in dirs if not d.startswith(".") and d not in ("node_modules", "__pycache__", "sources", "specimen"))
        for file in sorted(files):
            full = os.path.join(root, file)
            if len(read) >= 80 or os.path.getsize(full) > 60_000_000:
                skipped += 1
                continue
            try:
                result = read_file(full, folder, tally, options, keep=file.lower().endswith(".svg"))
            except Exception as err:
                result = dict(kind="unreadable", notes=[str(err)])
            if result:
                read.append(dict(file=os.path.relpath(full, path), kind=result["kind"]))
                kept += result.get("logo_candidates") or []
    return dict(kind="folder", files=read, logo_candidates=kept[:12], notes=[f"{skipped} file(s) skipped (too many or too large)"] if skipped else [])


# ---- joining and printing ----------------------------------------------------------------------------
def near(a, b, limit=16):
    return sum(abs(x - y) for x, y in zip(rgb(a), rgb(b))) <= limit


def merge(reports):
    groups = []
    for n, report in enumerate(reports):
        for entry in report["found"]["colours"]:
            group = next((g for g in groups if near(g["hex"], entry["hex"])), None)
            if not group:
                group = dict(hex=entry["hex"], count=0, uses={}, names=[], sources=[], looks=entry["looks"], best=0)
                groups.append(group)
            if entry["count"] > group["best"]:
                group["hex"], group["best"], group["looks"] = entry["hex"], entry["count"], entry["looks"]
            group["count"] += entry["count"]
            for use, count in entry["uses"].items():
                group["uses"][use] = group["uses"].get(use, 0) + count
            group["names"] = list(dict.fromkeys(group["names"] + entry["names"]))[:4]
            group["sources"] = sorted(set(group["sources"] + [n + 1]))
    for group in groups:
        group.pop("best")
    groups.sort(key=lambda g: -g["count"])
    fonts = {}
    for report in reports:
        for entry in report["found"]["fonts"]:
            target = fonts.setdefault(entry["family"], dict(family=entry["family"], count=0, uses={}))
            target["count"] += entry["count"]
            for use, count in entry["uses"].items():
                target["uses"][use] = target["uses"].get(use, 0) + count
    return groups[:24], sorted(fonts.values(), key=lambda f: -f["count"])[:12]


def guess(colours, fonts):
    """A first reading, to draw a specimen from. Every value is the owner's to change."""
    if not colours:
        return {}
    score = lambda c, use: c["uses"].get(use, 0) * 3 + c["uses"].get("named", 0) + c["uses"].get("theme", 0) + c["uses"].get("page as drawn", 0)
    flat = [c for c in colours if saturation(c["hex"]) < 0.25 or luminance(c["hex"]) > 0.8 or luminance(c["hex"]) < 0.03]
    background = max(flat or colours, key=lambda c: score(c, "background") + c["uses"].get("page as drawn", 0) * 3)
    readable = [c for c in colours if contrast(c["hex"], background["hex"]) >= 7]
    text = max(readable, key=lambda c: score(c, "text")) if readable else None
    vivid = [c for c in colours if saturation(c["hex"]) >= 0.3 and 0.03 < luminance(c["hex"]) < 0.85 and contrast(c["hex"], background["hex"]) >= 2.2
             and c is not background and c is not text]
    accent = max(vivid, key=lambda c: c["count"] + 3 * c["uses"].get("logo", 0) + 2 * c["uses"].get("named", 0)) if vivid else None
    second = next((c for c in sorted(vivid, key=lambda c: -c["count"]) if accent and not near(c["hex"], accent["hex"], 90)), None)
    out = dict(background=background["hex"], text=text["hex"] if text else ("#111111" if luminance(background["hex"]) > 0.4 else "#f5f5f5"))
    if accent:
        out["accent"] = accent["hex"]
    if second:
        out["secondary"] = second["hex"]
    by_use = lambda use: next((f["family"] for f in sorted(fonts, key=lambda f: -f["uses"].get(use, 0)) if f["uses"].get(use)), None)
    families = dict(display=by_use("headings"), body=by_use("body") or (fonts[0]["family"] if fonts else None), label=by_use("code"))
    out["fonts"] = {k: v for k, v in families.items() if v}
    return out


def swatches(colours, path):
    try:
        from PIL import Image, ImageDraw, ImageFont
    except ImportError:
        return False
    shown = colours[:16]
    if not shown:
        return False
    try:
        font = ImageFont.load_default(size=15)
    except TypeError:
        font = ImageFont.load_default()
    cell, columns = 150, min(8, len(shown))
    rows = (len(shown) + columns - 1) // columns
    image = Image.new("RGB", (columns * cell, rows * (cell + 44)), "#ffffff")
    draw = ImageDraw.Draw(image)
    for i, colour in enumerate(shown):
        x, y = (i % columns) * cell, (i // columns) * (cell + 44)
        draw.rectangle([x + 6, y + 6, x + cell - 6, y + cell - 6], fill=colour["hex"], outline="#bbbbbb")
        draw.text((x + 8, y + cell - 2), colour["hex"], fill="#111111", font=font)
        draw.text((x + 8, y + cell + 18), (colour["names"][0] if colour["names"] else colour["looks"])[:17], fill="#555555", font=font)
    image.save(path)
    return True


def uses_text(uses, limit=3):
    return ", ".join(use for use, _ in sorted(uses.items(), key=lambda kv: -kv[1])[:limit])


def main(args):
    out = args[args.index("--out") + 1] if "--out" in args and args.index("--out") + 1 < len(args) else None
    sources = [a for i, a in enumerate(args) if not a.startswith("--") and (i == 0 or args[i - 1] != "--out")]
    if not out or not sources:
        raise SystemExit(__doc__)
    options = dict(fonts="--fonts" in args, shot="--no-shot" not in args)
    os.makedirs(out, exist_ok=True)
    taken = [name for name in os.listdir(out) if re.match(r"\d\d-", name)]
    reports = []
    for source in sources:
        number = len(taken) + len(reports) + 1
        is_web = re.match(r"https?://", source)
        label = re.sub(r"[^a-z0-9]+", "-", (urllib.parse.urlparse(source).netloc if is_web else os.path.basename(source.rstrip("/\\"))).lower()).strip("-")
        folder = os.path.join(out, f"{number:02d}-{label or 'source'}")
        os.makedirs(folder, exist_ok=True)
        tally = Tally()
        try:
            if is_web:
                result = read_page(source, folder, tally, options)
            elif os.path.isdir(source):
                result = read_folder(source, folder, tally, options)
            elif os.path.isfile(source):
                result = read_file(source, folder, tally, options) or dict(
                    kind="unknown", notes=["this kind of file is not read by the tool; open it and read it yourself"])
            else:
                result = dict(kind="missing", notes=["there is no such file or folder"])
        except Exception as err:
            result = dict(kind="failed", notes=[f"could not be read: {err}"])
        report = dict(source=source, folder=folder, **result, found=tally.report())
        with open(os.path.join(folder, "report.json"), "w", encoding="utf-8") as handle:
            json.dump(report, handle, indent=1, ensure_ascii=False)
        reports.append(report)
        found = report["found"]
        print(f"source {number}: {source} ({result['kind']}) -> {folder}")
        if found["colours"]:
            print("  colours  " + " · ".join(f"{c['hex']} ×{c['count']} ({uses_text(c['uses'], 2)})" + (f" {c['names'][0]}" if c["names"] else "")
                                            for c in merge([report])[0][:8]))
        if found["fonts"]:
            print("  fonts    " + " · ".join(f"{f['family']} ×{f['count']} ({uses_text(f['uses'], 2)})" for f in found["fonts"][:6])
                  + (f"; {len(found['font_files'])} font file(s) declared" if found["font_files"] else ""))
        for key, name in (("logo_candidates", "logo"), ("pictures", "pictures")):
            if result.get(key):
                print(f"  {name:<9}{len(result[key])} to look at: {', '.join(result[key][:6])}")
        if result.get("theme"):
            print("  theme    " + " · ".join(f"{slot} {value}" for slot, value in result["theme"].items()))
        if result.get("title") or result.get("headings"):
            print("  words    " + " | ".join(([result["title"]] if result.get("title") else []) + (result.get("headings") or [])[:5])[:300])
        if found["written"]:
            print(f"  written  {len(found['written'])} line(s) about colour, type, logo or voice, in report.json; the first: {found['written'][0][:110]}")
        seen = [name for name in (result.get("picture"), result.get("pages_sheet")) if name]
        if seen:
            print(f"  look at  {', '.join(os.path.join(folder, name) for name in seen)}")
        for line in (result.get("notes") or [])[:3]:
            print(f"  NOTE     {line}")
        if len(result.get("notes") or []) > 3:
            print(f"  NOTE     and {len(result['notes']) - 3} more in report.json")
    colours, fonts = merge(reports)
    first = guess(colours, fonts)
    with open(os.path.join(out, "findings.json"), "w", encoding="utf-8") as handle:
        json.dump(dict(sources=[r["source"] for r in reports], colours=colours, fonts=fonts, first_guess=first), handle, indent=1, ensure_ascii=False)
    drew = swatches(colours, os.path.join(out, "swatches.png"))
    if first:
        print("guess    " + " · ".join(f"{key} {value}" for key, value in first.items() if key != "fonts")
              + ("; fonts " + ", ".join(f"{k}: {v}" for k, v in first["fonts"].items()) if first.get("fonts") else "")
              + "\n         (a first reading to draw a specimen from, not a decision)")
    else:
        print("guess    nothing to go on: no colours were found. Look at the sources, or start from the three directions.")
    print(f"written  {os.path.join(out, 'findings.json')}" + (f", {os.path.join(out, 'swatches.png')}" if drew else ""))
    return 0


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes and files default to a narrower code page
    raise SystemExit(main(sys.argv[1:]))
