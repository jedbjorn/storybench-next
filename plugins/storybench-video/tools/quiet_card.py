#!/usr/bin/env python3
"""Make the quiet card that follows a montage: the brand's background, one question, silence, and a second
line that arrives beneath it. It cuts in and cuts out; nothing on it moves.

    quiet_card.py BRAND.json OUT.mp4 --line "Is it dangerous?" --line "i:How dangerous is it?"
                  [--at 0 --at 3.0] [--seconds 5.0] [--fade 0.3] [--size 150]

--line     one per line of the card, top to bottom. A line starting with "i:" is set in the brand's highlight
           colour, and in italic if the brand uses italics (the same as on title_card.py).
--at       when each line arrives, in seconds, one per --line in the same order. Default: the first line is
           there from the first frame and each later line comes 3.0 s after the one before. A line with a time
           fades up in place over --fade seconds; a line at 0 is fully there on frame one.
--seconds  the card's length. Default: the last arrival plus its fade plus 1.7 s to read it.
OUT.mp4 is 1920x1080, 30 fps, with a stereo track of digital silence, so it drops into the cut as an insert
(a keep of {"section": ..., "insert": "..."} in the paper edit) straight after the montage.

The lines sit where they will all end up from the first frame, so nothing shifts when a later one arrives; the
space under the first line is where the next one lands. No eyebrow, no mark, no name, no fade in or out and no
sound: after a loud montage the stillness is the effect, and the presenter's voice is the first sound after it.
The background and the type are title_card.py's. Needs rsvg-convert and ffmpeg; the look comes from BRAND.json.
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
    ap.add_argument("--line", action="append", required=True)
    ap.add_argument("--at", action="append", type=float, default=None, help="arrival of each line, in seconds")
    ap.add_argument("--seconds", type=float, default=None)
    ap.add_argument("--fade", type=float, default=0.3)
    ap.add_argument("--size", type=int, default=150, help="type size in px; it shrinks to fit a long line")
    a = ap.parse_args()
    at = a.at if a.at is not None else [3.0 * i for i in range(len(a.line))]
    if len(at) != len(a.line):
        sys.exit(f"{len(a.line)} lines and {len(at)} --at times: give one --at per --line, or none")
    seconds = a.seconds if a.seconds is not None else max(at) + (a.fade if max(at) > 0 else 0) + 1.7
    if max(at) + a.fade > seconds:
        sys.exit(f"the last line arrives at {max(at)} s and the card is {seconds} s long")
    brand = kit.Brand(a.brand)
    c, f, env = brand.c, brand.f, brand.env
    lines = [(l[2:], True) if l.startswith("i:") else (l, False) for l in a.line]
    x = 150
    size = brand.fit(lines, "display", a.size, W - x - 90)
    top = (H - len(lines) * size * 1.04) / 2
    ital = 'font-style="italic" ' if brand.italic else ""

    def svg(body):
        return f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{H}" viewBox="0 0 {W} {H}">{body}</svg>'

    def text(i):
        words, marked = lines[i]
        y = top + (i + 0.8) * size * 1.04
        style = f'{ital}fill="{c["highlight"]}"' if marked else f'fill="{c["text"]}"'
        return (f'<text x="{x - 6}" y="{y:.0f}" font-family="{f["display"]}" font-size="{size}" '
                f'letter-spacing="{-size * 0.03:.1f}" {style}>{html.escape(words)}</text>')

    bg = (f'<defs><radialGradient id="g" cx="0.78" cy="0.3" r="0.75"><stop offset="0" stop-color="{c["accent"]}" '
          f'stop-opacity="0.22"/><stop offset="1" stop-color="{c["background"]}" stop-opacity="0"/></radialGradient></defs>'
          f'<rect width="{W}" height="{H}" fill="{c["background"]}"/><rect width="{W}" height="{H}" fill="url(#g)"/>')
    out = a.out if a.out.endswith(".mp4") else a.out + ".mp4"
    with tempfile.TemporaryDirectory() as tmp:
        def png(name, s):
            src, dst = os.path.join(tmp, name + ".svg"), os.path.join(tmp, name + ".png")
            open(src, "w", encoding="utf-8").write(s)
            subprocess.run(["rsvg-convert", "-w", str(W), "-h", str(H), src, "-o", dst], check=True, env=env)
            return dst

        first = "".join(text(i) for i in range(len(lines)) if at[i] <= 0)
        loop = ["-loop", "1", "-framerate", "30", "-t", f"{seconds}"]
        inputs = [*loop, "-i", png("base", svg(bg + first))]
        chain, last = ["[0:v]format=rgba[b0]"], "b0"
        late = [i for i in range(len(lines)) if at[i] > 0]
        for n, i in enumerate(late, 1):
            inputs += [*loop, "-i", png(f"l{n}", svg(text(i)))]
            chain.append(f"[{n}:v]format=rgba,fade=t=in:st={at[i]:.3f}:d={a.fade}:alpha=1[l{n}]")
            chain.append(f"[{last}][l{n}]overlay=format=auto[b{n}]")
            last = f"b{n}"
        chain.append(f"[{last}]format=yuv420p[v];anullsrc=r=48000:cl=stereo,atrim=duration={seconds}[s]")
        subprocess.run(["ffmpeg", "-v", "error", "-y", *inputs, "-filter_complex", ";".join(chain), "-map", "[v]",
                        "-map", "[s]", "-t", f"{seconds}", "-r", "30", "-c:v", "libx264", "-preset", "fast", "-crf", "16",
                        "-c:a", "aac", "-b:a", "192k", out], check=True)
    print(f"{out} {seconds:g} s, {len(lines)} lines at {', '.join(f'{t:g}' for t in at)} s, type {size} px, silent")


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes default to a narrower code page
    main()
