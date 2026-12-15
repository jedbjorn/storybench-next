# Modified by Storybench for cross-platform production. See ../NOTICE.
"""The one place that reads a brand file (brand.json). The graphics tools ask a Brand for roles
(background, text, accent ...), font families and a few look switches, and never for a colour by its name.

    brand = kit.Brand("brand/brand.json")
    brand.c["accent"]        a "#rrggbb" colour           brand.f["display"]   a font family
    brand.label("Eyebrow")   upper-cased or as written    brand.mark           inner SVG of the mark, or None

brand.json: "colors" is the brand's own palette; "roles" maps each role to a palette name or a "#hex".
Roles: background, text, accent (required); highlight (default accent), surface (background),
thumbnail_headline (text), caption (text), caption_edge (background), caption_highlight (highlight). Without
"roles", the old palette names
night, paper, blue, blue_hi and tile are used. Optional blocks, with the defaults used when they are absent:
"type": {"label_case": "upper" | "as-written", "label_lead": "slash" | "none", "separator": "/",
         "emphasis": "italic" | "plain"}
"cards": {"title_seconds": 3.2, "chapter_seconds": 3.2, "sound": "none" | "swell"}
"thumbnail": {"layout": null, "tilt": 3.5, "headline_font": "body", "headline_weight": 700}
Also "name", "fonts" {display, body, label}, "fontconfig" (a fonts.conf next to the file) and "mark" (an SVG
with a 32x32 viewBox, or null for a brand without one). Standard library only; fit() also uses Pillow and fc-match
when they are there, and leaves sizes alone when they are not.
"""
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
from xml.sax.saxutils import escape

HEX = re.compile(r"#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})\Z")
OLD_NAMES = dict(background="night", text="paper", accent="blue", highlight="blue_hi", surface="tile")
FALLBACK = dict(highlight="accent", surface="background", thumbnail_headline="text", caption="text",
                caption_edge="background", caption_highlight="highlight")  # in the order they are resolved, after the required three
ROLES = ("background", "text", "accent", *FALLBACK)
TYPE = dict(label_case=("upper", "as-written"), label_lead=("slash", "none"), emphasis=("italic", "plain"))


def windows_fonts_conf(conf):
    """A brand's fonts.conf includes the system's by its Linux path, so on Windows it would find no installed
    font. Returns a file that includes the brand's and then the one installed with fc-match."""
    exe = shutil.which("fc-match")
    if not exe:
        return conf
    system = os.path.join(os.path.dirname(os.path.dirname(exe)), "etc", "fonts", "fonts.conf")
    includes = "".join(f'  <include ignore_missing="yes">{escape(p.replace(os.sep, "/"))}</include>\n' for p in (conf, system))
    text = f'<?xml version="1.0"?>\n<fontconfig>\n{includes}</fontconfig>\n'
    path = os.path.join(tempfile.gettempdir(), f"storybench-video-fonts-{hashlib.sha1(text.encode()).hexdigest()[:10]}.conf")
    with open(path, "w", encoding="utf-8") as f:
        f.write(text)
    return path


BROWSERS = ("chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "chrome", "msedge",
            "microsoft-edge", "brave")


def find_browser():
    """A Chromium-family browser for page screenshots: one on the PATH, else the usual install folders on Windows
    (Chrome, then Edge, which every Windows 10 and 11 machine has, then Brave and Chromium). None if there is none."""
    for key in ("DECK_BROWSER", "CHROMIUM"):
        named = os.environ.get(key, "").strip().strip('"')
        if named:
            return shutil.which(named)
    if hasattr(os, "uname") and os.uname().sysname == "Darwin":
        for folder in ("/Applications", os.path.expanduser("~/Applications")):
            for app in ("Google Chrome", "Chromium", "Brave Browser", "Microsoft Edge"):
                binary = os.path.join(folder, app + ".app", "Contents", "MacOS", app)
                if os.path.isfile(binary):
                    return binary
    found = next((p for p in map(shutil.which, BROWSERS) if p), None)
    if found or os.name != "nt":
        return found
    roots = [os.environ.get(k) for k in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA")]
    places = [os.path.join(root, *tail) for root in roots if root for tail in (
        ("Google", "Chrome", "Application", "chrome.exe"), ("Microsoft", "Edge", "Application", "msedge.exe"),
        ("BraveSoftware", "Brave-Browser", "Application", "brave.exe"), ("Chromium", "Application", "chrome.exe"))]
    return next((p for p in places if os.path.exists(p)), None)


class Brand:
    def __init__(self, path):
        self.path = path
        self.root = os.path.dirname(os.path.abspath(path))
        try:
            self.raw = raw = json.load(open(path, encoding="utf-8"))
        except (OSError, ValueError) as err:
            self.fail(f"cannot be read ({err})")
        self.name = raw.get("name") or self.fail("name is missing")
        palette = raw.get("colors")
        if not isinstance(palette, dict):
            self.fail("colors is missing")
        roles = raw.get("roles") or {r: n for r, n in OLD_NAMES.items() if n in palette}
        self.c = {}
        for role in ROLES:
            if roles.get(role) is not None:
                self.c[role] = self.colour(roles[role], palette, f"roles.{role}")
            elif role in FALLBACK:
                self.c[role] = self.c[FALLBACK[role]]
            else:
                self.fail(f"roles.{role} is missing")
        fonts = raw.get("fonts")
        if not isinstance(fonts, dict):
            self.fail("fonts is missing")
        self.f = {k: fonts.get(k) or self.fail(f"fonts.{k} is missing") for k in ("display", "body", "label")}
        self.env = dict(os.environ)
        conf = raw.get("fontconfig") and os.path.join(self.root, raw["fontconfig"])
        if conf and os.path.exists(conf):
            self.env["FONTCONFIG_FILE"] = conf
            if os.name == "nt":
                self.env["FONTCONFIG_FILE"] = windows_fonts_conf(conf)
                self.env["PANGOCAIRO_BACKEND"] = "fc"   # or rsvg-convert asks Windows for fonts and misses the brand's
        self.mark = None
        if raw.get("mark"):
            mark = os.path.join(self.root, raw["mark"])
            if not os.path.exists(mark):
                self.fail(f"mark: {mark} does not exist")
            self.mark = re.sub(r"</?svg[^>]*>", "", open(mark, encoding="utf-8").read())
        t = {**dict(label_case="upper", label_lead="slash", separator="/", emphasis="italic"), **(raw.get("type") or {})}
        for key, allowed in TYPE.items():
            if t[key] not in allowed:
                self.fail(f"type.{key} is {t[key]!r}, expected one of {', '.join(allowed)}")
        self.lead, self.separator, self.italic = t["label_lead"] == "slash", t["separator"], t["emphasis"] == "italic"
        self.upper = t["label_case"] == "upper"
        self.cards = {**dict(title_seconds=3.2, chapter_seconds=3.2, sound="none"), **(raw.get("cards") or {})}
        if self.cards["sound"] not in ("none", "swell"):
            self.fail(f"cards.sound is {self.cards['sound']!r}, expected none or swell")
        self.thumbnail = {**dict(layout=None, tilt=3.5, headline_font="body", headline_weight=700),
                          **(raw.get("thumbnail") or {})}
        if self.thumbnail["headline_font"] not in self.f:
            self.fail(f"thumbnail.headline_font is {self.thumbnail['headline_font']!r}, expected display, body or label")

    def fail(self, msg):
        raise SystemExit(f"{self.path}: {msg}")

    def colour(self, value, palette, key):
        if isinstance(value, str) and not value.startswith("#"):
            if value not in palette:
                self.fail(f"{key} points at {value!r}, which is not in colors")
            value, key = palette[value], f"colors.{value}"
        if not (isinstance(value, str) and HEX.match(value)):
            self.fail(f"{key} is {value!r}, not a #rgb or #rrggbb colour")
        return "#" + "".join(ch * 2 for ch in value[1:]) if len(value) == 4 else value

    def label(self, text):
        return text.upper() if self.upper else text

    def fit(self, lines, role, size, width, tracking=-0.03, weight=None):
        """The largest size, up to `size`, at which every line fits in `width` px. lines: [(text, italic)].
        A wide typeface at a size chosen for a narrow one would otherwise run off the frame."""
        try:
            from PIL import ImageFont
            need = 0
            for text, italic in lines:
                pattern = self.f[role] + (":italic" if italic and self.italic else "") + (f":weight={weight}" if weight else "")
                file = subprocess.check_output(["fc-match", "-f", "%{file}", pattern], env=self.env, text=True, encoding="utf-8")
                need = max(need, ImageFont.truetype(file, 200).getlength(text) / 200 + tracking * len(text))
            return size if need * size <= width else int(width / need)
        except Exception:
            return size
