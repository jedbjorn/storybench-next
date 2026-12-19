#!/usr/bin/env python3
"""Make the working copy of a recording with personal details blurred. Cut everything from the copy.

    mask.py SOURCE BOXES.json OUT.mp4 [--audio-track 0] [--sigma 28] [--crf 18]

BOXES.json is a list; each box is blurred only between its times (seconds in SOURCE, pixels in its frame):
    {"from": 740.4, "to": 987.6, "x": 546, "y": 88, "w": 182, "h": 30, "what": "Amazon header: delivery town"}
Blurring the source once, before any cutting, means a restored line or a re-used clip cannot bring a
detail back. Afterwards prove it with screen_text.py (read, then find): the pattern must be found in SOURCE
and not in OUT. `screen_text.py boxes` writes BOXES.json from what it finds.
Start a box a little early and end it a little late; where the detail scrolls, make the box as tall as
its travel.

The copy is the master once the cut is approved: Storybench can then offer to delete the original
recording. So it keeps every audio track (the chosen one first, so `0:a:0` stays the voice) and uses a
long keyframe interval, which keeps screen recordings at or below the original's size. OUT.json beside
the copy records which recording it came from; keep it with the copy.
"""
import sys
import os
import argparse
import json
import subprocess


def probe(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration:stream=codec_type",
                          "-of", "json", path], check=True, capture_output=True, text=True).stdout
    info = json.loads(out)
    audio = sum(1 for s in info.get("streams", []) if s.get("codec_type") == "audio")
    return float(info["format"]["duration"]), audio


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("source"); ap.add_argument("boxes"); ap.add_argument("out")
    ap.add_argument("--audio-track", type=int, default=0)
    ap.add_argument("--sigma", type=float, default=28)
    ap.add_argument("--crf", default="18")
    a = ap.parse_args()
    boxes = json.load(open(a.boxes, encoding="utf-8"))
    duration, tracks = probe(a.source)
    if tracks and not 0 <= a.audio_track < tracks:
        sys.exit(f"--audio-track {a.audio_track}: the recording has {tracks} audio track(s)")
    chain, last = [f"[0:v]split={len(boxes) + 1}[base]" + "".join(f"[s{i}]" for i in range(len(boxes)))], "base"
    for i, b in enumerate(boxes):
        # blur in RGB: on a box under about 32 px tall the half-size colour planes of yuv420 are too small for
        # the blur and it leaves bright green streaks
        chain.append(f"[s{i}]crop={b['w']}:{b['h']}:{b['x']}:{b['y']},format=gbrp,gblur=sigma={a.sigma}[b{i}]")
        chain.append(f"[{last}][b{i}]overlay={b['x']}:{b['y']}:enable='between(t,{b['from']},{b['to']})'[v{i}]")
        last = f"v{i}"
    audio = []
    for t in ([a.audio_track] + [t for t in range(tracks) if t != a.audio_track]) if tracks else []:
        audio += ["-map", f"0:a:{t}"]
    # Write beside the target and rename, so an interrupted encode never looks like a finished copy.
    stem, ext = os.path.splitext(a.out)
    part = stem + ".part" + ext
    seal = a.out + ".json"
    if os.path.exists(seal):
        os.remove(seal)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", a.source, "-filter_complex", ";".join(chain),
                    "-map", f"[{last}]", *audio, "-c:v", "libx264", "-preset", "medium",
                    "-crf", a.crf, "-g", "300", "-c:a", "copy", "-movflags", "+faststart", part], check=True)
    made, kept = probe(part)
    if abs(made - duration) > 1 or kept != tracks:
        os.remove(part)
        sys.exit(f"masked copy is {made:.1f}s with {kept} audio track(s); the recording is {duration:.1f}s with {tracks}")
    os.replace(part, a.out)
    st = os.stat(a.source)
    with open(seal, "w", encoding="utf-8") as f:
        json.dump({"tool": "mask.py", "version": 2, "source": os.path.basename(a.source), "bytes": st.st_size,
                   "duration": round(duration, 3), "audioTracks": tracks, "voiceTrack": a.audio_track,
                   "boxes": len(boxes), "masked": os.path.basename(a.out),
                   "maskedBytes": os.path.getsize(a.out)}, f, indent=2)
        f.write("\n")
    print(a.out, f"({len(boxes)} boxes, {tracks} audio track(s))")


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes default to a narrower code page
    main()
