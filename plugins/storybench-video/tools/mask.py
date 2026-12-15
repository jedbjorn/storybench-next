#!/usr/bin/env python3
"""Make the working copy of a recording with personal details blurred. Cut everything from the copy.

    mask.py SOURCE BOXES.json OUT.mp4 [--audio-track 0] [--sigma 28] [--crf 15]

BOXES.json is a list; each box is blurred only between its times (seconds in SOURCE, pixels in its frame):
    {"from": 740.4, "to": 987.6, "x": 546, "y": 88, "w": 182, "h": 30, "what": "Amazon header: delivery town"}
Blurring the source once, before any cutting, means a restored line or a re-used clip cannot bring a
detail back. Afterwards prove it with screen_text.py (read, then find): the pattern must be found in SOURCE
and not in OUT. `screen_text.py boxes` writes BOXES.json from what it finds.
Start a box a little early and end it a little late; where the detail scrolls, make the box as tall as
its travel. Only the chosen audio track is kept.
"""
import sys
import argparse
import json
import subprocess


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("source"); ap.add_argument("boxes"); ap.add_argument("out")
    ap.add_argument("--audio-track", type=int, default=0)
    ap.add_argument("--sigma", type=float, default=28)
    ap.add_argument("--crf", default="15")
    a = ap.parse_args()
    boxes = json.load(open(a.boxes, encoding="utf-8"))
    chain, last = [f"[0:v]split={len(boxes) + 1}[base]" + "".join(f"[s{i}]" for i in range(len(boxes)))], "base"
    for i, b in enumerate(boxes):
        # blur in RGB: on a box under about 32 px tall the half-size colour planes of yuv420 are too small for
        # the blur and it leaves bright green streaks
        chain.append(f"[s{i}]crop={b['w']}:{b['h']}:{b['x']}:{b['y']},format=gbrp,gblur=sigma={a.sigma}[b{i}]")
        chain.append(f"[{last}][b{i}]overlay={b['x']}:{b['y']}:enable='between(t,{b['from']},{b['to']})'[v{i}]")
        last = f"v{i}"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", a.source, "-filter_complex", ";".join(chain),
                    "-map", f"[{last}]", "-map", f"0:a:{a.audio_track}", "-c:v", "libx264", "-preset", "fast",
                    "-crf", a.crf, "-g", "60", "-c:a", "copy", "-movflags", "+faststart", a.out], check=True)
    print(a.out, f"({len(boxes)} boxes)")


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes default to a narrower code page
    main()
