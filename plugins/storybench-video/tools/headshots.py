#!/usr/bin/env python3
"""Get the presenter's headshot for the thumbnail from a moment the owner chose.

    headshots.py grab VIDEO AT DIR [--fps 3] [--seconds 15] [--crop X:Y:W:H]
    headshots.py pick DIR N [--square SIZE:X:Y]

grab   takes FPS frames a second for SECONDS seconds of VIDEO starting at AT (1:23, 0:01:23.5 or seconds)
       and writes them to DIR as face-01.jpg, face-02.jpg ... with sheet.jpg, all of them numbered on one
       page for the owner to choose from. --crop keeps one region of the frame (the facecam corner, when the
       camera does not fill the picture at that moment). Candidates from an earlier grab in DIR are deleted
       first: one set at a time.
pick   keeps candidate N as DIR/headshot-frame.jpg, writes the square crop DIR/headshot.jpg for the thumbnail,
       and deletes every other candidate and the sheet. --square is the side and top-left corner of the square
       in the frame (head centred, some shoulder); without it, the largest centred square.
VIDEO is the draft the owner watched, so AT is a time they read off their player. Needs ffmpeg, magick and
rsvg-convert.
"""
import argparse
import base64
import glob
import os
import subprocess
import sys
import tempfile


def seconds(text):
    try:
        parts = [float(p) for p in str(text).replace(",", ".").split(":")]
    except ValueError:
        sys.exit(f"not a time: {text!r} (use 1:23, 0:01:23.5 or seconds)")
    return sum(p * 60 ** i for i, p in enumerate(reversed(parts)))


def clock(t):
    return f"{int(t // 60)}:{t % 60:04.1f}"


def candidates(d):
    return sorted(glob.glob(os.path.join(d, "face-[0-9]*.jpg")))


def clear(d):
    old = candidates(d) + [p for p in (os.path.join(d, "sheet.jpg"),) if os.path.exists(p)]
    for p in old:
        os.remove(p)
    return len(old)


def draw_sheet(times, sheet, cols=5, tw=480, gap=8):
    """All candidates on one page, each with its number and time. Drawn as SVG so the numbers use a font
    that fontconfig finds (ImageMagick's own label font is often missing)."""
    w, h = (int(v) for v in subprocess.check_output(["magick", "identify", "-format", "%w %h", times[0][0]], text=True, encoding="utf-8").split())
    th = round(tw * h / w)
    rows = -(-len(times) // cols)
    W, H = cols * (tw + gap) + gap, rows * (th + gap) + gap
    body = [f'<rect width="{W}" height="{H}" fill="#202020"/>']
    for i, (path, t) in enumerate(times):
        x, y = gap + (i % cols) * (tw + gap), gap + (i // cols) * (th + gap)
        small = subprocess.check_output(["magick", path, "-resize", f"{tw}x{th}!", "-quality", "85", "jpg:-"])
        body.append(f'<image href="data:image/jpeg;base64,{base64.b64encode(small).decode()}" x="{x}" y="{y}" width="{tw}" height="{th}"/>'
                    f'<rect x="{x}" y="{y}" width="{118}" height="46" fill="#000" fill-opacity="0.72"/>'
                    f'<text x="{x + 10}" y="{y + 35}" font-family="sans-serif" font-weight="700" font-size="34" fill="#fff">{i + 1}</text>'
                    f'<text x="{x + tw - 8}" y="{y + th - 10}" text-anchor="end" font-family="sans-serif" font-size="20" fill="#fff" '
                    f'stroke="#000" stroke-width="3" paint-order="stroke">{clock(t)}</text>')
    svg = f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}">{"".join(body)}</svg>'
    with tempfile.TemporaryDirectory() as tmp:
        src, png = os.path.join(tmp, "s.svg"), os.path.join(tmp, "s.png")
        open(src, "w", encoding="utf-8").write(svg)
        subprocess.run(["rsvg-convert", "--unlimited", src, "-o", png], check=True)
        subprocess.run(["magick", png, "-quality", "88", sheet], check=True)


def grab(a):
    at = seconds(a.at)
    length = float(subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of",
                                            "csv=p=0", a.video]))
    if at >= length:
        sys.exit(f"{a.at} is past the end of the video ({clock(length)})")
    os.makedirs(a.dir, exist_ok=True)
    removed = clear(a.dir)
    n = max(1, int(round(min(a.seconds, length - at) * a.fps)))
    crop = []
    if a.crop:
        x, y, w, h = a.crop.split(":")
        crop = ["-vf", f"crop={w}:{h}:{x}:{y}"]
    times = []
    for i in range(n):
        t = at + i / a.fps
        out = os.path.join(a.dir, f"face-{i + 1:02d}.jpg")
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", f"{t:.3f}", "-i", a.video, "-frames:v", "1", *crop,
                        "-q:v", "2", out], check=True)
        if os.path.exists(out):
            times.append((out, t))
    if not times:
        sys.exit("no frames could be read there")
    sheet = os.path.join(a.dir, "sheet.jpg")
    draw_sheet(times, sheet)
    if removed:
        print(f"deleted {removed} files from the earlier grab")
    print(f"{len(times)} candidates from {clock(at)} to {clock(times[-1][1])}: {sheet}")


def pick(a):
    found = candidates(a.dir)
    chosen = os.path.join(a.dir, f"face-{a.n:02d}.jpg")
    if chosen not in found:
        sys.exit(f"no candidate {a.n} in {a.dir} ({len(found)} there)")
    frame, square = os.path.join(a.dir, "headshot-frame.jpg"), os.path.join(a.dir, "headshot.jpg")
    os.replace(chosen, frame)
    if a.square:
        s, x, y = a.square.split(":")
        geometry = ["-crop", f"{s}x{s}+{x}+{y}", "+repage"]
    else:
        size = subprocess.check_output(["magick", "identify", "-format", "%w %h", frame], text=True, encoding="utf-8").split()
        s = min(int(size[0]), int(size[1]))
        geometry = ["-gravity", "center", "-crop", f"{s}x{s}+0+0", "+repage"]
    subprocess.run(["magick", frame, *geometry, "-quality", "95", square], check=True)
    removed = clear(a.dir)
    print(f"kept candidate {a.n}: {square} (square) and {frame} (the whole frame, to crop again); "
          f"deleted the other {removed} files")


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    g = sub.add_parser("grab"); g.add_argument("video"); g.add_argument("at"); g.add_argument("dir")
    g.add_argument("--fps", type=float, default=3.0); g.add_argument("--seconds", type=float, default=15.0)
    g.add_argument("--crop", metavar="X:Y:W:H"); g.set_defaults(fn=grab)
    p = sub.add_parser("pick"); p.add_argument("dir"); p.add_argument("n", type=int)
    p.add_argument("--square", metavar="SIZE:X:Y"); p.set_defaults(fn=pick)
    a = ap.parse_args()
    a.fn(a)


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes default to a narrower code page
    main()
