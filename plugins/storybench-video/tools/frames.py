#!/usr/bin/env python3
"""Make the pictures a session needs to check a video, at a fixed modest size, with the right times.

    frames.py sheet VIDEO OUT.jpg [--count 12 | --every SECONDS] [--from T] [--to T] [--cols 4] [--width 1536] [--black]
    frames.py still VIDEO T OUT.jpg [--grid 200] [--region X:Y:W:H] [--width 1280]
    frames.py boxes VIDEO BOXES.json OUT_DIR [--margin 60] [--width 1536] [--height 1536]
                         [--per-page 12]

sheet  puts frames from all over the video on one page, each with its time written on it. The frames are
       spread evenly over the video, or over --from to --to: COUNT of them, or one every SECONDS. Each frame
       is taken by going to its time, so the time on the tile is the time it was taken at. A page is at most
       --width wide with --cols tiles across and three rows (12 tiles by default). More frames than that
       make OUT-01.jpg, OUT-02.jpg ... One line is printed per page: its path, its size in pixels and the
       times on it. --black also looks for black frames over the same range and prints each black stretch
       with its start and end, or "black     none". A sheet only samples; the black check looks at every
       frame, so use it when the question is whether the video goes black.
still  one frame at T. --grid N draws a line every N pixels of the source, with the source coordinates
       written along the top and left edges, so you can read crop coordinates off the picture. The labels
       are in source pixels whatever the size of the output. --region X:Y:W:H keeps only that part of the
       source (the labels still count source pixels). The result is shrunk to --width at most, never
       enlarged.
boxes  checks the blur boxes of mask.py. BOXES.json is the box list for mask.py: [{"from", "to", "x", "y",
       "w", "h", "what"}], seconds and source pixels. Each box is numbered from 1 in list order. For each
       box it takes the frame just after "from", in the middle and just before "to", and crops each to the
       box plus --margin pixels on every side (less at the edge of the frame). Each box is one line: a
       header with its number, what it hides and where it is, then the three crops side by side, each with
       its time. The crops keep the source's own pixels. When the three do not fit in --width (or one is
       taller than the page), they are shrunk together until they do, and the header says "shown at N%".
       Boxes are stacked onto OUT_DIR/boxes-01.jpg, boxes-02.jpg ... A page is never wider than --width
       or taller than --height, and has at most --per-page boxes; a box is never split between pages.
       Pages from an earlier run in OUT_DIR are deleted first. One line is printed per page: its path,
       its size in pixels and which boxes are on it. After the pages, one "small" line names each box
       shown below 60%, with the exact `still` command that shows it at full size. Look for blur that stops
       short of the detail, and for anything that shows at the edges of the box. The margin of 60 is enough
       to see whether anything shows at the edge of a blur.
Times are seconds or [h:]m:ss[.s] (90, 1:30, 0:01:30.5). Frames come from ffmpeg and are put together
with Pillow. Pictures are JPEG at quality 90 with full colour detail, so small text stays readable.
Sizes: a page wider than about 1500 pixels costs more to read and is usually shrunk by the reader anyway,
so the defaults stay under that (1536 for pages, 1280 for a single frame).
Exits with an error when the video cannot be read or a time is past its end.
"""
import argparse
import glob
import json
import math
import os
import re
import shlex
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

from PIL import Image, ImageDraw, ImageFont

QUALITY = 90
BG = (24, 24, 24)
WORKERS = min(8, os.cpu_count() or 2)


# ---------- times ----------

def seconds(text):
    """Seconds, or [h:]m:ss[.s]."""
    try:
        parts = [float(p) for p in str(text).replace(",", ".").split(":")]
        if not 1 <= len(parts) <= 3 or any(p < 0 for p in parts):
            raise ValueError
    except ValueError:
        sys.exit(f"not a time: {text!r} (use 90, 1:30 or 0:01:30.5)")
    return sum(p * 60 ** i for i, p in enumerate(reversed(parts)))


def clock(t):
    """m:ss.s, or h:mm:ss.s from one hour on; seconds.tenths are rounded, never shown as 60.0."""
    tenths = int(round(t * 10))
    h, rest = divmod(tenths, 36000)
    m, rest = divmod(rest, 600)
    return f"{h}:{m:02d}:{rest / 10:04.1f}" if h else f"{m}:{rest / 10:04.1f}"


# ---------- the video ----------

class Video:
    def __init__(self, path):
        self.path = path
        if not os.path.isfile(path):
            sys.exit(f"cannot read {path}: no such file")
        try:
            out = subprocess.run(
                ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                 "stream=width,height,duration,color_space:format=duration", "-of", "json", path],
                capture_output=True, text=True, encoding="utf-8")
        except FileNotFoundError:
            sys.exit("ffprobe is not installed (it comes with ffmpeg)")
        try:
            info = json.loads(out.stdout)
            s = info["streams"][0]
            self.w, self.h = int(s["width"]), int(s["height"])
        except (ValueError, KeyError, IndexError):
            sys.exit(f"cannot read {path}: {out.stderr.strip() or 'no video stream'}")
        durations = [float(d) for d in (s.get("duration"), info.get("format", {}).get("duration"))
                     if d not in (None, "N/A")]
        if not durations:
            sys.exit(f"cannot read {path}: no duration")
        self.duration = min(durations)
        # a file that does not say which colours it uses is read as 709 from 720 lines up (players do),
        # ffmpeg would otherwise guess 601
        space = s.get("color_space", "unknown")
        self.matrix = ":in_color_matrix=bt709" if space in ("unknown", "reserved") and self.h >= 720 else ""

    def check(self, t, what="time"):
        if t >= self.duration:
            sys.exit(f"{what} {clock(t)} is past the end of the video ({clock(self.duration)})")

    def frame(self, t, size=None, crop=None):
        """The frame at t as an RGB image. crop = (x, y, w, h) in source pixels is taken first; size = (w, h)
        is what the result is scaled to (the crop's own size when None)."""
        x, y, w, h = crop or (0, 0, self.w, self.h)
        ow, oh = size or (w, h)
        vf = (f"crop={w}:{h}:{x}:{y},scale={ow}:{oh}:flags=lanczos+accurate_rnd+full_chroma_int{self.matrix},"
              f"format=rgb24")
        run = subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-ss", f"{t:.3f}", "-i", self.path,
                              "-frames:v", "1", "-vf", vf, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                             capture_output=True)
        if len(run.stdout) != ow * oh * 3:
            sys.exit(f"cannot read a frame at {clock(t)} from {self.path}"
                     + (f": {run.stderr.decode(errors='replace').strip()}" if run.stderr.strip() else ""))
        return Image.frombytes("RGB", (ow, oh), run.stdout)

    def frames(self, jobs):
        """jobs: list of dicts of frame() arguments; the images come back in the same order."""
        with ThreadPoolExecutor(WORKERS) as pool:
            return list(pool.map(lambda j: self.frame(**j), jobs))


# ---------- drawing ----------

_font_path = None


def font(size, bold=True):
    global _font_path
    if _font_path is None:
        _font_path = {}
        for kind, pattern in ((True, "sans:bold"), (False, "sans")):
            try:
                _font_path[kind] = subprocess.check_output(["fc-match", "-f", "%{file}", pattern], text=True, encoding="utf-8")
            except (OSError, subprocess.CalledProcessError):
                _font_path[kind] = ""
    try:
        return ImageFont.truetype(_font_path[bold], size)
    except OSError:
        return ImageFont.load_default(size)


def label(img, xy, text, f, pad=4, shade=0.78, anchor="l"):
    """White text on a darkened box, readable on any background. xy is the top-left corner of the box (its
    top-right corner with anchor "r"). Returns the box."""
    left, top, right, bottom = f.getbbox(text)
    w, h = right - left + 2 * pad, f.size + pad
    x, y = int(xy[0] - (w if anchor == "r" else 0)), int(xy[1])
    box = (max(0, x), max(0, y), min(img.width, x + w), min(img.height, y + h))
    if box[2] > box[0] and box[3] > box[1]:
        region = img.crop(box)
        img.paste(Image.blend(region, Image.new("RGB", region.size, (0, 0, 0)), shade), box[:2])
    ImageDraw.Draw(img).text((x + pad - left, y + pad // 2), text, font=f, fill=(255, 255, 255))
    return x, y, x + w, y + h


def fit_text(text, f, width):
    if f.getlength(text) <= width:
        return text
    while text and f.getlength(text + "...") > width:
        text = text[:-1]
    return text + "..."


def save(img, path):
    d = os.path.dirname(path)
    if d:
        os.makedirs(d, exist_ok=True)
    img.save(path, quality=QUALITY, subsampling=0)
    with Image.open(path) as check:
        return check.size


# ---------- sheet ----------

def black_stretches(video, start, end):
    """Black stretches between start and end, as (from, to). The detector runs on a small copy of every frame."""
    run = subprocess.run(
        ["ffmpeg", "-hide_banner", "-nostdin", "-loglevel", "info", "-ss", f"{start:.3f}", "-t", f"{end - start:.3f}",
         "-i", video.path, "-an", "-vf", "scale=320:-2,blackdetect=d=0.1:pic_th=0.98:pix_th=0.10", "-f", "null", "-"],
        capture_output=True, text=True, encoding="utf-8")
    if run.returncode:
        sys.exit(f"black detection failed: {run.stderr.strip().splitlines()[-1:]}")
    found = re.findall(r"black_start:([\d.]+)\s+black_end:([\d.]+)", run.stderr)
    return [(start + float(a), start + float(b)) for a, b in found]


def sheet(a):
    v = Video(a.video)
    start = seconds(a.from_) if a.from_ is not None else 0.0
    end = seconds(a.to) if a.to is not None else v.duration
    v.check(start, "--from")
    if a.to is not None and end > v.duration:
        sys.exit(f"--to {clock(end)} is past the end of the video ({clock(v.duration)})")
    if end <= start:
        sys.exit(f"--to ({clock(end)}) must come after --from ({clock(start)})")
    if a.every is not None:
        if a.every <= 0:
            sys.exit("--every must be more than 0")
        times, t = [], start
        while t < end - 1e-6:
            times.append(t)
            t += a.every
    else:
        if a.count < 1:
            sys.exit("--count must be at least 1")
        times = [start + (i + 0.5) * (end - start) / a.count for i in range(a.count)]
    gap = 4
    tw = (a.width - (a.cols + 1) * gap) // a.cols
    if tw < 40:
        sys.exit(f"--width {a.width} is too small for {a.cols} columns")
    th = round(tw * v.h / v.w)
    tiles = v.frames([dict(t=t, size=(tw, th)) for t in times])
    f = font(max(12, round(tw / 20)))
    for t, tile in zip(times, tiles):
        label(tile, (0, 0), clock(t), f)
    per_page = a.cols * 3
    pages = [list(range(i, min(i + per_page, len(times)))) for i in range(0, len(times), per_page)]
    stem, ext = os.path.splitext(a.out)
    for n, idx in enumerate(pages):
        rows = -(-len(idx) // a.cols)
        page = Image.new("RGB", (a.cols * tw + (a.cols + 1) * gap, rows * th + (rows + 1) * gap), BG)
        for k, i in enumerate(idx):
            page.paste(tiles[i], (gap + (k % a.cols) * (tw + gap), gap + (k // a.cols) * (th + gap)))
        path = a.out if len(pages) == 1 else f"{stem}-{n + 1:02d}{ext}"
        w, h = save(page, path)
        print(f"{path}  {w}x{h}  {' '.join(clock(times[i]) for i in idx)}")
    if a.black:
        stretches = black_stretches(v, start, end)
        if not stretches:
            print("black     none")
        for b0, b1 in stretches:
            print(f"black     {clock(b0)} - {clock(b1)}  ({b1 - b0:.1f} s)")


# ---------- still ----------

def still(a):
    v = Video(a.video)
    t = seconds(a.t)
    v.check(t)
    rx, ry, rw, rh = 0, 0, v.w, v.h
    if a.region:
        try:
            rx, ry, rw, rh = (int(float(p)) for p in a.region.split(":"))
        except ValueError:
            sys.exit(f"not a region: {a.region!r} (use X:Y:W:H in source pixels)")
        if rw < 1 or rh < 1 or rx < 0 or ry < 0 or rx + rw > v.w or ry + rh > v.h:
            sys.exit(f"region {a.region} is outside the {v.w}x{v.h} frame")
    scale = min(1.0, a.width / rw)
    ow, oh = max(1, round(rw * scale)), max(1, round(rh * scale))
    img = v.frame(t, size=(ow, oh), crop=(rx, ry, rw, rh))
    if a.grid:
        if a.grid * scale < 12:
            sys.exit(f"--grid {a.grid} is too fine for a picture at {scale:.0%} of the source")
        lines = Image.new("RGBA", img.size, (0, 0, 0, 0))
        d = ImageDraw.Draw(lines)
        xs = range(math.ceil(rx / a.grid) * a.grid, rx + rw, a.grid)
        ys = range(math.ceil(ry / a.grid) * a.grid, ry + rh, a.grid)
        for x in xs:
            xo = round((x - rx) * scale)
            d.line([(xo, 0), (xo, oh)], fill=(0, 0, 0, 90), width=4)
            d.line([(xo, 0), (xo, oh)], fill=(255, 0, 170, 220), width=2)
        for y in ys:
            yo = round((y - ry) * scale)
            d.line([(0, yo), (ow, yo)], fill=(0, 0, 0, 90), width=4)
            d.line([(0, yo), (ow, yo)], fill=(255, 0, 170, 220), width=2)
        img = Image.alpha_composite(img.convert("RGBA"), lines).convert("RGB")
        f = font(max(12, min(20, round(ow / 80))))
        edge = 0
        for x in xs:
            box = label(img, (round((x - rx) * scale) + 2, 0), str(x), f)
            edge = max(edge, box[3])
        last = -1
        for y in ys:
            yo = round((y - ry) * scale)
            if yo + 2 > edge and yo >= last:
                last = label(img, (0, yo + 2), str(y), f)[3]
    w, h = save(img, a.out)
    print(f"{a.out}  {w}x{h}  {clock(t)}" + (f"  region {rx}:{ry}:{rw}:{rh}" if a.region else ""))


# ---------- boxes ----------

def boxes(a):
    v = Video(a.video)
    try:
        listed = json.load(open(a.boxes, encoding="utf-8"))
        for b in listed:
            for k in ("from", "to", "x", "y", "w", "h"):
                float(b[k])
    except (OSError, ValueError, KeyError, TypeError) as e:
        sys.exit(f"cannot read the box list {a.boxes}: {e!r}")
    if not listed:
        sys.exit(f"{a.boxes} has no boxes")
    gap, cap_h, head_h, pad = 6, 24, 30, 10
    avail = a.height - head_h - cap_h - gap - 2 * pad
    if avail < 20:
        sys.exit(f"--height {a.height} is too small")
    jobs, plan = [], []
    for n, b in enumerate(listed, 1):
        t0, t1 = float(b["from"]), float(b["to"])
        if t0 >= v.duration:
            sys.exit(f"box {n}: from {clock(t0)} is past the end of the video ({clock(v.duration)})")
        if t1 <= t0:
            sys.exit(f"box {n}: to ({t1}) must be after from ({t0})")
        t1 = min(t1, v.duration - 0.05)
        eps = min(0.1, (t1 - t0) / 4)
        times = [t0 + eps, (t0 + t1) / 2, t1 - eps]
        x0, y0 = max(0, int(b["x"]) - a.margin), max(0, int(b["y"]) - a.margin)
        x1, y1 = min(v.w, int(b["x"]) + int(b["w"]) + a.margin), min(v.h, int(b["y"]) + int(b["h"]) + a.margin)
        if x1 <= x0 or y1 <= y0:
            sys.exit(f"box {n} is outside the {v.w}x{v.h} frame")
        # one line of three crops: source size unless the line is wider than the page or taller than it
        scale = min(1.0, (a.width - 2 * gap) / (3 * (x1 - x0)), avail / (y1 - y0))
        size = (max(1, round((x1 - x0) * scale)), max(1, round((y1 - y0) * scale)))
        region = (x0, y0, x1 - x0, y1 - y0)
        plan.append(dict(n=n, box=b, times=times, scale=scale, size=size, region=region))
        jobs += [dict(t=t, size=size, crop=region) for t in times]
    crops = v.frames(jobs)

    fb, fs = font(18), font(16)
    names = ("start", "middle", "end")
    pages, cur, y = [], [], pad     # a page: boxes stacked while the next one fits the height and --per-page
    for p, item in enumerate(plan):
        item["crops"] = crops[3 * p:3 * p + 3]
        item["cell_w"] = max(item["size"][0], 110)
        item["width"] = 3 * item["cell_w"] + 2 * gap
        item["height"] = head_h + cap_h + item["size"][1] + gap
        if cur and (len(cur) >= a.per_page or y + item["height"] + pad > a.height):
            pages.append(cur)
            cur, y = [], pad
        cur.append(item)
        y += item["height"] + pad
    pages.append(cur)

    for old in glob.glob(os.path.join(a.out_dir, "boxes-[0-9][0-9].jpg")):
        os.remove(old)
    os.makedirs(a.out_dir, exist_ok=True)
    for pn, items in enumerate(pages, 1):
        width = min(a.width, max(640, max(it["width"] for it in items)))
        page = Image.new("RGB", (width, sum(it["height"] + pad for it in items) + pad), BG)
        d = ImageDraw.Draw(page)
        y = pad
        for it in items:
            b = it["box"]
            d.rectangle([0, y, width, y + head_h - 4], fill=(48, 52, 80))
            head = f"#{it['n']}  {b.get('what', '')}   {int(b['w'])}x{int(b['h'])} at {int(b['x'])},{int(b['y'])}"
            if it["scale"] < 1:
                head += f"   shown at {it['scale']:.0%}"
            d.text((6, y + 2), fit_text(head, fb, width - 12), font=fb, fill=(255, 255, 255))
            for k in range(3):
                cx = k * (it["cell_w"] + gap)
                d.text((cx + 2, y + head_h + 2), f"{names[k]} {clock(it['times'][k])}", font=fs, fill=(200, 210, 255))
                page.paste(it["crops"][k], (cx, y + head_h + cap_h))
            y += it["height"] + pad
        path = os.path.join(a.out_dir, f"boxes-{pn:02d}.jpg")
        w, h = save(page, path)
        nums = [it["n"] for it in items]
        print(f"{path}  {w}x{h}  boxes " + (f"{nums[0]}-{nums[-1]}" if len(nums) > 1 else str(nums[0])))
    for it in plan:
        if it["scale"] < 0.6:
            rx, ry, rw, rh = it["region"]
            wide = f" --width {rw}" if rw > 1280 else ""
            print(f"small     #{it['n']} at {it['scale']:.0%}: frames.py still {shlex.quote(a.video)} {clock(it['times'][1])} "
                  f"OUT.jpg --region {rx}:{ry}:{rw}:{rh}{wide} shows it at full size")


# ---------- command line ----------

def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("sheet"); s.add_argument("video"); s.add_argument("out")
    g = s.add_mutually_exclusive_group()
    g.add_argument("--count", type=int, default=12); g.add_argument("--every", type=float, metavar="SECONDS")
    s.add_argument("--from", dest="from_", metavar="T"); s.add_argument("--to", metavar="T")
    s.add_argument("--cols", type=int, default=4); s.add_argument("--width", type=int, default=1536)
    s.add_argument("--black", action="store_true"); s.set_defaults(fn=sheet)
    t = sub.add_parser("still"); t.add_argument("video"); t.add_argument("t"); t.add_argument("out")
    t.add_argument("--grid", type=int, metavar="N"); t.add_argument("--region", metavar="X:Y:W:H")
    t.add_argument("--width", type=int, default=1280); t.set_defaults(fn=still)
    b = sub.add_parser("boxes"); b.add_argument("video"); b.add_argument("boxes"); b.add_argument("out_dir")
    b.add_argument("--margin", type=int, default=60); b.add_argument("--width", type=int, default=1536)
    b.add_argument("--height", type=int, default=1536); b.add_argument("--per-page", type=int, default=12); b.set_defaults(fn=boxes)
    a = ap.parse_args()
    if getattr(a, "cols", 1) < 1 or a.width < 1 or getattr(a, "per_page", 1) < 1 or getattr(a, "margin", 0) < 0:
        sys.exit("--cols, --width and --per-page must be at least 1, --margin at least 0")
    a.fn(a)


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes default to a narrower code page
    main()
