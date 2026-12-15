#!/usr/bin/env python3
"""Make a branded title or chapter card as a short clip, with the lines fading in one after another.

    title_card.py BRAND.json OUT --eyebrow "DRIVE-IT BENCHMARK" --line "Eight models. One prompt." \
                  --line "i:The Eiffel Tower." [--sub "TIME / COST / SCRIPTS"] [--seconds 3.2]
                  [--audio STING.wav] [--swell] [--overlay] [--no-swell] [--no-mark]

A line starting with "i:" is set in the brand's highlight colour, and in italic if the brand uses italics.

Default: OUT.mp4, opaque, 1920x1080 30 fps, silent. Use it as an inserted piece of the cut.
Sound: --audio FILE plays a sting under the card; --swell (or "cards": {"sound": "swell"} in BRAND.json)
plays a quiet synthesised swell instead, a placeholder for real music; --no-swell forces silence.
--overlay: OUT.mov with transparency (the card fades in and out over whatever is under it), no audio.
Use it with overlay.py and "alpha": true, laid over speech at the start of a section.
--seconds defaults to the brand's cards.chapter_seconds with --overlay, else cards.title_seconds.
Needs rsvg-convert and ffmpeg. Fonts, colours, the mark and the look switches come from BRAND.json.
"""
import argparse
import html
import os
import subprocess
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import kit  # noqa: E402

W, H = 1920, 1080


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("brand"); ap.add_argument("out")
    ap.add_argument("--eyebrow", default="")
    ap.add_argument("--line", action="append", required=True)
    ap.add_argument("--sub", default="")
    ap.add_argument("--seconds", type=float, default=None, help="length; default from the brand's cards block")
    ap.add_argument("--size", type=int, default=150, help="headline size in px")
    ap.add_argument("--overlay", action="store_true")
    ap.add_argument("--swell", action="store_true", help="play the built-in swell (the brand may already ask for it)")
    ap.add_argument("--no-swell", action="store_true", help="silence, even if the brand asks for the swell")
    ap.add_argument("--audio", help="a sting to play under the card instead of the built-in swell")
    ap.add_argument("--audio-gain", type=float, default=1.0, help="level of the sting, 1.0 = as recorded")
    ap.add_argument("--no-mark", action="store_true")
    a = ap.parse_args()
    brand = kit.Brand(a.brand)
    c, f, env = brand.c, brand.f, brand.env
    e = html.escape
    ital = 'font-style="italic" ' if brand.italic else ""
    swell = (a.swell or brand.cards["sound"] == "swell") and not a.no_swell
    if a.seconds is None:
        a.seconds = float(brand.cards["chapter_seconds" if a.overlay else "title_seconds"])
    x = 150
    a.size = brand.fit([(l[2:], True) if l.startswith("i:") else (l, False) for l in a.line], "display", a.size, W - x - 90)
    block = len(a.line) * a.size * 1.04
    top = (H - block) / 2 + (30 if a.eyebrow else 0) - (30 if a.sub else 0)

    def svg(body):
        return f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}">{body}</svg>'

    layers = []  # (svg, fade-in start)
    bg = (f'<defs><radialGradient id="g" cx="0.78" cy="0.3" r="0.75"><stop offset="0" stop-color="{c["accent"]}" '
          f'stop-opacity="0.22"/><stop offset="1" stop-color="{c["background"]}" stop-opacity="0"/></radialGradient></defs>'
          f'<rect width="{W}" height="{H}" fill="{c["background"]}" fill-opacity="{0.94 if a.overlay else 1}"/>'
          f'<rect width="{W}" height="{H}" fill="url(#g)"/>')
    t = 0.15
    if a.eyebrow:
        y = top - 62
        slash = (f'<path d="M{x + 14} {y - 24} L{x + 5} {y + 5}" stroke="{c["accent"]}" stroke-width="3.5" '
                 f'stroke-linecap="round"/>' if brand.lead else "")
        layers.append((svg(f'{slash}<text x="{x + (34 if brand.lead else 0)}" y="{y}" font-family="{f["label"]}" font-size="27" '
                           f'letter-spacing="5.6" fill="{c["text"]}" fill-opacity="0.9">{e(brand.label(a.eyebrow))}</text>'), t))
        t += 0.25
    for i, line in enumerate(a.line):
        italic = line.startswith("i:")
        text = line[2:] if italic else line
        y = top + (i + 0.8) * a.size * 1.04
        style = f'{ital}fill="{c["highlight"]}"' if italic else f'fill="{c["text"]}"'
        layers.append((svg(f'<text x="{x - 6}" y="{y:.0f}" font-family="{f["display"]}" font-size="{a.size}" '
                           f'letter-spacing="{-a.size * 0.03:.1f}" {style}>{e(text)}</text>'), t))
        t += 0.35
    tail = ""
    if a.sub:
        y = top + block + 58
        tail += (f'<text x="{x}" y="{y:.0f}" font-family="{f["label"]}" font-size="25" letter-spacing="3.4" '
                 f'fill="{c["text"]}" fill-opacity="0.72">{e(brand.label(a.sub))}</text>')
    if not a.no_mark:
        if brand.mark:
            tail += f'<g transform="translate({x},{H - 132}) scale(1.35)">{brand.mark}</g>'
        tail += (f'<text x="{x + (60 if brand.mark else 0)}" y="{H - 99}" font-family="{f["display"]}" font-size="34" '
                 f'letter-spacing="-0.3" fill="{c["text"]}">{e(brand.name)}</text>')
    if tail:
        layers.append((svg(tail), t))

    with tempfile.TemporaryDirectory() as tmp:
        def png(name, s):
            src, dst = os.path.join(tmp, name + ".svg"), os.path.join(tmp, name + ".png")
            open(src, "w", encoding="utf-8").write(s)
            subprocess.run(["rsvg-convert", "-w", str(W), "-h", str(H), src, "-o", dst], check=True, env=env)
            return dst

        d = a.seconds
        inputs = ["-loop", "1", "-t", f"{d}", "-i", png("bg", svg(bg))]
        chain = ["[0:v]format=rgba,fps=30[b0]"]
        for i, (s, start) in enumerate(layers, 1):
            inputs += ["-loop", "1", "-t", f"{d}", "-i", png(f"l{i}", s)]
            chain.append(f"[{i}:v]format=rgba,fps=30,fade=t=in:st={start:.2f}:d=0.45:alpha=1[l{i}]")
            chain.append(f"[b{i - 1}][l{i}]overlay=format=auto[b{i}]")
        last = f"b{len(layers)}"
        if a.overlay:
            chain.append(f"[{last}]fade=t=in:st=0:d=0.3:alpha=1,fade=t=out:st={d - 0.35:.2f}:d=0.35:alpha=1[v]")
            out = a.out if a.out.endswith(".mov") else a.out + ".mov"
            cmd = ["ffmpeg", "-v", "error", "-y", *inputs, "-filter_complex", ";".join(chain), "-map", "[v]",
                   "-t", f"{d}", "-c:v", "qtrle", "-pix_fmt", "argb", out]
        else:
            chain.append(f"[{last}]fade=t=in:st=0:d=0.3,fade=t=out:st={d - 0.4:.2f}:d=0.4,format=yuv420p[v]")
            out = a.out if a.out.endswith(".mp4") else a.out + ".mp4"
            if a.audio:
                inputs += ["-i", a.audio]
                audio = (f"[{len(layers) + 1}:a]aresample=48000,aformat=channel_layouts=stereo,volume={a.audio_gain},apad,atrim=duration={d},"
                         f"afade=t=out:st={d - 0.9:.2f}:d=0.9[a]")
            elif not swell:
                audio = f"anullsrc=r=48000:cl=stereo,atrim=duration={d}[a]"
            else:  # low fifth plus a breath of filtered noise, rising and falling
                audio = (f"sine=f=55:r=48000:d={d}[s1];sine=f=82.4:r=48000:d={d}[s2];sine=f=110:r=48000:d={d}[s3];"
                         f"anoisesrc=r=48000:color=pink:d={d}:a=0.5,highpass=f=300,lowpass=f=1800[n];"
                         f"[s1][s2][s3][n]amix=inputs=4:weights=1 0.6 0.45 0.12:normalize=0,"
                         f"afade=t=in:d={d * 0.4:.2f},afade=t=out:st={d * 0.45:.2f}:d={d * 0.55:.2f},volume=0.5,"
                         f"aformat=channel_layouts=stereo[a]")
            cmd = ["ffmpeg", "-v", "error", "-y", *inputs, "-filter_complex", ";".join(chain) + ";" + audio,
                   "-map", "[v]", "-map", "[a]", "-t", f"{d}", "-c:v", "libx264", "-preset", "fast", "-crf", "16",
                   "-c:a", "aac", "-b:a", "192k", out]
        subprocess.run(cmd, check=True)
    print(out)


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes default to a narrower code page
    main()
