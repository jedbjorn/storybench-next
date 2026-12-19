#!/usr/bin/env python3
"""Make the working copy of a recording with personal details blurred. Cut everything from the copy.

    mask.py SOURCE BOXES.json OUT.mp4 [--audio-track 0] [--sigma 28] [--crf 18]
    mask.py seal SOURCE OUT.mp4 [--reencode] [--crf 18]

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
the copy records which recording it came from and that the copy is complete; keep it with the copy.

`seal` upgrades a copy made by an earlier mask.py, which kept only the voice track: it finds that track
in SOURCE, adds the other audio tracks back unchanged (audio is never blurred) and writes OUT.json.
--reencode also re-encodes the video at the current settings, which shrinks older copies a lot.
Scan and audit the copy again afterwards: the masked scan and audit must be newer than the copy.
"""
import sys
import os
import argparse
import json
import subprocess


def probe(path):
    out = subprocess.run(["ffprobe", "-v", "error", "-show_entries",
                          "format=duration:stream=codec_type,duration", "-of", "json", path],
                         check=True, capture_output=True, text=True).stdout
    info = json.loads(out)
    streams = info.get("streams", [])
    audio = sum(1 for s in streams if s.get("codec_type") == "audio")
    try:
        duration = float(info["format"]["duration"])
    except (KeyError, TypeError, ValueError):
        # Some containers report N/A for the format; fall back to the longest stream.
        durations = [float(s["duration"]) for s in streams if s.get("duration") not in (None, "N/A")]
        if not durations:
            sys.exit(f"{path}: ffprobe reports no duration")
        duration = max(durations)
    return duration, audio


def track_digest(path, index):
    # Audio is copied, never re-encoded, so identical packets prove the same track.
    return subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-map", f"0:a:{index}", "-c", "copy",
                           "-f", "md5", "-"], check=True, capture_output=True, text=True).stdout.strip()


def video_args(crf):
    return ["-c:v", "libx264", "-preset", "medium", "-crf", str(crf), "-g", "300"]


def publish(cmd, source, out, voice, boxes, duration, tracks):
    """Encode to a part file, check it, then replace OUT and its seal. A failure leaves OUT as it was."""
    stem, ext = os.path.splitext(out)
    part, seal = stem + ".part" + ext, out + ".json"
    try:
        subprocess.run(cmd + ["-c:a", "copy", "-movflags", "+faststart", part], check=True)
        made, kept = probe(part)
        if abs(made - duration) > 1 or kept != tracks:
            sys.exit(f"masked copy is {made:.1f}s with {kept} audio track(s); "
                     f"the recording is {duration:.1f}s with {tracks}")
        record = {"tool": "mask.py", "version": 2, "source": os.path.basename(source),
                  "bytes": os.path.getsize(source), "duration": round(duration, 3), "audioTracks": tracks,
                  "voiceTrack": voice, "boxes": boxes, "masked": os.path.basename(out),
                  "maskedBytes": os.path.getsize(part)}
        with open(seal + ".part", "w", encoding="utf-8") as f:
            json.dump(record, f, indent=2)
            f.write("\n")
        # The old seal goes only once the new copy is ready to take its place.
        if os.path.exists(seal):
            os.remove(seal)
        os.replace(part, out)
        os.replace(seal + ".part", seal)
    finally:
        for leftover in (part, seal + ".part"):
            if os.path.exists(leftover):
                os.remove(leftover)


def mask(argv):
    ap = argparse.ArgumentParser()
    ap.add_argument("source"); ap.add_argument("boxes"); ap.add_argument("out")
    ap.add_argument("--audio-track", type=int, default=0)
    ap.add_argument("--sigma", type=float, default=28)
    ap.add_argument("--crf", default="18")
    a = ap.parse_args(argv)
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
    cmd = ["ffmpeg", "-v", "error", "-y", "-i", a.source, "-filter_complex", ";".join(chain),
           "-map", f"[{last}]", *audio, *video_args(a.crf)]
    publish(cmd, a.source, a.out, a.audio_track if tracks else None, len(boxes), duration, tracks)
    print(a.out, f"({len(boxes)} boxes, {tracks} audio track(s))")


def seal(argv):
    ap = argparse.ArgumentParser(prog="mask.py seal")
    ap.add_argument("source"); ap.add_argument("out")
    ap.add_argument("--reencode", action="store_true")
    ap.add_argument("--crf", default="18")
    a = ap.parse_args(argv)
    duration, tracks = probe(a.source)
    made, kept = probe(a.out)
    if abs(made - duration) > 1:
        sys.exit(f"{a.out} is {made:.1f}s; {a.source} is {duration:.1f}s: not a copy of this recording")
    source_digests = [track_digest(a.source, t) for t in range(tracks)]
    out_digests = [track_digest(a.out, t) for t in range(kept)]
    if any(d not in source_digests for d in out_digests) or (tracks and not kept):
        sys.exit(f"the audio in {a.out} does not match {a.source}")
    voice = source_digests.index(out_digests[0]) if kept else None
    order = [voice] + [t for t in range(tracks) if t != voice] if tracks else []
    if kept == tracks and out_digests == [source_digests[t] for t in order] and not a.reencode:
        sealed = True  # already complete: only the seal is missing
    else:
        sealed = False
    boxes = None
    for name in ("mask-boxes.json", "boxes.json"):
        candidate = os.path.join(os.path.dirname(a.out) or ".", name)
        if os.path.exists(candidate):
            try:
                boxes = len(json.load(open(candidate, encoding="utf-8")))
            except (ValueError, TypeError):
                pass
            break
    if sealed:
        # Nothing to re-encode: write the seal without touching the copy.
        record = {"tool": "mask.py", "version": 2, "source": os.path.basename(a.source),
                  "bytes": os.path.getsize(a.source), "duration": round(duration, 3), "audioTracks": tracks,
                  "voiceTrack": voice, "boxes": boxes, "masked": os.path.basename(a.out),
                  "maskedBytes": os.path.getsize(a.out)}
        with open(a.out + ".json.part", "w", encoding="utf-8") as f:
            json.dump(record, f, indent=2)
            f.write("\n")
        os.replace(a.out + ".json.part", a.out + ".json")
        print(a.out, f"sealed ({tracks} audio track(s))")
        return
    # Video from the masked copy, the voice from the masked copy, the other tracks from the recording.
    cmd = ["ffmpeg", "-v", "error", "-y", "-i", a.out, "-i", a.source, "-map", "0:v:0"]
    if kept:
        cmd += ["-map", "0:a:0"]
    for t in order[1:]:
        cmd += ["-map", f"1:a:{t}"]
    cmd += video_args(a.crf) if a.reencode else ["-c:v", "copy"]
    publish(cmd, a.source, a.out, voice, boxes, duration, tracks)
    print(a.out, f"upgraded ({tracks} audio track(s){', re-encoded' if a.reencode else ''}). "
                 "Scan and audit it again before Storybench can offer the original.")


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes default to a narrower code page
    if len(sys.argv) > 1 and sys.argv[1] == "seal":
        seal(sys.argv[2:])
    else:
        mask(sys.argv[1:])
