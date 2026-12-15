#!/usr/bin/env python3
"""Draw a branded lower third as a transparent 1920x1080 PNG, to overlay on a clip.

    lower_third.py BRAND.json OUT.png --title "Claude Opus 5" [--eyebrow "DRIVE-IT BENCHMARK"]
                   [--stat "21m 26s on task" --stat "3,784 elements" ...] [--no-mark]

BRAND.json (read by kit.py) gives the colours, font families, fontconfig file and the logo mark; the
look switches (label case, the leading slash, the stat separator) come from its "type" block. Needs rsvg-convert.
The layout follows the brand: an accent slash and a tracked mono label, the title in the display font,
stats in mono separated by accent-coloured separators, over a gradient that fades up from the bottom edge.
Without a mark the brand name stands alone where the mark would have started.
"""
import argparse
import html
import os
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import kit  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("brand"); ap.add_argument("out")
    ap.add_argument("--title", required=True)
    ap.add_argument("--eyebrow", default="")
    ap.add_argument("--stat", action="append", default=[])
    ap.add_argument("--no-mark", action="store_true")
    ap.add_argument("--mark-x", type=int, default=1150, help="left edge of the mark and wordmark")
    a = ap.parse_args()
    brand = kit.Brand(a.brand)
    c, f = brand.c, brand.f
    e = html.escape
    stats = "".join((f'<tspan dx="18" fill="{c["accent"]}">{e(brand.separator)}</tspan><tspan dx="18">{e(s)}</tspan>' if i else e(s))
                    for i, s in enumerate(a.stat))
    mark = ""
    if not a.no_mark:
        if brand.mark:
            mark = f'<g transform="translate({a.mark_x},986) scale(1.25)">{brand.mark}</g>'
        mark += (f'<text x="{a.mark_x + (54 if brand.mark else 0)}" y="1016" font-family="{f["display"]}" font-size="32" '
                 f'letter-spacing="-0.3" fill="{c["text"]}">{e(brand.name)}</text>')
    lead = f'<path d="M76 872 L68 898" stroke="{c["accent"]}" stroke-width="3" stroke-linecap="round"/>\n' if brand.lead else ""
    svg = f'''<svg xmlns="http://www.w3.org/2000/svg" width="1920" height="1080" viewBox="0 0 1920 1080">
<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1">
<stop offset="0" stop-color="{c["background"]}" stop-opacity="0"/><stop offset="0.42" stop-color="{c["background"]}" stop-opacity="0.9"/>
<stop offset="1" stop-color="{c["background"]}" stop-opacity="0.97"/></linearGradient></defs>
<rect x="0" y="670" width="1920" height="410" fill="url(#g)"/>
{lead}<text x="{92 if brand.lead else 66}" y="894" font-family="{f["label"]}" font-size="21" letter-spacing="4.2" fill="{c["text"]}" fill-opacity="0.9">{e(brand.label(a.eyebrow))}</text>
<text x="62" y="976" font-family="{f["display"]}" font-size="86" letter-spacing="-2.2" fill="{c["text"]}">{e(a.title)}</text>
<text x="66" y="1030" font-family="{f["label"]}" font-size="25" letter-spacing="0.6" fill="{c["text"]}" fill-opacity="0.82">{stats}</text>
{mark}</svg>'''
    with tempfile.NamedTemporaryFile("w", suffix=".svg", delete=False, encoding="utf-8") as t:
        t.write(svg)
    subprocess.run(["rsvg-convert", "-w", "1920", "-h", "1080", t.name, "-o", a.out], check=True, env=brand.env)
    os.unlink(t.name)


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes default to a narrower code page
    main()
