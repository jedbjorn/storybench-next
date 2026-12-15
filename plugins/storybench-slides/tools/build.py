"""deck.json -> dist/: the deck as one folder that opens from index.html with no server and no network.

    python build.py <deck folder> [--brand brand.json] [--out dist]

Reads <deck folder>/deck.json (the fields of every layout are in skills/outline/layouts.md), the brand
file named by the workspace's presentations.json (or --brand), and the engine beside this tool. Writes
index.html, presenter.html, brand.css, the engine files, the fonts and every asset the deck names. The
output folder is replaced on each build, so nothing in it is edited by hand.

Prints one line per PROBLEM (the build stops), WARN (it built, but look) and NOTE, then a summary.
Text fields take *emphasis*, **strong** and a line break for each "\\n"; everything else is shown as typed.
"""
import html
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import time

import brandkit
import diagram

HERE = os.path.dirname(os.path.abspath(__file__))
ENGINE = os.path.join(os.path.dirname(HERE), "engine")
PROFILE = "presentations.json"
MARKER = ".built-by-presentation-pipeline"
LAYOUTS = ("title", "points", "story", "split", "media", "gallery", "quote", "numbers", "section", "closing", "custom")
e = html.escape


def find_up(start, name):
    folder = os.path.abspath(start)
    while True:
        if os.path.exists(os.path.join(folder, name)):
            return os.path.join(folder, name)
        parent = os.path.dirname(folder)
        if parent == folder:
            return None
        folder = parent


def remove_tree(path):
    """Deletes a folder this tool made. Windows refuses to delete a file another program holds open (a clip
    playing in the deck, a picture in a viewer) and a read-only one (copied out of a zip): clear the flag,
    try for a few seconds, then say what to close."""
    def writable(function, target, *_):
        try:
            os.chmod(target, stat.S_IWRITE)
            function(target)
        except OSError:
            pass
    for _ in range(25):
        if not os.path.exists(path):
            return
        shutil.rmtree(path, onerror=writable)
        if os.path.exists(path):
            time.sleep(0.2)
    if os.path.exists(path):
        raise SystemExit(f"{path} could not be emptied: a program has a file in it open. Close the deck's browser tab "
                         "(or whatever shows a file from it) and run this again.")


def read_json(path):
    try:
        with open(path, encoding="utf-8") as handle:
            return json.load(handle)
    except (OSError, ValueError) as err:
        raise SystemExit(f"{path}: cannot be read ({err})")


def fmt(text):
    out = html.escape(str(text), quote=False)
    out = re.sub(r"\*\*(.+?)\*\*", r"<strong>\1</strong>", out)
    out = re.sub(r"\*(.+?)\*", r"<em>\1</em>", out)
    return out.replace("\n", " <br>")        # the space keeps words apart where a narrow screen drops the break


def plain(text):
    return re.sub(r"\*+", "", str(text)).replace("\n", " ")


def paras(value):
    if not value:
        return []
    return [str(item) for item in value] if isinstance(value, list) else [str(value)]


def slug(text):
    return re.sub(r"[^a-z0-9]+", "-", plain(text).lower()).strip("-") or "slide"


def probe_aspect(path):
    """width/height of a video or picture, through ffprobe when it is installed."""
    if not shutil.which("ffprobe"):
        return None
    try:
        out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height",
                              "-of", "csv=p=0:s=x", path], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30).stdout.strip()
        width, height = (int(part) for part in out.split("\n")[0].split("x")[:2])
        return f"{width}/{height}" if width and height else None
    except (ValueError, OSError, subprocess.SubprocessError):
        return None


def ratio(aspect):
    try:
        width, height = (float(part) for part in str(aspect).replace(":", "/").split("/"))
        return width / height
    except (ValueError, ZeroDivisionError):
        raise ValueError(f"aspect is {aspect!r}, expected a form like 16/9")


class Builder:
    def __init__(self, deck_dir, brand_path=None, out=None):
        self.dir = os.path.abspath(deck_dir)
        spec_path = os.path.join(self.dir, "deck.json")
        if not os.path.exists(spec_path):
            raise SystemExit(f"{spec_path} does not exist. The outline skill writes it; deck.py new makes a starter.")
        self.spec = read_json(spec_path)
        profile_path = find_up(self.dir, PROFILE)
        self.profile = read_json(profile_path) if profile_path else {}
        workspace = os.path.dirname(profile_path) if profile_path else os.path.dirname(self.dir)
        brand_path = brand_path or self.spec.get("brand") and os.path.join(self.dir, self.spec["brand"]) or os.path.join(
            workspace, self.profile.get("brand", "brand/brand.json"))
        if not os.path.exists(brand_path):
            raise SystemExit(f"{brand_path} does not exist. Run the setup skill, or pass --brand.")
        self.brand = brandkit.Brand(brand_path)
        self.brand.motion.update({k: v for k, v in (self.spec.get("timing") or {}).items() if k in brandkit.MOTION})
        self.out = os.path.abspath(out or os.path.join(self.dir, "dist"))
        self.problems, self.warnings, self.notes = [], [], []
        self.copies = {}          # path inside dist -> source file
        self.posters = []         # (video source, seconds, path inside dist)
        self.where = "deck"
        self.states = 0

    # ---- reporting -----------------------------------------------------------------------------
    def problem(self, msg):
        self.problems.append(f"PROBLEM {self.where}: {msg}")

    def warn(self, msg):
        self.warnings.append(f"WARN {self.where}: {msg}")

    def budget(self, value, limit, what):
        if value and len(plain(value)) > limit:
            self.warn(f"{what} is {len(plain(value))} characters; over about {limit} it rarely fits or gets read")

    # ---- assets --------------------------------------------------------------------------------
    def asset(self, rel, what="file"):
        """Schedules a file named in deck.json for copying and returns its address inside the deck."""
        if not isinstance(rel, str) or not rel:
            self.problem(f"{what} is not a path")
            return ""
        if re.match(r"[a-z]+://", rel) or rel.startswith("//"):
            self.problem(f"{what} {rel!r} is a web address; a deck that works offline carries its own files")
            return ""
        source = os.path.normpath(os.path.join(self.dir, rel))
        if not source.startswith(self.dir + os.sep) or not os.path.isfile(source):
            self.problem(f"{what} {rel!r} is not a file inside the deck folder")
            return ""
        target = os.path.relpath(source, self.dir).replace(os.sep, "/")
        if not target.startswith("assets/"):
            target = "assets/" + target
        self.copies[target] = source
        return target

    def svg_file(self, rel):
        target = self.asset(rel, "diagram")
        if not target:
            return ""
        self.copies.pop(target)                      # inlined, not linked
        with open(os.path.join(self.dir, rel), encoding="utf-8") as handle:
            markup = handle.read()
        markup = re.sub(r"<\?xml.*?\?>|<!DOCTYPE.*?>", "", markup, flags=re.S).strip()
        if not markup.startswith("<svg"):
            self.problem(f"diagram {rel!r} does not start with an <svg> element")
            return ""
        if re.search(r"""(?:href|src)\s*=\s*["'](?:https?:)?//""", markup):
            self.problem(f"diagram {rel!r} loads something from the web")
        return markup

    def drawing(self, value, ident, alt, wide=False, story=False):
        """A diagram from an SVG file or from a generator spec: (html, stages, aspect)."""
        if isinstance(value, dict):
            try:
                markup, stages, aspect = diagram.render(value, wide, ident)
            except ValueError as err:
                self.problem(str(err))
                return "", 0, "16/9"
        else:
            markup = self.svg_file(value)
            steps = [int(n) for n in re.findall(r'data-step="(\d+)"', markup)]
            stages = max(steps, default=0)
            box = re.search(r'viewBox="[\d.\s-]*?([\d.]+)\s+([\d.]+)"', markup)
            aspect = f"{box.group(1)}/{box.group(2)}" if box else "16/9"
        if not alt:
            self.warn("the diagram has no alt text; say in one sentence what it shows")
        staged = f' data-story="{ident}" data-stages="{stages}"' if stages and (story or stages > 1) else ""
        return (f'<div class="diagram"{staged} role="img" aria-label="{e(alt or "")}" style="--aspect:{aspect}">{markup}</div>',
                stages, aspect)

    def visual(self, value, ident, cls):
        """The picture beside the copy on a title, split or closing slide."""
        if not value:
            return ""
        if not isinstance(value, dict) or not (value.get("diagram") or value.get("image")):
            self.problem('visual needs "diagram" or "image"')
            return ""
        if value.get("diagram"):
            return f'<div class="{cls}">{self.drawing(value["diagram"], ident, value.get("alt"))[0]}</div>'
        if not value.get("alt"):
            self.warn("the image has no alt text")
        return f'<div class="{cls}"><img src="{e(self.asset(value["image"], "image"))}" alt="{e(value.get("alt") or "")}"></div>'

    def media(self, item, aspect=None):
        """A clip, a picture or a stand-in inside a frame: (html, aspect, is video)."""
        kinds = [k for k in ("video", "image", "placeholder") if item.get(k)]
        if len(kinds) != 1:
            self.problem('a media item needs exactly one of "video", "image" or "placeholder"')
            return "", aspect or "16/9", False
        kind, alt = kinds[0], item.get("alt") or ""
        if kind == "placeholder":
            aspect = item.get("aspect") or aspect or "16/9"
            self.warn(f'a stand-in is still in place of real media ("{item["placeholder"]}")')
            width, height = 1600, round(1600 / ratio(aspect))
            return (f'<svg class="frame-media placeholder" viewBox="0 0 {width} {height}" role="img" aria-label="{e(alt or item["placeholder"])}">'
                    f'<path class="d-guide" d="M0 0L{width} {height}M{width} 0L0 {height}"/>'
                    f'<rect class="d-fill" x="{width / 2 - 330}" y="{height / 2 - 56}" width="660" height="112" rx="4"/>'
                    f'<text class="d-label" style="font-size:34px" x="{width / 2}" y="{height / 2}" text-anchor="middle" dominant-baseline="middle">'
                    f'{e(item["placeholder"])}</text></svg>', aspect, False)
        target = self.asset(item[kind], kind)
        source = self.copies.get(target, "")
        aspect = item.get("aspect") or aspect or (source and probe_aspect(source)) or "16/9"
        if not alt:
            self.warn(f"the {kind} {item[kind]!r} has no alt text")
        if kind == "image":
            fit = ' data-fit="cover"' if item.get("fit") == "cover" else ""
            return f'<img class="frame-media" src="{e(target)}" alt="{e(alt)}"{fit}>', aspect, False
        poster = self.asset(item["poster"], "poster") if item.get("poster") else ""
        if not poster and source:
            poster = "assets/posters/" + os.path.splitext(os.path.basename(target))[0] + ".jpg"
            self.posters.append((source, float(item.get("poster_at", 1)), poster))
        kind_attr = ' data-autoplay="off"' if item.get("autoplay") is False else ""
        return (f'<video controls muted playsinline preload="metadata" poster="{e(poster)}" aria-label="{e(alt)}"{kind_attr}>'
                f'<source src="{e(target)}" type="video/{"webm" if target.lower().endswith(".webm") else "mp4"}">'
                f'<a href="{e(target)}">Open the video.</a></video>'
                f'<img class="print-poster" src="{e(poster)}" alt="{e(alt)}">', aspect, True)

    # ---- pieces shared by layouts ------------------------------------------------------------------
    def heading_row(self, s, ident):
        if not s.get("heading"):
            self.problem('"heading" is missing')
        self.budget(s.get("heading"), 60, "the heading")
        aside = f'<p class="heading-aside">{fmt(s["aside"])}</p>' if s.get("aside") else ""
        self.budget(s.get("aside"), 110, "the aside")
        return f'<div class="heading-row"><h2 id="{ident}-h">{fmt(s.get("heading", ""))}</h2>{aside}</div>'

    def copy_blocks(self, blocks, level="h3"):
        parts = []
        for i, block in enumerate(blocks or []):
            if i:
                parts.append('<div class="copy-rule"></div>')
            if block.get("eyebrow"):
                parts.append(f'<span class="eyebrow">{fmt(block["eyebrow"])}</span>')
            if block.get("title"):
                parts.append(f'<{level}>{fmt(block["title"])}</{level}>')
            if block.get("lede"):
                parts.append(f'<p class="copy-lede">{fmt(block["lede"])}</p>')
            for text in paras(block.get("text")):
                self.budget(text, 260, "a paragraph beside the media")
                parts.append(f"<p>{fmt(text)}</p>")
        return "".join(parts)

    def contact(self, value):
        if not value:
            return ""
        if not value.get("text"):
            self.problem('contact needs "text" (the address or line to show)')
            return ""
        tag, href = ("a", f' href="{e(value["href"])}"') if value.get("href") else ("div", "")
        name = f'<span class="contact-name">{fmt(value["name"])}</span>' if value.get("name") else ""
        label = f'<span>{fmt(value["label"])}</span>' if value.get("label") else ""
        mark = ' <span aria-hidden="true">↗</span>' if href else ""
        return f'<{tag} class="contact"{href}>{label}<strong>{fmt(value["text"])}{mark}</strong></{tag}>{name}'

    # ---- layouts -----------------------------------------------------------------------------------
    def layout_title(self, s, ident):
        if not s.get("heading"):
            self.problem('"heading" is missing')
        self.budget(s.get("heading"), 48, "the heading")
        self.budget(s.get("lede"), 150, "the lede")
        visual = self.visual(s.get("visual"), ident + "-v", "title-visual")
        copy = f'<h1 id="{ident}-h">{fmt(s.get("heading", ""))}</h1>'
        if s.get("lede"):
            copy += f'<p class="lede">{fmt(s["lede"])}</p>'
        if s.get("byline"):
            copy += f'<div class="small-rule"></div><p class="byline">{fmt(s["byline"])}</p>'
        return f'<div class="slide-body{"" if visual else " no-visual"}"><div class="title-copy">{copy}</div>{visual}</div>'

    def layout_points(self, s, ident):
        items = s.get("items") or []
        if not 2 <= len(items) <= 5:
            self.problem(f'"items" has {len(items)} entries; a points slide carries 2 to 5')
        self.budget(s.get("heading"), 60, "the heading")
        statement = s.get("statement") or {}
        left = ""
        if statement:
            left = '<div class="points-statement">'
            if statement.get("label"):
                left += f'<span class="label">{fmt(statement["label"])}</span>'
            left += f'<p class="statement">{fmt(statement.get("text", ""))}</p>'
            for text in paras(statement.get("body")):
                self.budget(text, 220, "the statement's body")
                left += f'<p class="body-copy">{fmt(text)}</p>'
            left += "</div>"
        reveal = s.get("reveal", True)
        rows = ""
        for i, item in enumerate(items):
            if not item.get("title"):
                self.problem(f"item {i + 1} has no title")
            self.budget(item.get("title"), 42, f"item {i + 1}'s title")
            self.budget(item.get("text"), 90, f"item {i + 1}'s text")
            attr = f' data-reveal style="--i:{i}"' if reveal else ""
            text = f'<p>{fmt(item["text"])}</p>' if item.get("text") else ""
            rows += f'<div class="point"{attr}><span>{i + 1:02d}</span><h3>{fmt(item.get("title", ""))}</h3>{text}</div>'
        head = f'<div class="list-heading"><span class="eyebrow">{fmt(s["list_label"])}</span></div>' if s.get("list_label") else ""
        return (f'<div class="slide-body"><h2 id="{ident}-h">{fmt(s.get("heading", ""))}</h2>'
                f'<div class="points-layout{"" if left else " no-statement"}">{left}<div class="points-list">{head}{rows}</div></div></div>')

    def layout_story(self, s, ident):
        if not s.get("diagram"):
            self.problem('"diagram" is missing: an SVG file or a generator spec')
            return ""
        drawing, stages, _ = self.drawing(s["diagram"], ident, s.get("alt"), wide=True, story=True)
        labels = s.get("stages") or []
        if stages and len(labels) != stages:
            self.problem(f'the diagram builds in {stages} stages and "stages" names {len(labels)}; they must match')
        if stages > 5:
            self.warn(f"{stages} stages is a lot to hold a room through; 3 or 4 is usual")
        buttons = "".join(f'<button type="button" data-story-stage="{i + 1}" aria-pressed="{str(i + 1 == stages).lower()}">'
                          f'<span>{i + 1:02d}</span>{fmt(text)}</button>' for i, text in enumerate(labels))
        for text in labels:
            self.budget(text, 34, "a stage label")
        self.states += max(0, stages - 1)
        return (f'<div class="slide-body">{self.heading_row(s, ident)}{drawing}'
                f'<div class="story-controls" data-story-controls="{ident}" style="--stages:{max(1, stages)}" aria-label="Stages of the diagram">'
                f'{buttons}<button type="button" class="story-replay" data-story-replay aria-label="Replay the build">↻ <span>Replay</span></button>'
                f'<span class="sr-only story-status" role="status" aria-live="polite"></span></div></div>')

    def layout_split(self, s, ident):
        if not s.get("heading"):
            self.problem('"heading" is missing')
        self.budget(s.get("heading"), 54, "the heading")
        self.budget(s.get("lede"), 130, "the lede")
        copy = f'<h2 id="{ident}-h">{fmt(s.get("heading", ""))}</h2>'
        if s.get("lede"):
            copy += f'<p class="lede">{fmt(s["lede"])}</p>'
        for text in paras(s.get("body")):
            self.budget(text, 240, "a body paragraph")
            copy += f'<p class="body-copy">{fmt(text)}</p>'
        value = s.get("visual") or {}
        if value.get("diagram"):
            inner = self.drawing(value["diagram"], ident + "-v", value.get("alt"))[0]
        elif value.get("image"):
            if not value.get("alt"):
                self.warn("the image has no alt text")
            inner = f'<div class="split-image"><img src="{e(self.asset(value["image"], "image"))}" alt="{e(value.get("alt") or "")}"></div>'
        else:
            self.problem('"visual" needs "diagram" or "image"; for copy alone use a section or quote slide')
            inner = ""
        note = s.get("note") or {}
        note_label = f'<span class="eyebrow">{fmt(note["label"])}</span>' if note.get("label") else ""
        note_html = f'<div class="split-note">{note_label}<p>{fmt(note.get("text", ""))}</p></div>' if note else ""
        return (f'<div class="slide-body"><div class="split-layout"{" data-flip" if s.get("flip") else ""}>'
                f'<div class="split-copy">{copy}</div><div class="split-visual">{inner}{note_html}</div></div></div>')

    def layout_media(self, s, ident):
        tabs = s.get("tabs")
        if bool(tabs) == bool(s.get("media")):
            self.problem('a media slide needs "media" (one item) or "tabs" (several), not both')
            return ""
        if tabs:
            if not 2 <= len(tabs) <= 5:
                self.problem(f'"tabs" has {len(tabs)} entries; 2 to 5 fit the frame\'s bar')
            aspect = s.get("aspect")
            bar, panels = "", ""
            for i, item in enumerate(tabs):
                inner, aspect, _ = self.media(item, aspect)
                on = i == 0
                bar += (f'<button type="button" role="tab" id="{ident}-tab-{i}" aria-controls="{ident}-panel-{i}" '
                        f'aria-selected="{str(on).lower()}" tabindex="{0 if on else -1}">{fmt(item.get("label") or f"Clip {i + 1}")}</button>')
                panels += f'<div role="tabpanel" id="{ident}-panel-{i}" aria-labelledby="{ident}-tab-{i}"{"" if on else " hidden"}>{inner}</div>'
            frame = (f'<div class="frame" data-tabset style="--aspect:{aspect};--aspect-n:{ratio(aspect):.4f}">'
                     f'<div class="frame-bar" role="tablist" aria-label="{e(s.get("tabs_label") or "Choose what to show")}">{bar}</div>{panels}</div>')
            self.states += len(tabs) - 1
        else:
            item = s["media"]
            inner, aspect, _ = self.media(item)
            bar = f'<div class="frame-bar"><span class="frame-dot"></span><span>{fmt(item["label"])}</span></div>' if item.get("label") else ""
            frame = f'<figure class="frame" style="--aspect:{aspect};--aspect-n:{ratio(aspect):.4f}">{bar}{inner}</figure>'
        copy = self.copy_blocks(s.get("copy")) + self.contact(s.get("contact"))
        column = f'<div class="copy-col">{copy}</div>' if copy else ""
        return (f'<div class="slide-body">{self.heading_row(s, ident)}'
                f'<div class="media-stage{"" if column else " no-copy"}">{frame}{column}</div></div>')

    def layout_gallery(self, s, ident):
        items = s.get("items") or []
        if not 2 <= len(items) <= 6:
            self.problem(f'"items" has {len(items)} entries; a gallery carries 2 to 6')
        aspect = s.get("aspect")
        panels, tabs, video = "", "", False
        for i, item in enumerate(items):
            inner, aspect, is_video = self.media(item, aspect)
            video = video or is_video
            on = i == 0
            blocks = [dict(eyebrow=f'{i + 1:02d} {self.brand.type["separator"]} {item.get("label") or ""}'.strip(),
                           title=item.get("title"), lede=item.get("lede"), text=item.get("text"))]
            if item.get("more"):
                blocks.append(item["more"])
            if not item.get("label"):
                self.problem(f"gallery item {i + 1} has no label")
            self.budget(item.get("title"), 44, f"gallery item {i + 1}'s title")
            panels += (f'<div class="gallery-panel" id="{ident}-panel-{i}" role="tabpanel" aria-labelledby="{ident}-tab-{i}"{"" if on else " hidden"}>'
                       f'<figure class="frame" style="--aspect:{aspect};--aspect-n:{ratio(aspect):.4f}">{inner}</figure>'
                       f'<div class="copy-col">{self.copy_blocks(blocks)}</div></div>')
            tabs += (f'<button type="button" role="tab" id="{ident}-tab-{i}" aria-controls="{ident}-panel-{i}" aria-selected="{str(on).lower()}" '
                     f'tabindex="{0 if on else -1}"><span>{i + 1:02d}</span>{fmt(item.get("label") or "")}</button>')
        enlarge = '<button type="button" class="enlarge" data-enlarge>Enlarge video <span aria-hidden="true">↗</span></button>' if video else ""
        self.states += max(0, len(items) - 1)
        return (f'<div class="slide-body" data-tabset>{self.heading_row(s, ident)}'
                f'<div class="gallery-stage" style="--aspect-n:{ratio(aspect or "16/9"):.4f}">{panels}</div>'
                f'<div class="gallery-nav"><div class="gallery-tabs" role="tablist" aria-label="{e(s.get("tabs_label") or "Choose an item")}">{tabs}</div>'
                f'<div class="gallery-arrows">{enlarge}<span data-tab-counter aria-live="polite"></span>'
                f'<button type="button" data-tab-prev aria-label="Previous item">←</button>'
                f'<button type="button" data-tab-next aria-label="Next item">→</button></div></div></div>')

    def layout_quote(self, s, ident):
        if not s.get("quote"):
            self.problem('"quote" is missing')
        self.budget(s.get("quote"), 200, "the quote")
        by = ""
        if s.get("by") or s.get("role"):
            by = f'<p class="quote-by"><strong>{fmt(s.get("by", ""))}</strong>{fmt(s.get("role", ""))}</p>'
        return f'<div class="slide-body"><blockquote id="{ident}-h">{fmt(s.get("quote", ""))}</blockquote>{by}</div>'

    def layout_numbers(self, s, ident):
        items = s.get("items") or []
        if not 2 <= len(items) <= 4:
            self.problem(f'"items" has {len(items)} entries; a numbers slide carries 2 to 4')
        cells = ""
        for i, item in enumerate(items):
            if item.get("value") in (None, ""):
                self.problem(f"number {i + 1} has no value")
            self.budget(item.get("text"), 120, f"number {i + 1}'s text")
            unit = f'<small>{fmt(item["unit"])}</small>' if item.get("unit") else ""
            label = f'<h3>{fmt(item["label"])}</h3>' if item.get("label") else ""
            text = f'<p>{fmt(item["text"])}</p>' if item.get("text") else ""
            cells += f'<div class="number" data-reveal style="--i:{i}"><strong>{fmt(item.get("value", ""))}{unit}</strong>{label}{text}</div>'
        source = f'<p class="source-line">{fmt(s["source"])}</p>' if s.get("source") else ""
        if not s.get("source"):
            self.warn("the numbers have no source line; say where they come from, or that they are illustrative")
        return (f'<div class="slide-body">{self.heading_row(s, ident)}'
                f'<div class="numbers-grid" style="--cols:{max(1, len(items))}">{cells}</div>{source}</div>')

    def layout_section(self, s, ident):
        if not s.get("heading"):
            self.problem('"heading" is missing')
        self.budget(s.get("heading"), 48, "the heading")
        lede = f'<p class="lede">{fmt(s["lede"])}</p>' if s.get("lede") else ""
        number = f'<p class="section-number">{fmt(s["number"])}</p>' if s.get("number") else ""
        return f'<div class="slide-body">{number}<h2 id="{ident}-h">{fmt(s.get("heading", ""))}</h2>{lede}</div>'

    def layout_closing(self, s, ident):
        if not s.get("heading"):
            self.problem('"heading" is missing')
        self.budget(s.get("heading"), 48, "the heading")
        visual = self.visual(s.get("visual"), ident + "-v", "closing-visual")
        copy = f'<h2 id="{ident}-h">{fmt(s.get("heading", ""))}</h2>'
        if s.get("lede"):
            copy += f'<p class="lede">{fmt(s["lede"])}</p>'
        for text in paras(s.get("body")):
            copy += f'<p class="body-copy">{fmt(text)}</p>'
        copy += self.contact(s.get("contact"))
        return f'<div class="slide-body{"" if visual else " no-visual"}"><div class="closing-copy">{copy}</div>{visual}</div>'

    def layout_custom(self, s, ident):
        """The owner's own markup inside the standard slide: the way out when no layout fits."""
        if not s.get("html"):
            self.problem('a custom slide needs "html", a file of markup inside the deck folder')
            return ""
        target = self.asset(s["html"], "html")
        if not target:
            return ""
        self.copies.pop(target)
        with open(os.path.join(self.dir, s["html"]), encoding="utf-8") as handle:
            body = handle.read()
        for rel in sorted(set(re.findall(r"""(?:src|poster|href)\s*=\s*["'](assets/[^"'#?]+)""", body))):
            self.asset(rel, "a file the custom slide names")
        if f'id="{ident}-h"' not in body:
            self.warn(f'the custom markup has no heading with id="{ident}-h"; screen readers use it to name the slide')
        return f'<div class="slide-body">{body}</div>'

    # ---- the page ----------------------------------------------------------------------------------
    def slide(self, i, s, idents):
        ident = idents[i]
        self.where = f"slide {i + 1} ({ident})"
        layout = s.get("layout")
        if layout not in LAYOUTS:
            self.problem(f'"layout" is {layout!r}, expected one of {", ".join(LAYOUTS)}')
            return ""
        if not s.get("title"):
            self.problem('"title" is missing (the short name in the index and the presenter window)')
        self.budget(s.get("title"), 24, "the index title")
        before = len(self.problems)
        body = getattr(self, "layout_" + layout)(s, ident)
        if len(self.problems) > before and not body:
            return ""
        separator = self.brand.type["separator"]
        eyebrow = f'{i + 1:02d} {separator} {s["eyebrow"]}' if s.get("eyebrow") else f"{i + 1:02d}"
        notes = paras(s.get("notes"))
        minutes = s.get("minutes")
        if not notes and self.profile.get("speaking", {}).get("notes", True) and layout != "section":
            self.notes.append(f"NOTE {self.where}: no speaker notes")
        about = f' — about {minutes:g} min' if isinstance(minutes, (int, float)) else ""
        notes_html = (f'<div class="speaker-notes" hidden><h2>{i + 1:02d} · {e(plain(s.get("title", "")))}{about}</h2>'
                      + "".join(f"<p>{fmt(p)}</p>" for p in notes) + "</div>") if notes else ""
        self.states += 1
        css = f" {e(s['class'])}" if s.get("class") else ""
        mins = f' data-minutes="{minutes:g}"' if isinstance(minutes, (int, float)) else ""
        return (f'<section class="slide layout-{layout}{css}{" is-active" if i == 0 else ""}" id="{ident}" data-layout="{layout}" '
                f'aria-labelledby="{ident}-h" data-title="{e(plain(s.get("title", "")))}"{mins}{"" if i == 0 else " hidden"}>'
                f'<div class="slide-top"><span class="eyebrow">{e(self.brand.label(eyebrow))}</span></div>{body}{notes_html}</section>')

    def presenter(self):
        who = {**(self.profile.get("presenter") or {}), **(self.spec.get("presenter") or {})}
        return who

    def page(self):
        spec, brand = self.spec, self.brand
        slides = spec.get("slides")
        if not isinstance(slides, list) or not slides:
            raise SystemExit(f'{self.dir}/deck.json: "slides" is missing or empty')
        idents = []
        for s in slides:
            ident = slug(s.get("id") or s.get("title") or "slide")
            ident = ident if ident[0].isalpha() else "s-" + ident
            while ident in idents:
                ident += "-2"
            idents.append(ident)
        sections = "".join(self.slide(i, s, idents) for i, s in enumerate(slides))
        self.where = "deck"
        title = spec.get("title") or self.problem('"title" is missing') or ""
        name = spec.get("name") or brand.name
        chrome = spec.get("chrome") or brand.deck["chrome"]
        keys = spec.get("keys") or brand.deck["keys"]
        if chrome not in brandkit.DECK["chrome"] or keys not in brandkit.DECK["keys"]:
            self.problem(f'"chrome" is {chrome!r} and "keys" is {keys!r}; see the brand file\'s deck block for the choices')
        if chrome == "rail" and len(slides) > 12:
            self.warn(f"{len(slides)} slides are more than the index beside the slides holds (about 12); set \"chrome\": \"minimal\"")
        mark = ""
        if brand.mark:
            if brand.mark.lower().endswith(".svg"):
                with open(brand.mark, encoding="utf-8") as handle:
                    mark = re.sub(r"<\?xml.*?\?>|<!DOCTYPE.*?>", "", handle.read(), flags=re.S).strip()
                mark = re.sub(r"<svg\b", '<svg aria-hidden="true"', mark, count=1)
                self.copies["assets/favicon.svg"] = brand.mark
            else:                                    # a picture: linked, not inlined
                target = "assets/brand-mark" + os.path.splitext(brand.mark)[1].lower()
                self.copies[target] = brand.mark
                mark = f'<img src="{target}" alt="">'
        name_class = ' class="sr-only"' if mark and brand.deck.get("mark_is_wordmark") else ""
        context = paras(spec.get("context"))
        context_html = ""
        if context:
            context_html = f'<div class="rail-context"><span class="eyebrow">{fmt(brand.label(context[0]))}</span>' + "".join(
                f"<span>{fmt(line)}</span>" for line in context[1:]) + "</div>"
        here = ' aria-current="step"'
        index = "".join(f'<a href="#{ident}" data-go="{i}"{here if i == 0 else ""}><span>{i + 1:02d}</span>'
                        f'{e(plain(s.get("title", "")))}</a>' for i, (s, ident) in enumerate(zip(slides, idents)))
        who = self.presenter()
        bottom = f'<div class="rail-status"><span></span> {fmt(spec["status"])}</div>' if spec.get("status") else ""
        if who.get("name"):
            contact = who.get("contact") or ""
            href = who.get("contact_href") or (f"mailto:{contact}" if "@" in contact and " " not in contact else "")
            link = f'<br><a href="{e(href)}">{e(contact)}</a>' if href else (f"<br>{e(contact)}" if contact else "")
            bottom += f'<p>{e(who["name"])}{link}</p>'
        m = brand.motion
        hint = "→ next · ← back" if keys == "linear" else "↑ ↓ slides · ← → within slide"
        arrows = ("←", "→") if keys == "linear" else ("↑", "↓")
        notes_on = any(paras(s.get("notes")) for s in slides)
        presenter_button = '<button type="button" id="notes-toggle" title="Open the presenter window (N)">Presenter <kbd>N</kbd></button>' if notes_on else ""
        custom_css = f'<link rel="stylesheet" href="{e(self.asset(spec["css"], "css"))}">' if spec.get("css") else ""
        icon = '<link rel="icon" href="assets/favicon.svg" type="image/svg+xml">' if brand.mark and brand.mark.lower().endswith(".svg") else ""
        self.meta = dict(title=title, name=name, slides=slides, idents=idents, keys=keys, who=who, notes=notes_on)
        return f"""<!doctype html>
<html lang="{e(spec.get("lang") or "en")}" data-deck="{e(plain(title))}" data-chrome="{chrome}" data-keys="{keys}" data-transition="{spec.get("transition") or brand.deck["transition"]}" data-delay="{m["delay_ms"]:g}" data-draw="{m["draw_ms"]:g}" data-gap="{m["gap_ms"]:g}" data-video-delay="{m["video_delay_ms"]:g}">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="theme-color" content="{brand.c["background"]}">
  <meta name="description" content="{e(plain(spec.get("description") or title))}">
  <title>{e(plain(title))}</title>
  {icon}
  <link rel="stylesheet" href="brand.css">
  <link rel="stylesheet" href="deck.css">
  {custom_css}
  <script src="deck.js" defer></script>
</head>
<body>
  <a class="skip-link" href="#presentation">Skip to presentation</a>
  <aside class="rail" aria-label="Presentation index">
    <a class="brand" href="#{idents[0]}" aria-label="{e(name)}: first slide">{mark}<span{name_class}>{e(name)}</span></a>
    {context_html}
    <nav class="slide-index" aria-label="Slides"{" data-dense" if len(slides) > 9 else ""}>{index}</nav>
    <div class="rail-bottom">{bottom}</div>
  </aside>
  <main id="presentation" class="presentation" tabindex="-1" aria-label="{e(plain(title))}">
{sections}
  </main>
  <footer class="deck-controls" aria-label="Presentation controls"><div class="progress-track" role="progressbar" aria-label="Presentation progress" aria-valuemin="1" aria-valuemax="{len(slides)}" aria-valuenow="1"><span id="progress-fill"></span></div><div class="controls-left"><span id="slide-counter">01 <span>/ {len(slides):02d}</span></span><span class="key-hint">{hint}</span></div><div class="controls-right">{presenter_button}<button type="button" id="fullscreen-toggle" aria-label="Enter fullscreen" title="Fullscreen"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M8 3H3v5M16 3h5v5M3 16v5h5M21 16v5h-5"/></svg></button><div class="arrow-controls"><button type="button" id="previous" aria-label="Previous slide" title="Previous slide" disabled>{arrows[0]}</button><button type="button" id="next" aria-label="Next slide" title="Next slide">{arrows[1]}</button></div></div></footer>
  <p id="presenter-status" role="status" hidden></p>
  <div class="sr-only" id="slide-announcement" role="status" aria-live="polite" aria-atomic="true"></div>
</body>
</html>
"""

    def readme(self):
        meta, m = self.meta, self.brand.motion
        lines = [plain(meta["title"]), ""]
        who = meta["who"]
        if who.get("name"):
            lines += [" · ".join(part for part in (who["name"], who.get("contact")) if part), ""]
        lines += ["Open index.html in a current browser (Chrome, Edge, Firefox or Safari). Keep this folder and its",
                  "assets together. Everything it needs is in the folder: it works with no internet connection.", ""]
        total = sum(s.get("minutes") or 0 for s in meta["slides"])
        lines.append(f"{len(meta['slides'])} slides" + (f", about {total:g} minutes:" if total else ":"))
        for i, s in enumerate(meta["slides"]):
            minutes = f" — {s['minutes']:g} min" if s.get("minutes") else ""
            lines.append(f"  {i + 1:02d} {plain(s.get('title', ''))}{minutes}")
        lines += ["", "MOVING THROUGH IT"]
        if meta["keys"] == "linear":
            lines += ["Right or Down goes forward: through the stages or clips of a slide, then to the next slide.",
                      "Left or Up goes back the same way."]
        else:
            lines += ["Up and Down change slides. Left and Right move within a slide: the stages of a diagram,",
                      "the clips of a gallery, the tabs of a demonstration."]
        lines += ["Page Down and Page Up (a clicker's buttons) step through everything in order.",
                  "Home and End jump to the first and last slide. The index and the arrows on screen do the same.",
                  f"Diagrams and lists build once on arrival: they start after {m['delay_ms'] / 1000:g} s, each part takes "
                  f"{m['draw_ms'] / 1000:g} s and the next",
                  f"follows {m['gap_ms'] / 1000:g} s later; then the finished picture stays. Replay builds it again.",
                  f"Videos are silent and start {m['video_delay_ms'] / 1000:g} s after arriving; their own controls stay available.",
                  "With reduced motion switched on in the system, everything appears complete at once."]
        if meta["notes"]:
            lines += ["", "PRESENTING WITH TWO SCREENS",
                      "1. Open index.html and click Presenter (or press N).",
                      "2. Move the presenter window to the screen only you see.",
                      "3. Move the original window to the audience's screen and click the fullscreen button.",
                      "Use extended displays, not mirroring. Slides, notes and the place within a slide stay in step",
                      "between the two windows; the notes never appear in the audience window. If the pop-up is blocked,",
                      "allow pop-ups for this page and click Presenter again. If you reload the presentation, reopen Presenter."]
        lines += ["", "PRINTING", "Print from the browser (landscape, background graphics on) for one slide per page,",
                  "with every diagram complete and a still in place of each video."]
        return "\n".join(lines) + "\n"

    def write(self):
        page = self.page()
        if self.problems:
            return False
        if os.path.exists(self.out) and os.listdir(self.out) and not os.path.exists(os.path.join(self.out, MARKER)):
            raise SystemExit(f"{self.out} exists and was not made by this tool; move it away or pass --out")
        remove_tree(self.out)
        os.makedirs(os.path.join(self.out, "assets"))
        open(os.path.join(self.out, MARKER), "w", encoding="utf-8").close()
        for name in ("deck.css", "deck.js", "presenter.js", "presenter.css"):
            shutil.copy(os.path.join(ENGINE, name), self.out)
        with open(os.path.join(ENGINE, "presenter.html"), encoding="utf-8") as handle:
            presenter = handle.read()
        who = self.meta["who"].get("name")
        for key, value in dict(lang=self.spec.get("lang") or "en", deck=plain(self.meta["title"]), brand=self.meta["name"],
                               presenter=f" · {who}" if who else "").items():
            presenter = presenter.replace("{{" + key + "}}", e(value))
        files = {"index.html": page, "presenter.html": presenter, "brand.css": self.brand.css(), "README.txt": self.readme()}
        for name, content in files.items():
            with open(os.path.join(self.out, name), "w", encoding="utf-8") as handle:
                handle.write(content)
        for face in self.brand.faces:
            self.copies["assets/fonts/" + os.path.basename(face["file"])] = face["file"]
        if self.brand.faces:
            for licence in self.brand.licences():
                self.copies["assets/fonts/" + os.path.basename(licence)] = licence
        for target, source in self.copies.items():
            path = os.path.join(self.out, *target.split("/"))
            os.makedirs(os.path.dirname(path), exist_ok=True)
            shutil.copyfile(source, path)
        for source, seconds, target in self.posters:
            path = os.path.join(self.out, *target.split("/"))
            os.makedirs(os.path.dirname(path), exist_ok=True)
            done = shutil.which("ffmpeg") and subprocess.run(
                ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-ss", str(seconds), "-i", source, "-frames:v", "1",
                 "-q:v", "3", path], capture_output=True).returncode == 0 and os.path.exists(path)
            if not done:
                self.warnings.append(f"WARN {os.path.basename(source)}: no poster could be made (ffmpeg missing or the clip is shorter "
                                     f"than {seconds:g} s); give the item a \"poster\"")
        return True


def build(deck_dir, brand_path=None, out=None, quiet=False):
    """Builds and reports. Returns the Builder; .problems is empty when dist/ was written."""
    builder = Builder(deck_dir, brand_path, out)
    done = builder.write()
    for line in builder.problems + builder.warnings + builder.brand.problems() + ([] if quiet else builder.notes):
        print(line)
    if done:
        minutes = sum(s.get("minutes") or 0 for s in builder.spec["slides"])
        print(f"built {os.path.join(builder.out, 'index.html')}: {len(builder.spec['slides'])} slides, {builder.states} states"
              + (f", about {minutes:g} min" if minutes else "") + f"; {len(builder.warnings)} to look at")
    else:
        print(f"not built: {len(builder.problems)} problem(s) in deck.json")
    return builder


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes and files default to a narrower code page
    args = sys.argv[1:]
    if not args or args[0].startswith("-"):
        raise SystemExit(__doc__)
    option = lambda flag: args[args.index(flag) + 1] if flag in args else None
    raise SystemExit(1 if build(args[0], option("--brand"), option("--out")).problems else 0)
