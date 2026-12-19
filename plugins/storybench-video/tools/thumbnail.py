#!/usr/bin/env python3
"""Make a 1280x720 YouTube thumbnail (1080x1920 for a Short) in the brand's style from already-cropped stills.

    thumbnail.py BRAND.json OUT.jpg [--layout versus] --image best.jpg:"THE BEST" --image worst.jpg:"THE WORST" \
                 --line "8 AIs." --line "b:1 prompt."
    thumbnail.py BRAND.json OUT.jpg --layout series --pill "DRIVE-IT · AUTODESK REVIT" \
                 --line "8 AI agents" --line "b:modeled this." --image a.jpg --image b.jpg --image c.jpg --image d.jpg
    thumbnail.py BRAND.json OUT.jpg --layout hero --image wide.jpg --shift 170 --pill "…" \
                 --line "Which AI" --line "b:builds it best?" --chips "OPUS / SONNET / …"
    thumbnail.py BRAND.json OUT.jpg --layout card --image screenshot.png --image face.jpg --tilt 3.5 --pill "…" \
                 --line "A number" --line "b:and a claim." --sub "What the video is" --chips "A / B / C"
    thumbnail.py BRAND.json OUT.jpg --layout vertical --image tall.jpg --image face.jpg --pill "…" \
                 --line "One claim" --line "b:in a Short." --sub "What it shows"

--layout is optional when BRAND.json names the brand's own ("thumbnail": {"layout": ...}); --tilt likewise.

Layouts
    versus  two stills side by side behind a slanted divider, one headline line along the bottom
    series  headline on the left, a grid of stills in a card on the right
    hero    one still full-bleed (moved right by --shift px), headline on the left, optional list along the bottom
    card    headline and a subtitle (--sub, italic if the brand uses italics) on the left; on the right the first
            still as a tall card tilted by --tilt degrees (default from the brand), and the second still (optional) as a circle over the card's bottom-right corner
    vertical  the Short's thumbnail, a 1080x1920 portrait: one still full-bleed, headline, optional pill and --sub in the
            upper half, the second still (optional) as a circle and --chips above the bottom quarter. Always use it for Shorts
The headline is set in the brand's thumbnail headline font, weight and colour; a line starting with "b:"
is set in the brand's highlight colour instead. Keep to about five words: on a phone the
thumbnail is under 200 px wide. Nothing important goes in the bottom-right corner (YouTube puts the duration
there). Crop the stills first (ffmpeg -vf crop=…); versus wants roughly 17:18 portrait, series square, hero 16:9,
card 4:5 portrait for the card and square for the circle (a face: leave room around the head), vertical 9:16 portrait.
A Short's feed covers its bottom quarter with the title: keep the words above it.
Needs rsvg-convert and magick. Fonts, colours and the look switches come from BRAND.json.
"""
import argparse
import base64
import html
import os
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import kit  # noqa: E402

LAYOUTS = ("versus", "series", "hero", "card", "vertical")


def data_uri(path):
    kind = "png" if path.lower().endswith(".png") else "jpeg"
    return f"data:image/{kind};base64," + base64.b64encode(open(path, "rb").read()).decode()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("brand"); ap.add_argument("out")
    ap.add_argument("--layout", choices=LAYOUTS, help="default from the brand; vertical for a Short")
    ap.add_argument("--image", action="append", required=True, help="PATH or PATH:LABEL")
    ap.add_argument("--line", action="append", required=True)
    ap.add_argument("--pill", default="")
    ap.add_argument("--chips", default="")
    ap.add_argument("--size", type=int, default=0, help="headline size in px (0 = the layout's default)")
    ap.add_argument("--shift", type=int, default=0, help="hero: move the still right by this many px")
    ap.add_argument("--sub", default="", help="card, vertical: a subtitle under the headline (italic if the brand uses italics)")
    ap.add_argument("--tilt", type=float, help="card: degrees the card leans, clockwise (default from the brand)")
    a = ap.parse_args()
    brand = kit.Brand(a.brand)
    c, f = brand.c, brand.f
    e = html.escape
    layout = a.layout or brand.thumbnail["layout"]
    if layout not in LAYOUTS:
        raise SystemExit(f"{a.brand}: no --layout given and thumbnail.layout is not set" if layout is None else
                         f"{a.brand}: thumbnail.layout is {layout!r}, expected {', '.join(LAYOUTS)}")
    W, H = (1080, 1920) if layout == "vertical" else (1280, 720)
    tilt = float(brand.thumbnail["tilt"] if a.tilt is None else a.tilt)
    ital = ' font-style="italic"' if brand.italic else ""
    images = []   # PATH or PATH:label; a Windows drive's colon is part of the path
    for p in a.image:
        drive, rest = os.path.splitdrive(p)
        path, label = (rest.rsplit(":", 1) + [""])[:2]
        images.append([drive + path, label])
    lines = [(l[2:], c["highlight"]) if l.startswith("b:") else (l, c["thumbnail_headline"]) for l in a.line]

    def headline(x, y, size, anchor="start", one_line=False):
        style = (f'font-family="{f[brand.thumbnail["headline_font"]]}" font-weight="{brand.thumbnail["headline_weight"]}" font-size="{size}" letter-spacing="{-size * 0.035:.1f}" '
                 f'text-anchor="{anchor}"')
        if one_line:
            spans = "".join(f'<tspan fill="{col}"{" dx=" + chr(34) + str(round(size * 0.22)) + chr(34) if i else ""}>{e(t)}</tspan>'
                            for i, (t, col) in enumerate(lines))
            return f'<text x="{x}" y="{y}" {style}>{spans}</text>'
        return "".join(f'<text x="{x}" y="{y + i * size * 1.06:.0f}" {style} fill="{col}">{e(t)}</text>'
                       for i, (t, col) in enumerate(lines))

    def pill(x, y, text, right=False):
        w = len(text) * 14.6 + 54
        x0 = x - w if right else x
        return (f'<rect x="{x0}" y="{y}" width="{w:.0f}" height="44" rx="22" fill="{c["background"]}" fill-opacity="0.78" '
                f'stroke="{c["accent"]}" stroke-opacity="0.75" stroke-width="1.5"/>'
                f'<circle cx="{x0 + 22}" cy="{y + 22}" r="4.5" fill="{c["highlight"]}"/>'
                f'<text x="{x0 + 38}" y="{y + 29}" font-family="{f["label"]}" font-size="20" letter-spacing="2.6" '
                f'fill="{c["text"]}">{e(brand.label(text))}</text>')

    glow = (f'<radialGradient id="glow" cx="0.25" cy="0.2" r="0.9"><stop offset="0" stop-color="{c["accent"]}" '
            f'stop-opacity="0.34"/><stop offset="1" stop-color="{c["background"]}" stop-opacity="0"/></radialGradient>')
    bg = f'<rect width="{W}" height="{H}" fill="{c["background"]}"/>'

    if layout == "versus":
        (pa, la), (pb, lb) = images[:2]
        size = a.size or 112
        body = (f'<defs><clipPath id="L"><polygon points="0,0 676,0 604,{H} 0,{H}"/></clipPath>'
                f'<clipPath id="R"><polygon points="676,0 {W},0 {W},{H} 604,{H}"/></clipPath>'
                f'<linearGradient id="fade" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="{c["background"]}" stop-opacity="0.45"/>'
                f'<stop offset="0.16" stop-color="{c["background"]}" stop-opacity="0"/><stop offset="0.6" stop-color="{c["background"]}" stop-opacity="0"/>'
                f'<stop offset="0.86" stop-color="{c["background"]}" stop-opacity="0.93"/><stop offset="1" stop-color="{c["background"]}" stop-opacity="0.98"/>'
                f'</linearGradient></defs>{bg}'
                f'<image href="{data_uri(pa)}" x="0" y="0" width="680" height="{H}" preserveAspectRatio="xMidYMid slice" clip-path="url(#L)"/>'
                f'<image href="{data_uri(pb)}" x="600" y="0" width="680" height="{H}" preserveAspectRatio="xMidYMid slice" clip-path="url(#R)"/>'
                f'<rect width="{W}" height="{H}" fill="url(#fade)"/>'
                f'<line x1="676" y1="0" x2="604" y2="{H}" stroke="{c["background"]}" stroke-width="16"/>'
                f'<line x1="676" y1="0" x2="{676 - 72 * 0.72:.0f}" y2="{H * 0.72:.0f}" stroke="{c["accent"]}" stroke-width="4" '
                f'stroke-linecap="round"/>'
                + (pill(36, 30, la) if la else "") + (pill(W - 36, 30, lb, right=True) if lb else "")
                + headline(W / 2 - 30, H - 52, size, "middle", one_line=True))
    elif layout == "series":
        size = a.size or 86
        n = 2 if len(images) >= 4 else 1
        box, gap, x0 = 512, 14, 716
        y0 = (H - box) / 2
        cell = (box - gap * (n - 1)) / n
        cards = ['<defs>' + glow + "".join(
            f'<clipPath id="c{i}"><rect x="{x0 + (i % n) * (cell + gap):.0f}" y="{y0 + (i // n) * (cell + gap):.0f}" '
            f'width="{cell:.0f}" height="{cell:.0f}" rx="16"/></clipPath>' for i in range(n * n)) + '</defs>',
                 bg, f'<rect width="{W}" height="{H}" fill="url(#glow)"/>']
        for i, (p, label) in enumerate(images[:n * n]):
            x, y = x0 + (i % n) * (cell + gap), y0 + (i // n) * (cell + gap)
            cards.append(f'<image href="{data_uri(p)}" x="{x:.0f}" y="{y:.0f}" width="{cell:.0f}" height="{cell:.0f}" '
                         f'preserveAspectRatio="xMidYMid slice" clip-path="url(#c{i})"/>'
                         f'<rect x="{x:.0f}" y="{y:.0f}" width="{cell:.0f}" height="{cell:.0f}" rx="16" fill="none" '
                         f'stroke="{c["text"]}" stroke-opacity="0.28" stroke-width="2"/>')
        top = H / 2 - (len(lines) * size * 1.06) / 2 + size * 0.5
        body = "".join(cards) + (pill(60, top - size - 26, a.pill) if a.pill else "") + headline(56, top + size * 0.3, size)
    elif layout == "card":
        size = a.size or 92
        cx0, cy0, cw, ch = 708, 36, 452, 570
        mx, my = cx0 + cw / 2, cy0 + ch / 2
        fx, fy, fr = 1106, 552, 146
        top = 300 if a.sub else 330
        last = top + (len(lines) - 1) * size * 1.06
        shadow = ('<filter id="sh" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur in="SourceAlpha" '
                  'stdDeviation="16"/><feOffset dx="0" dy="14"/><feComponentTransfer><feFuncA type="linear" slope="0.6"/>'
                  '</feComponentTransfer><feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge></filter>')
        body = (f'<defs>{glow}{shadow}<clipPath id="cc"><rect x="{cx0}" y="{cy0}" width="{cw}" height="{ch}" rx="18"/></clipPath>'
                f'<clipPath id="fc"><circle cx="{fx}" cy="{fy}" r="{fr}"/></clipPath></defs>{bg}'
                f'<rect width="{W}" height="{H}" fill="url(#glow)"/>'
                f'<g transform="rotate({tilt} {mx} {my})" filter="url(#sh)">'
                f'<rect x="{cx0}" y="{cy0}" width="{cw}" height="{ch}" rx="18" fill="{c["surface"]}"/>'
                f'<image href="{data_uri(images[0][0])}" x="{cx0}" y="{cy0}" width="{cw}" height="{ch}" '
                f'preserveAspectRatio="xMidYMin slice" clip-path="url(#cc)"/>'
                f'<rect x="{cx0}" y="{cy0}" width="{cw}" height="{ch}" rx="18" fill="none" stroke="{c["text"]}" '
                f'stroke-opacity="0.3" stroke-width="2"/></g>'
                + (f'<g filter="url(#sh)"><circle cx="{fx}" cy="{fy}" r="{fr}" fill="{c["background"]}"/>'
                   f'<image href="{data_uri(images[1][0])}" x="{fx - fr}" y="{fy - fr}" width="{2 * fr}" height="{2 * fr}" '
                   f'preserveAspectRatio="xMidYMid slice" clip-path="url(#fc)"/>'
                   f'<circle cx="{fx}" cy="{fy}" r="{fr}" fill="none" stroke="{c["text"]}" stroke-width="5"/></g>'
                   if len(images) > 1 else "")
                + (pill(60, top - size - 60, a.pill) if a.pill else "") + headline(56, top, size)
                + (f'<text x="60" y="{last + 78:.0f}" font-family="{f["display"]}"{ital} font-size="50" '
                   f'letter-spacing="-0.6" fill="{c["text"]}">{e(a.sub)}</text>' if a.sub else "")
                + (f'<text x="60" y="{H - 44}" font-family="{f["label"]}" font-size="21" letter-spacing="2.4" '
                   f'fill="{c["text"]}" fill-opacity="0.85">{e(brand.label(a.chips))}</text>' if a.chips else ""))
    elif layout == "vertical":
        weight, font = brand.thumbnail["headline_weight"], brand.thumbnail["headline_font"]
        size = brand.fit([(t, False) for t, _ in lines], font, a.size or 136, W - 168, -0.035, weight)
        start = 440 if a.pill else 380
        size = min(size, int((1000 - start) / (1 + 1.06 * (len(lines) - 1))))   # the words end above y=1000
        top = start + size
        last = top + (len(lines) - 1) * size * 1.06
        sub = brand.fit([(a.sub, True)], "display", 60, W - 176, -0.012) if a.sub else 0
        chip = brand.fit([(brand.label(a.chips), False)], "label", 30, W - 176, 0.1) if a.chips else 0
        # The feed covers the bottom quarter. Chips end above it and the face above the chips.
        floor = 1420 - (chip + 40 if a.chips else 0)
        room = floor - (last + (sub + 70 if a.sub else 60))
        fr = max(90, min(170, int(room / 2)))
        fx, fy = W - 84 - fr, floor - fr
        body = (f'<defs><linearGradient id="head" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="{c["background"]}" stop-opacity="0.94"/>'
                f'<stop offset="{min(0.6, (last + 140) / H):.3f}" stop-color="{c["background"]}" stop-opacity="0.82"/>'
                f'<stop offset="{min(0.75, (last + 420) / H):.3f}" stop-color="{c["background"]}" stop-opacity="0"/></linearGradient>'
                f'<linearGradient id="foot" x1="0" y1="0" x2="0" y2="1"><stop offset="0.68" stop-color="{c["background"]}" stop-opacity="0"/>'
                f'<stop offset="1" stop-color="{c["background"]}" stop-opacity="0.9"/></linearGradient>'
                f'<clipPath id="fc"><circle cx="{fx}" cy="{fy:.0f}" r="{fr}"/></clipPath>{glow}</defs>{bg}'
                f'<image href="{data_uri(images[0][0])}" x="0" y="0" width="{W}" height="{H}" preserveAspectRatio="xMidYMid slice"/>'
                f'<rect width="{W}" height="{H}" fill="url(#head)"/><rect width="{W}" height="{H}" fill="url(#foot)"/>'
                f'<rect width="{W}" height="{H}" fill="url(#glow)" opacity="0.6"/>'
                + (pill(88, 330, a.pill) if a.pill else "") + headline(84, top, size)
                + (f'<text x="88" y="{last + 30 + sub:.0f}" font-family="{f["display"]}"{ital} font-size="{sub}" '
                   f'letter-spacing="-0.7" fill="{c["text"]}">{e(a.sub)}</text>' if a.sub else "")
                + (f'<circle cx="{fx}" cy="{fy:.0f}" r="{fr}" fill="{c["background"]}"/>'
                   f'<image href="{data_uri(images[1][0])}" x="{fx - fr}" y="{fy - fr:.0f}" width="{2 * fr}" height="{2 * fr}" '
                   f'preserveAspectRatio="xMidYMid slice" clip-path="url(#fc)"/>'
                   f'<circle cx="{fx}" cy="{fy:.0f}" r="{fr}" fill="none" stroke="{c["text"]}" stroke-width="6"/>'
                   if len(images) > 1 else "")
                + (f'<text x="88" y="1420" font-family="{f["label"]}" font-size="{chip}" letter-spacing="{chip * 0.1:.1f}" '
                   f'fill="{c["text"]}" fill-opacity="0.9">{e(brand.label(a.chips))}</text>' if a.chips else ""))
    else:
        size = a.size or 100
        p = images[0][0]
        body = (f'<defs><linearGradient id="side" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="{c["background"]}" stop-opacity="1"/>'
                f'<stop offset="{min(0.95, (a.shift + 40) / W):.3f}" stop-color="{c["background"]}" stop-opacity="1"/>'
                f'<stop offset="0.66" stop-color="{c["background"]}" stop-opacity="0"/></linearGradient>'
                f'<linearGradient id="foot" x1="0" y1="0" x2="0" y2="1"><stop offset="0.7" stop-color="{c["background"]}" stop-opacity="0"/>'
                f'<stop offset="1" stop-color="{c["background"]}" stop-opacity="0.95"/></linearGradient>{glow}</defs>{bg}'
                f'<image href="{data_uri(p)}" x="{a.shift}" y="0" width="{W}" height="{H}" preserveAspectRatio="xMidYMid slice"/>'
                f'<rect width="{W}" height="{H}" fill="url(#side)"/><rect width="{W}" height="{H}" fill="url(#foot)"/>'
                f'<rect width="{W}" height="{H}" fill="url(#glow)" opacity="0.6"/>'
                + (pill(60, 190, a.pill) if a.pill else "") + headline(56, 350, size)
                + (f'<text x="60" y="{H - 44}" font-family="{f["label"]}" font-size="21" letter-spacing="2.4" '
                   f'fill="{c["text"]}" fill-opacity="0.85">{e(brand.label(a.chips))}</text>' if a.chips else ""))

    svg = f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}">{body}</svg>'
    with tempfile.TemporaryDirectory() as tmp:
        src, png = os.path.join(tmp, "t.svg"), os.path.join(tmp, "t.png")
        open(src, "w", encoding="utf-8").write(svg)
        subprocess.run(["rsvg-convert", "--unlimited", "-w", str(W), "-h", str(H), src, "-o", png], check=True, env=brand.env)
        subprocess.run(["magick", png, "-quality", "93", a.out], check=True)
    print(a.out, f"{os.path.getsize(a.out) / 1024:.0f} KB")


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes default to a narrower code page
    main()
