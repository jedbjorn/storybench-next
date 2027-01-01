#!/usr/bin/env python3
"""Check a shot list before anything is rendered: no gaps, no missing files, no source that runs out, and every
drop on its frame.

    shotlist.py check SHOTS.json [SHOTS.json ...]

It reads the files with ffprobe and builds nothing. It prints one line per beat (when it starts, how long it is,
how many shots, their average length: that is where the acceleration should show), a PROBLEM line for everything
that would break the build, and a RESULT line per list. Exit code: 0 clean, 1 problems, 2 a list cannot be read.

THE SHOT LIST (edit/main.shots.json, and edit/reel.shots.json for the vertical reel; written by the director).
Every time is a whole frame at the list's fps, counted from 0. An out point is the first frame not shown.
    {"size": [1920, 1080], "fps": 30,
     "frames": 5400,                            the length of the film
     "music": [                                 the music edit, in order. Silence between two entries is fine
       {"file": "assets/music/lead.wav",
        "t_in": 90, "t_out": 5400,              where it plays in the film
        "src_in": 12.5}],                       seconds into the track at t_in
     "drops": [                                 the moments the film is built around
       {"frame": 1800, "shot": "s031",          the shot that starts on the drop
        "music_at": 69.5}],                     optional: the hit in the track, in seconds. Must play on that frame
     "shots": [
       {"id": "s001", "beat": "The quiet open",
        "t_in": 0, "t_out": 96,
        "kind": "clip",                         clip, still, graphic or black
        "file": "assets/a.mp4",                 clip and still. A graphic may name its data or artwork
        "src_in": 300, "src_out": 396,          clip only: frames at the list's fps (seconds = frame / fps)
        "speed": 1,                             clip only, optional: 2 plays twice as fast
        "audio": "bite",                        bite (speech), clip (its other sound), music, or silence
        "voice": {"file": "assets/b.mp4", "src_in": 90},      optional: the bite comes from another recording and
                                                runs under this picture
        "framing": "centre the face, slow push in",
        "text": "One winter left.",             what is on screen, word for word
        "graphic": "...",                       graphic only: layout, motion and timing, ready to build
        "transition_out": "cut",
        "sfx": [{"file": "assets/sfx/hit.wav", "at": 0}],     "at" counts from the shot's first frame
        "rights": "own",                        own, licensed or third-party
        "credit": "...",                        licensed and third-party: the line for the description
        "fallback": {"kind": "graphic", "graphic": "..."},    third-party only: what replaces the shot if it has
                                                to go. A clip or still names its file (and src_in, src_out)
        "purpose": "The doubt, before we know its cause."}]}
framing, text, transition_out and any other field are for the builder and are not checked. Paths are relative
to the video folder, as in every spec (see cutlist.py).
"""
import json
import math
import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cutlist  # noqa: E402

KINDS = ("clip", "still", "graphic", "black")
SOUND = ("bite", "clip", "music", "silence")
RIGHTS = ("own", "licensed", "third-party")


def whole(x):
    return type(x) is int


def number(x):
    return type(x) in (int, float) and math.isfinite(x)


def filled(x):
    return isinstance(x, str) and bool(x.strip())


def probe(path):
    """Seconds of picture and of sound in a file (None without that stream), or None when it cannot be read."""
    p = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration:stream=codec_type,width,duration",
                        "-of", "json", path], capture_output=True, text=True, encoding="utf-8")
    if p.returncode:
        return None
    j = json.loads(p.stdout or "{}")
    found = {}
    for s in j.get("streams", []):
        if s.get("codec_type") == "video" and not s.get("width"):   # a picture ffprobe knows only by its name
            return None
        for d in (s.get("duration"), j.get("format", {}).get("duration"), 0):   # not every format times its streams
            try:
                found.setdefault(s.get("codec_type"), float(d))
            except (TypeError, ValueError):
                continue
            break
    return dict(video=found.get("video"), audio=found.get("audio"))


class Checker:
    def __init__(self, data, base):
        self.data, self.base = data, base
        self.fps = data["fps"]
        self.problems, self.probed = [], {}

    def bad(self, where, what):
        self.problems.append(f"{where}: {what}")

    def entries(self, where, x):
        """The objects in an optional list."""
        if x is not None and not (isinstance(x, list) and all(isinstance(e, dict) for e in x)):
            self.bad(where, "must be a list of objects")
            return []
        return x or []

    def media(self, where, name):
        """What ffprobe says about a file, or None after noting why it cannot be used."""
        if not filled(name):
            return self.bad(where, "names no file")
        path = os.path.normpath(os.path.join(self.base, name))
        if path not in self.probed:
            self.probed[path] = probe(path) if os.path.isfile(path) else "missing"
        found = self.probed[path]
        if found == "missing":
            return self.bad(where, f"missing file {name}")
        if not found:
            return self.bad(where, f"{name} cannot be read")
        return found

    def sound(self, where, name):
        found = self.media(where, name)
        if found and found["audio"] is None:
            return self.bad(where, f"{name} has no sound")
        return found

    def picture(self, where, shot, length):
        """A shot's own source, or its fallback's."""
        kind = shot.get("kind")
        if kind == "graphic":
            if not filled(shot.get("graphic")):
                self.bad(where, "a graphic needs its layout, motion and timing in \"graphic\"")
            if shot.get("file") and not os.path.isfile(os.path.join(self.base, str(shot["file"]))):
                self.bad(where, f"missing file {shot['file']}")
        if kind not in ("clip", "still"):
            return
        found = self.media(where, shot.get("file"))
        if found and found["video"] is None:
            found = self.bad(where, f"{shot['file']} has no picture")
        if kind == "still":
            return
        a, b, speed = shot.get("src_in"), shot.get("src_out"), shot.get("speed", 1)
        if not (whole(a) and whole(b) and 0 <= a < b):
            return self.bad(where, "src_in and src_out must be whole frames, in order")
        if not (number(speed) and speed > 0):
            return self.bad(where, "speed must be a number above 0")
        if length and abs((b - a) - length * speed) >= max(1, speed):
            self.bad(where, f"takes {b - a} source frames for {length} on screen at speed {speed:g}")
        if found:
            self.runs_out(where, shot["file"], b, found["video"])
        if found and shot.get("audio") in ("bite", "clip") and not shot.get("voice") and found["audio"] is None:
            self.bad(where, f"{shot['file']} has no sound")

    def runs_out(self, where, name, last, seconds):
        if last > seconds * self.fps + 0.5:
            self.bad(where, f"runs to source frame {last:.0f}, and {name} ends at {seconds * self.fps:.0f}")

    def voice(self, where, voice, length):
        if not isinstance(voice, dict) or not whole(voice.get("src_in")) or voice["src_in"] < 0:
            return self.bad(where, "needs a file and src_in as a whole frame")
        found = self.sound(where, voice.get("file"))
        if found and length:
            self.runs_out(where, voice["file"], voice["src_in"] + length, found["audio"])

    def shots(self):
        at, seen, beats = 0, {}, []
        for k, shot in enumerate(self.data["shots"], 1):
            if not isinstance(shot, dict):
                self.bad(f"shot {k}", "must be an object")
                continue
            where = str(shot.get("id") or f"shot {k}")
            if not filled(shot.get("id")):
                self.bad(where, "needs an id")
            elif where in seen:
                self.bad(where, "id is used twice")
            a, b = shot.get("t_in"), shot.get("t_out")
            length = b - a if whole(a) and whole(b) and 0 <= a < b else None
            if length is None:
                self.bad(where, "t_in and t_out must be whole frames, in order")
            else:
                if a != at:
                    self.bad(where, f"starts at {a}, {'a gap' if a > at else 'an overlap'} of {abs(a - at)} frames")
                at = b
                beat = str(shot.get("beat") or "")
                if not beats or beats[-1][0] != beat:
                    beats.append([beat, a, b, 0])
                beats[-1][2:] = b, beats[-1][3] + 1
            seen.setdefault(where, a)
            for key in ("beat", "purpose"):
                if not filled(shot.get(key)):
                    self.bad(where, f"needs a {key}")
            for key, allowed in (("kind", KINDS), ("audio", SOUND), ("rights", RIGHTS)):
                if shot.get(key) not in allowed:
                    self.bad(where, f"{key} must be {', '.join(allowed[:-1])} or {allowed[-1]}")
            if shot.get("voice"):
                self.voice(where + " voice", shot["voice"], length)
            elif shot.get("audio") in ("bite", "clip") and shot.get("kind") != "clip":
                self.bad(where, f"{shot['audio']} sound needs a clip or a voice")
            self.picture(where, shot, length)
            if shot.get("rights") in ("licensed", "third-party") and not filled(shot.get("credit")):
                self.bad(where, "needs a credit")
            if shot.get("rights") == "third-party":
                spare = shot.get("fallback")
                if not isinstance(spare, dict) or spare.get("kind") not in KINDS:
                    self.bad(where, "third-party needs a fallback with a kind")
                else:
                    self.picture(where + " fallback", spare, length)
            for fx in self.entries(where + " sfx", shot.get("sfx")):
                self.sound(where + " sfx", fx.get("file"))
                if not whole(fx.get("at", 0)) or whole(a) and not 0 <= a + fx.get("at", 0) < self.data["frames"]:
                    self.bad(where + " sfx", "at must be a whole frame inside the film")
        if at != self.data["frames"]:
            self.bad("film", f"shots end at {at}, and the film is {self.data['frames']} frames")
        return seen, beats

    def music(self):
        end, played = 0, []
        for k, m in enumerate(self.entries("music", self.data.get("music")), 1):
            where = f"music {k}"
            a, b, src = m.get("t_in"), m.get("t_out"), m.get("src_in")
            found = self.sound(where, m.get("file"))
            if not (whole(a) and whole(b) and 0 <= a < b <= self.data["frames"] and number(src) and src >= 0):
                self.bad(where, "needs t_in and t_out inside the film and src_in in seconds")
                continue
            if a < end:
                self.bad(where, f"starts at {a}, before the music ahead of it ends")
            end = b
            if found:
                self.runs_out(where, m["file"], src * self.fps + b - a, found["audio"])
            played.append((a, b, src))
        return played

    def drops(self, starts, played):
        for k, d in enumerate(self.entries("drops", self.data.get("drops")), 1):
            where, frame = f"drop {k}", d.get("frame")
            if not filled(d.get("shot")) or d["shot"] not in starts:
                self.bad(where, f"no shot {d.get('shot')}")
            elif starts[d["shot"]] != frame:
                self.bad(where, f"is on frame {frame}, and {d['shot']} starts at {starts[d['shot']]}")
            if d.get("music_at") is None:
                continue
            hits = [a + (d["music_at"] - src) * self.fps for a, b, src in played
                    if whole(frame) and a <= frame < b] if number(d["music_at"]) else []
            if not hits:
                self.bad(where, "music_at needs seconds in a track that plays on that frame")
            elif abs(hits[0] - frame) > 0.5:
                self.bad(where, f"is on frame {frame}, and the music hits at {hits[0]:.1f}")


def clock(frames, fps):
    s = frames / fps
    return f"{int(s // 60)}:{s % 60:04.1f}"


def check(path):
    """True when the list is clean."""
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError) as err:
        print(f"{path}: cannot be read ({err})")
        sys.exit(2)
    if not (isinstance(data, dict) and isinstance(data.get("shots"), list) and data["shots"]
            and number(data.get("fps")) and data["fps"] > 0 and whole(data.get("frames")) and data["frames"] > 0):
        print(f"{path}: needs fps, frames and a list of shots")
        sys.exit(2)
    c = Checker(data, cutlist.spec_base(path))
    starts, beats = c.shots()
    c.drops(starts, c.music())
    for beat, a, b, n in beats:
        print(f"{clock(a, c.fps):>7}  {(b - a) / c.fps:6.1f} s  {n:3d} shots  {(b - a) / n / c.fps:5.2f} s each  {beat}")
    for p in c.problems:
        print(f"PROBLEM  {p}")
    print(f"RESULT: {os.path.basename(path)}: {len(data['shots'])} shots, {clock(data['frames'], c.fps)}, "
          + (f"{len(c.problems)} problems" if c.problems else "clean"))
    return not c.problems


def main():
    if sys.argv[1:2] in (["-h"], ["--help"]):
        print(__doc__.strip())
        return
    if len(sys.argv) < 3 or sys.argv[1] != "check":
        print(__doc__.strip())
        sys.exit(2)
    clean = [check(path) for path in sys.argv[2:]]
    sys.exit(0 if all(clean) else 1)


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes default to a narrower code page
    main()
