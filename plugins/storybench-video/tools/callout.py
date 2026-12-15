#!/usr/bin/env python3
"""Make a small branded callout that slides in over the picture, holds and slides out: an on-screen
correction ("*the way a human would") or a short note beside what is being said.

    callout.py BRAND.json OUT.mov --text "the way a *human* would" [--eyebrow "CORRECTION"] [--no-star]
               [--pos=-40:-300] [--from right] [--seconds 5] [--size 56]

OUT.mov is 1920x1080, 30 fps, transparent except for the card, no audio. Lay it over speech with
overlay.py and "alpha": true, "align": "start", "facecam": false, with "from" at the word it answers.

--text     one line; words between stars are set in the brand's highlight colour (italic, if the brand uses italics).
--no-star  leave out the leading accent-coloured asterisk (it marks the card as a correction).
--pos      X:Y of the card's top-left corner when it is at rest. A negative number is measured from the
           right or bottom edge to the card's far edge (-40:-300 = 40 px in from the right, 300 px up).
--from     the edge it slides in from and leaves by: left, right, top or bottom.
Needs rsvg-convert, fc-match, ffmpeg and Pillow (to measure the text). Fonts, colours and the look switches come from BRAND.json.
"""
import argparse
import html
import os
import re
import subprocess
import sys
import tempfile

from PIL import ImageFont

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import kit  # noqa: E402

W, H = 1920, 1080
M = 36  # transparent margin around the card for its shadow


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("brand"); ap.add_argument("out")
    ap.add_argument("--text", required=True)
    ap.add_argument("--eyebrow", default="")
    ap.add_argument("--no-star", action="store_true")
    ap.add_argument("--pos", default="-40:-300")
    ap.add_argument("--from", dest="edge", choices=["left", "right", "top", "bottom"], default="right")
    ap.add_argument("--seconds", type=float, default=5.0)
    ap.add_argument("--size", type=int, default=56)
    a = ap.parse_args()
    brand = kit.Brand(a.brand)
    c, f, env = brand.c, brand.f, brand.env

    def font(style, size):
        path = subprocess.check_output(["fc-match", "-f", "%{file}", f'{f["display"]}:{style}'], env=env, text=True, encoding="utf-8")
        return ImageFont.truetype(path, size)

    regular = font("regular", a.size)
    italic = font("italic", a.size) if brand.italic else regular
    track = -0.02 * a.size
    parts = [p for p in re.split(r"(\*[^*]+\*)", a.text) if p]
    runs = [] if a.no_star else [("*", "star")]
    runs += [(p[1:-1], "hi") if p.startswith("*") and p.endswith("*") and len(p) > 2 else (p, "plain") for p in parts]
    width = sum((italic if kind == "hi" else regular).getlength(t) + track * len(t) for t, kind in runs)
    if not a.no_star:
        width += a.size * 0.12
    pad_x, pad_top, pad_bottom = 34, 26, 30
    eyebrow_h = 44 if a.eyebrow else 0
    cw = int(width + 2 * pad_x + 10)
    ch = int(pad_top + eyebrow_h + a.size * 1.02 + pad_bottom)
    e = html.escape
    spans = ""
    ital = 'font-style="italic" ' if brand.italic else ""
    for t, kind in runs:
        if kind == "star":
            spans += f'<tspan fill="{c["accent"]}">*</tspan><tspan dx="{a.size * 0.12:.1f}"></tspan>'
        elif kind == "hi":
            spans += f'<tspan {ital}fill="{c["highlight"]}">{e(t)}</tspan>'
        else:
            spans += e(t)
    base = M + pad_top + eyebrow_h + a.size * 0.8
    eyebrow = ""
    if a.eyebrow:
        eyebrow = (f'<text x="{M + pad_x}" y="{M + pad_top + 20}" font-family="{f["label"]}" font-size="20" '
                   f'letter-spacing="4.4" fill="{c["text"]}" fill-opacity="0.72" xml:space="preserve">'
                   + (f'<tspan fill="{c["accent"]}">/</tspan> ' if brand.lead else "") + f'{e(brand.label(a.eyebrow))}</text>')
    iw, ih = cw + 2 * M, ch + 2 * M
    svg = (f'<svg xmlns="http://www.w3.org/2000/svg" width="{iw}" height="{ih}" viewBox="0 0 {iw} {ih}">'
           f'<defs><filter id="s" x="-20%" y="-30%" width="140%" height="170%"><feGaussianBlur stdDeviation="12"/></filter></defs>'
           f'<rect x="{M}" y="{M + 8}" width="{cw}" height="{ch}" rx="16" fill="#000" fill-opacity="0.55" filter="url(#s)"/>'
           f'<rect x="{M}" y="{M}" width="{cw}" height="{ch}" rx="16" fill="{c["background"]}" fill-opacity="0.96" '
           f'stroke="{c["text"]}" stroke-opacity="0.22" stroke-width="1.5"/>'
           f'<rect x="{M}" y="{M + 18}" width="5" height="{ch - 36}" rx="2.5" fill="{c["accent"]}"/>'
           f'{eyebrow}'
           f'<text x="{M + pad_x}" y="{base:.1f}" font-family="{f["display"]}" font-size="{a.size}" '
           f'letter-spacing="{track:.2f}" fill="{c["text"]}" xml:space="preserve">{spans}</text></svg>')

    px, py = (int(v) for v in a.pos.split(":"))
    x = (W + px - cw if px < 0 else px) - M
    y = (H + py - ch if py < 0 else py) - M
    if x < -M or y < -M or x + iw > W + M or y + ih > H + M:
        raise SystemExit(f"the card ({cw}x{ch}) does not fit at {a.pos}")
    d, t_in, t_out = a.seconds, 0.45, 0.35
    # 1 while off screen, 0 at rest: eases out on the way in, eases in on the way out
    away = f"(pow(1-min(t/{t_in},1),3)+pow(max(t-{d - t_out:.2f},0)/{t_out},3))"
    travel = {"left": -(x + iw), "right": W - x, "top": -(y + ih), "bottom": H - y}[a.edge]
    xe = f"{x}+({travel})*{away}" if a.edge in ("left", "right") else f"{x}"
    ye = f"{y}+({travel})*{away}" if a.edge in ("top", "bottom") else f"{y}"
    with tempfile.TemporaryDirectory() as tmp:
        src, png = os.path.join(tmp, "c.svg"), os.path.join(tmp, "c.png")
        open(src, "w", encoding="utf-8").write(svg)
        subprocess.run(["rsvg-convert", "-w", str(iw), "-h", str(ih), src, "-o", png], check=True, env=env)
        chain = (f"color=c=black@0.0:s={W}x{H}:r=30:d={d},format=rgba[bg];[0:v]format=rgba[c];"
                 f"[bg][c]overlay=x='{xe}':y='{ye}':format=auto,format=argb[v]")
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-loop", "1", "-framerate", "30", "-i", png,
                        "-filter_complex", chain, "-map", "[v]", "-t", f"{d}", "-c:v", "qtrle", "-pix_fmt", "argb",
                        a.out], check=True)
    print(f"{a.out} {d}s, card {cw}x{ch} at {x + M},{y + M}, from the {a.edge}")


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes default to a narrower code page
    main()
