"""The one place that reads a brand file (brand.json) for decks. It turns the owner's palette, roles and
fonts into the stylesheet variables the deck engine is drawn with, and says what in the file will not read.

    brand = brandkit.Brand("brand/brand.json")
    brand.css()        the text of brand.css: the font faces and one :root block of variables
    brand.problems()   lines beginning PROBLEM or NOTE: colours too close to read, fonts with no file
    brand.c["accent"]  a "#rrggbb" colour            brand.f["display"]  a font family

brand.json has the same shape as the video-pipeline's, so one file can serve both packages:
"name"; "colors", the palette under the brand's own names; "roles", which palette colour (or "#hex")
does which job; "fonts" {display, body, label}; "mark" (an SVG, or a picture) or null; "type"; "style"; "notes".
Roles a deck uses: background, text, accent (required); highlight (emphasised words; default accent),
secondary (a second accent for diagrams and focus; default highlight), surface (frames and panels;
default a step lighter than the background), muted and line (default mixed from text and background).
Deck-only blocks, each optional:
"type":  + {"heading_weight": 500, "heading_tracking": -0.05, "heading_case": "as-written" | "upper",
          "heading_scale": 1.0}     (a narrow typeface reads small: 1.1 to 1.2 brings it up; a wide one, 0.9)
"deck":  {"chrome": "rail" | "minimal", "backdrop": "soft" | "flat", "radius": 0, "keys": "updown" | "linear",
          "transition": "rise" | "fade" | "none", "mark_is_wordmark": false   (true: the mark already spells the name),
          "motion": {"delay_ms": 1000, "draw_ms": 1000, "gap_ms": 1000, "slide_ms": 1000, "video_delay_ms": 1000}}
"font_files": [{"family": "...", "file": "fonts/x.woff2", "weight": "400" | "200 800", "style": "normal"}]
              only for files whose names cannot be read (woff, woff2); .ttf and .otf in fonts/ are read.
"voice": {"tone": [...], "say": [...], "avoid": [...]}   "graphics": {"diagrams": "...", "imagery": "..."}
Standard library only.
"""
import json
import os
import re
import struct

HEX = re.compile(r"#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})\Z")
REQUIRED = ("background", "text", "accent")
GENERIC = {"serif": 'Georgia,"Times New Roman",serif', "sans-serif": '"Avenir Next",Avenir,"Segoe UI",Helvetica,Arial,sans-serif',
           "monospace": 'ui-monospace,"SF Mono",Consolas,"Liberation Mono",monospace'}
TYPE = dict(label_case=("upper", "as-written"), label_lead=("slash", "none"), emphasis=("italic", "plain"),
            heading_case=("as-written", "upper"))
DECK = dict(chrome=("rail", "minimal"), backdrop=("soft", "flat"), keys=("updown", "linear"), transition=("rise", "fade", "none"))
MOTION = dict(delay_ms=1000, draw_ms=1000, gap_ms=1000, slide_ms=1000, video_delay_ms=1000)


def rgb(colour):
    return tuple(int(colour[i:i + 2], 16) for i in (1, 3, 5))


def mix(a, b, share):
    """`share` of b into a."""
    return "#" + "".join(f"{round(x + (y - x) * share):02x}" for x, y in zip(rgb(a), rgb(b)))


def rgba(colour, alpha):
    return "rgba({},{},{},{})".format(*rgb(colour), alpha)


def luminance(colour):
    parts = [c / 255 for c in rgb(colour)]
    parts = [c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4 for c in parts]
    return 0.2126 * parts[0] + 0.7152 * parts[1] + 0.0722 * parts[2]


def contrast(a, b):
    high, low = sorted((luminance(a), luminance(b)), reverse=True)
    return (high + 0.05) / (low + 0.05)


def font_info(path):
    """Family, weight range and style of a .ttf or .otf, read from its name, OS/2 and fvar tables."""
    with open(path, "rb") as handle:
        data = handle.read()
    if data[:4] not in (b"\x00\x01\x00\x00", b"OTTO", b"true"):
        return None
    tables = {}
    for i in range(struct.unpack(">H", data[4:6])[0]):
        tag, _, offset, length = struct.unpack(">4sIII", data[12 + 16 * i:28 + 16 * i])
        tables[tag] = data[offset:offset + length]
    names = {}
    name = tables.get(b"name", b"")
    if len(name) >= 6:
        _, count, strings = struct.unpack(">HHH", name[:6])
        for i in range(count):
            platform, _, _, name_id, length, offset = struct.unpack(">HHHHHH", name[6 + 12 * i:18 + 12 * i])
            raw = name[strings + offset:strings + offset + length]
            text = raw.decode("utf-16-be", "ignore") if platform in (0, 3) else raw.decode("latin-1", "ignore")
            if text and (platform == 3 or name_id not in names):
                names[name_id] = text
    family = names.get(16) or names.get(1)
    if not family:
        return None
    os2 = tables.get(b"OS/2", b"")
    weight = struct.unpack(">H", os2[4:6])[0] if len(os2) >= 6 else 400
    italic = len(os2) >= 64 and bool(struct.unpack(">H", os2[62:64])[0] & 1)
    weights = str(weight)
    fvar = tables.get(b"fvar", b"")
    if len(fvar) >= 16:
        start, _, axes, size = struct.unpack(">HHHH", fvar[4:12])
        for i in range(axes):
            axis = fvar[start + size * i:start + size * (i + 1)]
            if axis[:4] == b"wght":
                low, _, high = (value / 65536 for value in struct.unpack(">iii", axis[4:16]))
                weights = f"{round(low)} {round(high)}"
    return dict(family=family, weight=weights, style="italic" if italic else "normal")


class Brand:
    def __init__(self, path):
        self.path = path
        self.root = os.path.dirname(os.path.abspath(path))
        try:
            with open(path, encoding="utf-8") as handle:
                self.raw = raw = json.load(handle)
        except (OSError, ValueError) as err:
            self.fail(f"cannot be read ({err})")
        self.name = raw.get("name") or self.fail("name is missing")
        palette = raw.get("colors")
        if not isinstance(palette, dict):
            self.fail("colors is missing")
        roles = raw.get("roles")
        if not isinstance(roles, dict):
            self.fail("roles is missing")
        c = self.c = {}
        for role in REQUIRED:
            if roles.get(role) is None:
                self.fail(f"roles.{role} is missing")
        for role, value in roles.items():
            if value is not None:
                c[role] = self.colour(value, palette, f"roles.{role}")
        self.dark = luminance(c["background"]) < 0.22
        white = "#ffffff"
        c.setdefault("highlight", c["accent"])
        c.setdefault("secondary", c["highlight"])
        c.setdefault("surface", mix(c["background"], white, 0.07 if self.dark else 0.5))
        if "muted" not in c:                    # as soft as still reads: the lightest mix that keeps 4.6 to 1
            c["muted"] = next((m for m in (mix(c["text"], c["background"], share / 100) for share in range(42, 9, -3))
                               if contrast(m, c["background"]) >= 4.6), c["text"])
        fonts = raw.get("fonts")
        if not isinstance(fonts, dict):
            self.fail("fonts is missing")
        self.f = {k: fonts.get(k) or self.fail(f"fonts.{k} is missing") for k in ("display", "body", "label")}
        self.mark = None
        if raw.get("mark"):
            mark = os.path.join(self.root, raw["mark"])
            if not os.path.exists(mark):
                self.fail(f"mark: {mark} does not exist")
            self.mark = mark
        t = self.type = {**dict(label_case="upper", label_lead="none", separator="/", emphasis="plain",
                                heading_weight=500, heading_tracking=-0.05, heading_case="as-written", heading_scale=1),
                         **(raw.get("type") or {})}
        for key, allowed in TYPE.items():
            if t[key] not in allowed:
                self.fail(f"type.{key} is {t[key]!r}, expected one of {', '.join(allowed)}")
        d = self.deck = {**dict(chrome="rail", backdrop="soft", radius=0, keys="updown", transition="rise"), **(raw.get("deck") or {})}
        for key, allowed in DECK.items():
            if d[key] not in allowed:
                self.fail(f"deck.{key} is {d[key]!r}, expected one of {', '.join(allowed)}")
        self.motion = {**MOTION, **(d.get("motion") or {})}
        for key, value in self.motion.items():
            if not isinstance(value, (int, float)) or value < 0:
                self.fail(f"deck.motion.{key} is {value!r}, expected milliseconds")
        self.faces = self.find_faces()

    def fail(self, msg):
        raise SystemExit(f"{self.path}: {msg}")

    def colour(self, value, palette, key):
        if isinstance(value, str) and not value.startswith("#"):
            if value not in palette:
                self.fail(f"{key} points at {value!r}, which is not in colors")
            value, key = palette[value], f"colors.{value}"
        if not (isinstance(value, str) and HEX.match(value)):
            self.fail(f"{key} is {value!r}, not a #rgb or #rrggbb colour")
        value = value.lower()
        return "#" + "".join(ch * 2 for ch in value[1:]) if len(value) == 4 else value

    def find_faces(self):
        """Font files for the three families: listed in font_files, or read from .ttf/.otf files in fonts/."""
        wanted = {family.lower() for family in self.f.values()}
        faces, seen = [], set()
        for entry in self.raw.get("font_files") or []:
            file = os.path.join(self.root, entry.get("file", ""))
            if not os.path.isfile(file):
                self.fail(f"font_files: {file} does not exist")
            faces.append(dict(family=entry.get("family") or self.fail("font_files: an entry has no family"), file=file,
                              weight=str(entry.get("weight", "400")), style=entry.get("style", "normal")))
            seen.add(os.path.abspath(file))
        folder = os.path.join(self.root, "fonts")
        for name in sorted(os.listdir(folder)) if os.path.isdir(folder) else []:
            file = os.path.join(folder, name)
            if os.path.abspath(file) in seen or not name.lower().endswith((".ttf", ".otf")):
                continue
            try:
                info = font_info(file)
            except (OSError, struct.error):
                info = None
            if info:
                faces.append(dict(info, file=file))
        return [face for face in faces if face["family"].lower() in wanted]

    def licences(self):
        folder = os.path.join(self.root, "fonts")
        return [os.path.join(folder, name) for name in sorted(os.listdir(folder))
                if name.lower().endswith((".txt", ".md"))] if os.path.isdir(folder) else []

    def stack(self, role):
        family = self.f[role]
        if family in GENERIC:
            return GENERIC[family]
        low = family.lower()
        generic = "monospace" if "mono" in low or "code" in low else "serif" if "serif" in low and "sans" not in low else "sans-serif"
        return f'"{family}",{GENERIC[generic]}'

    def label(self, text):
        return text.upper() if self.type["label_case"] == "upper" else text

    def variables(self):
        c, t, m = self.c, self.type, self.motion
        bg, text, accent = c["background"], c["text"], c["accent"]
        deep = mix(bg, text, 0.045)
        on_accent = max(("#ffffff", bg, text), key=lambda option: contrast(option, accent))
        shadow = "0 1.4em 3em -1.6em rgba(0,0,0,.75)" if self.dark else f"0 1.4em 3.1em -1.9em {rgba(mix(text, '#000000', 0.4), 0.42)}"
        stage = "var(--bg)" if self.deck["backdrop"] == "flat" else (
            f"radial-gradient(ellipse at 80% 75%,{rgba(c['surface'], 0.6)},transparent 62%),linear-gradient(135deg,{bg},{deep})")
        return {
            "bg": bg, "bg-deep": deep, "surface": c["surface"], "text": text, "muted": c["muted"],
            "soft": mix(text, bg, 0.22), "accent": accent, "highlight": c["highlight"], "secondary": c["secondary"],
            "on-accent": on_accent, "line": c.get("line") or rgba(text, 0.18), "line-solid": mix(bg, text, 0.22),
            "tint": rgba(accent, 0.07), "tint-strong": rgba(accent, 0.16), "media-bg": mix(bg, text, 0.08),
            "rail-bg": rgba(c["surface"], 0.55), "stage-bg": stage, "shadow": shadow,
            "font-display": self.stack("display"), "font-body": self.stack("body"), "font-label": self.stack("label"),
            "heading-weight": t["heading_weight"], "heading-tracking": f"{t['heading_tracking']}em",
            "heading-case": "uppercase" if t["heading_case"] == "upper" else "none", "heading-scale": t["heading_scale"],
            "em-style": "italic" if t["emphasis"] == "italic" else "normal",
            "label-case": "uppercase" if t["label_case"] == "upper" else "none",
            "label-tracking": ".16em" if t["label_case"] == "upper" else ".02em",
            "label-weight": 700 if self.f["label"] == self.f["body"] else 500,
            "radius": f"{self.deck['radius']}px",
            "t-delay": f"{m['delay_ms']}ms", "t-draw": f"{m['draw_ms']}ms", "t-gap": f"{m['gap_ms']}ms", "t-slide": f"{m['slide_ms']}ms",
        }

    def css(self, font_dir="assets/fonts"):
        lines = ["/* Written by the build from brand.json. Change the brand file, not this one. */"]
        for face in self.faces:
            kind = {"ttf": "truetype", "otf": "opentype", "woff": "woff", "woff2": "woff2"}[face["file"].rsplit(".", 1)[-1].lower()]
            lines.append(f"@font-face{{font-family:\"{face['family']}\";src:url('{font_dir}/{os.path.basename(face['file'])}') "
                         f"format('{kind}');font-weight:{face['weight']};font-style:{face['style']};font-display:swap}}")
        lines.append(":root{" + ";".join(f"--{key}:{value}" for key, value in self.variables().items()) + "}")
        lines.append(f":root{{color-scheme:{'dark' if self.dark else 'light'}}}")
        return "\n".join(lines) + "\n"

    def problems(self):
        """What will not read or will not travel. PROBLEM lines must be fixed; NOTE lines are for the owner."""
        c, out = self.c, []
        for a, b, least, what in (("text", "background", 7, "body text on the background"),
                                  ("muted", "background", 4.2, "secondary text on the background"),
                                  ("accent", "background", 2.6, "rules, labels and numbers in the accent colour"),
                                  ("highlight", "background", 3, "emphasised words in headings"),
                                  ("text", "surface", 7, "text on frames and panels")):
            ratio = contrast(c[a], c[b])
            if ratio < least:
                out.append(f"PROBLEM {what}: {a} {c[a]} on {b} {c[b]} has a contrast of {ratio:.1f} to 1; it needs {least} or more")
        have = {face["family"].lower() for face in self.faces}
        for role, family in self.f.items():
            if family not in GENERIC and family.lower() not in have:
                out.append(f"NOTE fonts.{role} is {family!r} and no file for it is in {os.path.join(self.root, 'fonts')}; "
                           "a deck will show it only on machines where it is installed")
        return out
