#!/usr/bin/env python3
"""Lay b-roll clips over a rendered cut, keeping the commentary audio (and optionally the facecam).

    overlay.py RESOLVED.json CUT.mp4 OVERLAYS.json OUT.mp4

OVERLAYS.json is a list. Times are in the ORIGINAL recording, because that is what the transcript and
paper edit use; they are converted to positions in the cut through RESOLVED.json.
    {"clip": "assets/timelapses/opus.mp4",
     "from": 832.9, "to": 841.9,        # cover this stretch of the original commentary
     "section": "Opus",                 # optional: only look in this section (needed when a line is used twice)
     "keep": 18,                        # optional: or pin to one keep by its number
     "align": "end",                    # "end": clip finishes as the overlay ends; "start"; or seconds in
     "facecam": true,                   # put the facecam corner back on top (the --facecam box), or
                                        # "W:H:X:Y" for this overlay's own box (the corner moved mid-recording)
     "alpha": true,                     # the clip has transparency (a chapter card from title_card.py --overlay)
     "sound": "brand/audio/accent.wav", "sound_gain": 0.5}   # mix a short sound in as the overlay starts
A top-level facecam box comes from --facecam W:H:X:Y (pixels in the cut's frame).
Clip and sound paths are relative to the video folder (see cutlist.py). A list of where each overlay landed
in the cut is written as OUT.overlays.json, next to OVERLAYS.json when that is in the video's edit/ folder,
else next to OUT.
"""
import argparse
import json
import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cutlist  # noqa: E402


def out_time(keeps, t, n=None, section=None):
    for k in keeps:
        if "insert" in k and section != k["section"]:
            continue  # an inserted clip has its own clock; only match it when asked for by section
        if ((n is None or k["n"] == n) and (section is None or k["section"] == section)
                and k["start"] - 0.5 <= t <= k["end"] + 0.5):
            return k["out_start"] + min(max(t, k["start"]), k["end"]) - k["start"]
    sys.exit(f"source time {t} (keep {n}, section {section}) is not in the cut")


def clip_seconds(path):
    return float(subprocess.check_output(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", path]))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("resolved"); ap.add_argument("cut"); ap.add_argument("overlays"); ap.add_argument("out")
    ap.add_argument("--facecam", help="W:H:X:Y of the facecam corner in the cut")
    ap.add_argument("--crf", default="19")
    a = ap.parse_args()
    resolved = json.load(open(a.resolved, encoding="utf-8"))
    # out_start in RESOLVED.json is rounded; recompute exactly
    t = 0.0
    for k in resolved["keeps"]:
        k["out_start"] = t
        t += k["end"] - k["start"]
    overlays = json.load(open(a.overlays, encoding="utf-8"))
    base = cutlist.spec_base(a.overlays)
    for o in overlays:
        for key in ("clip", "sound"):
            if o.get(key):
                o[key] = os.path.normpath(os.path.join(base, o[key]))
    inputs, chains, last, face_windows, report, sounds = ["-i", a.cut], [], "base", [], [], []
    boxes = sorted({o["facecam"] for o in overlays if isinstance(o.get("facecam"), str)})
    if any(o.get("facecam") is True for o in overlays) and not a.facecam:
        sys.exit("an overlay has facecam: true but no --facecam box was given")
    if a.facecam:
        boxes = sorted(set(boxes) | {a.facecam})
    chains.append(f"[0:v]split={len(boxes) + 1}[base]" + "".join(f"[fcsrc{j}]" for j in range(len(boxes)))
                  if boxes else "[0:v]null[base]")
    for i, o in enumerate(overlays, 1):
        t0 = out_time(resolved["keeps"], o["from"], o.get("keep"), o.get("section"))
        t1 = out_time(resolved["keeps"], o["to"], o.get("keep_to", o.get("keep")), o.get("section"))
        dur = t1 - t0
        if dur <= 0:
            sys.exit(f"overlay {i}: ends before it starts in the cut")
        length = clip_seconds(o["clip"])
        align = o.get("align", "end")
        offset = max(0.0, length - dur) if align == "end" else 0.0 if align == "start" else float(align)
        inputs += ["-i", o["clip"]]
        fmt = "rgba" if o.get("alpha") else "yuv420p"
        chains.append(f"[{i}:v]trim=start={offset:.3f}:duration={dur:.3f},setpts=PTS-STARTPTS+{t0:.3f}/TB,"
                      f"scale=1920:1080,format={fmt}[c{i}]")
        chains.append(f"[{last}][c{i}]overlay=enable='between(t,{t0:.3f},{t1:.3f})':eof_action=pass:format=auto[v{i}]")
        if o.get("sound"):
            sounds.append((o["sound"], t0, float(o.get("sound_gain", 1.0))))
        last = f"v{i}"
        if o.get("facecam"):
            box = o["facecam"] if isinstance(o["facecam"], str) else a.facecam
            face_windows.append((box, f"between(t,{t0:.3f},{t1:.3f})"))
        report.append(dict(clip=os.path.relpath(o["clip"], base), out_from=round(t0, 2), out_to=round(t1, 2), seconds=round(dur, 2)))
    for j, box in enumerate(boxes):
        windows = [win for b, win in face_windows if b == box]
        if not windows:
            chains.append(f"[fcsrc{j}]nullsink")
            continue
        w, h, x, y = box.split(":")
        chains.append(f"[fcsrc{j}]crop={w}:{h}:{x}:{y}[face{j}]")
        chains.append(f"[{last}][face{j}]overlay={x}:{y}:enable='{'+'.join(windows)}'[vf{j}]")
        last = f"vf{j}"
    chains.append(f"[{last}]format=yuv420p[final]")
    audio = ["-map", "0:a", "-c:a", "copy"]
    if sounds:  # mix short sounds in at their overlay's start; the commentary keeps its level
        n_in, mix = len(overlays) + 1, ["[0:a]"]
        for j, (path, at, gain) in enumerate(sounds):
            inputs += ["-i", path]
            chains.append(f"[{n_in + j}:a]aresample=48000,aformat=channel_layouts=stereo,volume={gain},"
                          f"adelay={int(at * 1000)}:all=1[s{j}]")
            mix.append(f"[s{j}]")
        chains.append(f"{''.join(mix)}amix=inputs={len(mix)}:normalize=0:duration=first[aout]")
        audio = ["-map", "[aout]", "-c:a", "aac", "-b:a", "192k"]
    cmd = ["ffmpeg", "-v", "error", "-y", *inputs, "-filter_complex", ";".join(chains), "-map", "[final]",
           *audio, "-c:v", "libx264", "-preset", "veryfast", "-crf", a.crf, "-movflags", "+faststart", a.out]
    subprocess.run(cmd, check=True)
    for r in report:
        print(f"{int(r['out_from'] // 60):02d}:{r['out_from'] % 60:05.2f}  {r['seconds']:5.2f}s  {r['clip']}")
    spec_dir = os.path.dirname(os.path.abspath(a.overlays))
    where = spec_dir if os.path.basename(spec_dir) == "edit" else os.path.dirname(os.path.abspath(a.out))
    json.dump(report, open(os.path.join(where, os.path.basename(a.out) + ".overlays.json"), "w", encoding="utf-8"), indent=1)


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes default to a narrower code page
    main()
