"""Shared by the tools that work with other people's clips and pages: clips_fetch.py, clips_words.py, montage.py
and broll.py. Not run on its own.

It holds what those tools must agree on: where the paths in a plan point, how the manifest is read and written,
which seconds of a downloaded file are used, how a source label is drawn and how a still picture is made to move.
The formats are written where they are read: the items both plans share and the manifest at the top of
clips_fetch.py, the montage plan at the top of montage.py, the b-roll plan at the top of broll.py.

Paths inside a plan and inside the manifest are relative to the video folder, as in every spec (see cutlist.py).
Downloads are other people's files. They go in a folder that holds nothing else (a plan's "media"), no tool
runs or imports anything from it, and they are only ever read as pictures and sound.
"""
import html
import json
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import cutlist  # noqa: E402

W, H, FPS = 1920, 1080, 30
ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]*\Z")
MANIFEST = "edit/media-manifest.json"


def fail(msg):
    raise SystemExit(msg)


def run(cmd, env=None):
    """Run a program quietly; on failure stop with the end of what it said."""
    p = subprocess.run(cmd, capture_output=True, text=True, env=env, encoding="utf-8")
    if p.returncode:
        said = [x for x in (p.stderr or p.stdout).strip().splitlines() if x.strip()][-6:]
        fail(f"FAILED  {os.path.basename(str(cmd[0]))}: " + "\n        ".join(said or ["(no output)"]))
    return p


def tokens(text):
    """Words for comparing speech with a phrase: lower case, no punctuation, hyphenated words split."""
    return re.findall(r"[a-z0-9]+", re.sub(r"['’]", "", str(text).lower()))


def load_plan(path, default_media):
    """(plan, video folder, media folder). Checks the ids, because they become file names."""
    try:
        plan = json.load(open(path, encoding="utf-8"))
    except (OSError, ValueError) as err:
        fail(f"{path}: cannot be read ({err})")
    items = plan.get("items")
    if not isinstance(items, list) or not items:
        fail(f"{path}: no items")
    seen = set()
    for it in items:
        i = it.get("id")
        if not isinstance(i, str) or not ID.match(i):
            fail(f"{path}: id {i!r} must be letters, digits, - or _ (it becomes a file name)")
        if i in seen:
            fail(f"{path}: id {i} is used twice")
        seen.add(i)
        if it.get("kind") not in ("video", "still"):
            fail(f"{path}: {i}: kind must be video or still")
    base = cutlist.spec_base(path)
    media = os.path.normpath(os.path.join(base, plan.get("media") or default_media))
    return plan, base, media


def default_media(plan_path):
    return "../../assets/montage/src" if "montage" in os.path.basename(plan_path) else "../../assets/broll/src"


def manifest_path(plan_path, given=None):
    return given or os.path.join(cutlist.spec_base(plan_path), MANIFEST)


def load_manifest(path):
    if not os.path.exists(path):
        return {}
    try:
        return json.load(open(path, encoding="utf-8"))
    except ValueError as err:
        fail(f"{path}: cannot be read ({err})")


def save_manifest(path, manifest):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=1, ensure_ascii=False)
    os.replace(tmp, path)


def probe(path):
    """Length, size and whether there is sound, or None when ffprobe cannot read the file."""
    p = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration:stream=codec_type,width,height",
                        "-of", "json", path], capture_output=True, text=True, encoding="utf-8")
    if p.returncode:
        return None
    j = json.loads(p.stdout or "{}")
    streams = j.get("streams", [])
    video = next((s for s in streams if s.get("codec_type") == "video"), {})
    try:
        seconds = float(j.get("format", {}).get("duration", 0))
    except ValueError:
        seconds = 0.0
    return dict(seconds=seconds, width=video.get("width"), height=video.get("height"),
                audio=any(s.get("codec_type") == "audio" for s in streams))


def entry_file(entry, base):
    return os.path.normpath(os.path.join(base, entry["file"])) if entry and entry.get("file") else None


def usable(item, entry, base):
    """None when the item can be built, else the reason it cannot."""
    if item.get("held"):
        return f"held: {item['held']}"
    if not entry:
        return "not in the manifest: fetch it first"
    if entry.get("status") != "ok":
        return f"{entry.get('status', 'no status')} in the manifest" + (f": {entry['error']}" if entry.get("error") else "")
    f = entry_file(entry, base)
    if not f or not os.path.exists(f):
        return f"its file is missing: {entry.get('file')}"
    return None


def window(item, entry):
    """(in, out) in the source's own seconds: what re-timing or a pin set, else what the plan says."""
    a = entry.get("in_used", item.get("in"))
    b = entry.get("out_used", item.get("out"))
    if a is None:
        a = (entry.get("file_covers") or [0.0])[0]
    if b is None:
        b = a + float(item.get("len") or 0)
    return float(a), float(b)


def local(entry, source_seconds):
    """Seconds from the start of the downloaded file for a time in the source (the file starts at file_covers[0])."""
    return max(0.0, source_seconds - float((entry.get("file_covers") or [0.0])[0]))


def profile():
    """The channel.json found from the current folder upwards, or {}."""
    d = os.path.abspath(".")
    while True:
        p = os.path.join(d, "channel.json")
        if os.path.isfile(p):
            try:
                return json.load(open(p, encoding="utf-8"))
            except ValueError:
                return {}
        if os.path.dirname(d) == d:
            return {}
        d = os.path.dirname(d)


# ---------- pictures --------------------------------------------------------------------------------------------

def rgb(hex_):
    h = hex_.lstrip("#")
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def font_file(brand, role, style=""):
    return subprocess.check_output(["fc-match", "-f", "%{file}", brand.f[role] + (f":{style}" if style else "")],
                                   env=brand.env, text=True, encoding="utf-8")


def text_width(brand, role, text, size, tracking=0.0):
    try:
        from PIL import ImageFont
        font = ImageFont.truetype(font_file(brand, role), size)
        return sum(font.getlength(ch) for ch in text) + tracking * len(text)
    except Exception:
        return (0.62 * size + tracking) * len(text)


def svg_png(brand, body, out, w=W, h=H):
    svg = f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}">{body}</svg>'
    src = out + ".svg"
    open(src, "w", encoding="utf-8").write(svg)
    run(["rsvg-convert", "-w", str(w), "-h", str(h), src, "-o", out], env=brand.env)
    os.unlink(src)
    return out


def label_text(item):
    """The few words that say whose footage this is: "label" as written, else the outlet and the year from "by"
    ("Example News, 2025-05-30" gives "Example News 2025")."""
    if item.get("label"):
        lab = item["label"]
        return lab if isinstance(lab, str) else " ".join(str(x) for x in (lab if isinstance(lab, list) else [lab.get("title", "")]))
    by = item.get("by") or ""
    outlet, _, rest = by.partition(",")
    year = re.search(r"(?:19|20)\d\d", rest)
    return (outlet.strip() + (" " + year.group(0) if year else "")).strip()


def source_label(brand, text, out, size=30):
    """A small label at the bottom left of a 1920x1080 transparent PNG, in the brand's label style. It sits over
    footage, so it uses the caption colours (made to be read on any picture), not the card colours."""
    c, f = brand.c, brand.f
    text = brand.label(text)
    track = round(size * 0.2, 1)
    width = text_width(brand, "label", ("/ " if brand.lead else "") + text, size, track)
    pad_x, pad_y, x0, y1 = 20, 13, 64, H - 64
    box_h = size + 2 * pad_y
    slash = f'<tspan fill="{c["accent"]}">/</tspan> ' if brand.lead else ""
    return svg_png(brand, (
        f'<rect x="{x0}" y="{y1 - box_h}" width="{width + 2 * pad_x - track:.0f}" height="{box_h}" rx="6" '
        f'fill="{c["caption_edge"]}" fill-opacity="0.72"/>'
        f'<text x="{x0 + pad_x}" y="{y1 - pad_y - size * 0.2:.0f}" font-family="{f["label"]}" font-size="{size}" '
        f'letter-spacing="{track}" fill="{c["caption"]}" xml:space="preserve">{slash}{html.escape(text)}</text>'), out)


def still_canvas(path, out, backing="page", show="tight", crop=None, fit=(0.9, 0.8), centre_y=0.5, enlarge=None):
    """Place a picture on a canvas twice the frame's size (the drift then has pixels to spare).
    show "tight": the whole picture, inside `fit` (fractions of the frame), centred at `centre_y`, enlarged at
    most `enlarge` times; "full": it fills the frame, cropped to 16:9 from its top.
    backing "page": the picture's own corner colour, so a white page stays a white page; else a "#rrggbb"."""
    from PIL import Image
    im = Image.open(path).convert("RGB")
    if crop:
        im = im.crop(tuple(int(v) for v in crop))
    cw, ch = W * 2, H * 2
    bg = im.getpixel((min(2, im.width - 1), min(2, im.height - 1))) if backing == "page" else rgb(backing)
    cv = Image.new("RGB", (cw, ch), bg)
    if show == "full":
        scale = max(cw / im.width, ch / im.height)
        r = im.resize((max(cw, round(im.width * scale)), max(ch, round(im.height * scale))), Image.LANCZOS)
        cv.paste(r.crop(((r.width - cw) // 2, 0, (r.width - cw) // 2 + cw, ch)), (0, 0))
    else:
        scale = min(cw * fit[0] / im.width, ch * fit[1] / im.height)
        if enlarge:
            scale = min(scale, enlarge)
        r = im.resize((max(1, round(im.width * scale)), max(1, round(im.height * scale))), Image.LANCZOS)
        cv.paste(r, ((cw - r.width) // 2, round(ch * centre_y - r.height / 2)))
    cv.save(out)
    return out


def drift(frames, w, h, zoom=0.06):
    """A slow push-in to the centre over `frames` frames, for a w x h picture, as a perspective filter. zoompan
    moves in whole pixels and shudders on slow moves; this one samples between pixels."""
    n = max(int(frames), 2)
    s = f"(1-{zoom}*min(on/{n - 1},1))"
    x0, x1 = f"({w}/2*(1-{s}))", f"({w}/2*(1+{s}))"
    y0, y1 = f"({h}/2*(1-{s}))", f"({h}/2*(1+{s}))"
    return (f"perspective=x0='{x0}':y0='{y0}':x1='{x1}':y1='{y0}':x2='{x0}':y2='{y1}':x3='{x1}':y3='{y1}'"
            f":interpolation=cubic:eval=frame")
