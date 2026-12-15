#!/usr/bin/env python3
"""Turn a paper edit (phrases to keep) into exact cut points, and render them.

    cutlist.py resolve TRANSCRIPT.json EDIT.json RESOLVED.json [--audio AUDIO_16K.wav]
    cutlist.py render  RESOLVED.json SOURCE_VIDEO OUT.mp4 [--audio-track 0] [--workdir DIR]

    cutlist.py inspect TRANSCRIPT.json AUDIO_16K.wav SECONDS [SECONDS ...]

    cutlist.py check TRANSCRIPT.json EDIT.json SOURCE_VIDEO [--audio AUDIO_16K.wav] [--workdir work]
                     [--out work/cut.mp4] [--audio-track 0] [--language LANG] [--model MODEL] [--no-inspect]
    cutlist.py list  RESOLVED.json [--sections] [--text] [--words 8]

EDIT.json is a list of keeps, in output order:
    {"section": "Intro", "from": "first words kept", "to": "last words kept", "near": 21, "note": "..."}
    {"section": "Title", "insert": "path/to/title.mp4"}     a finished clip with sound, dropped in whole
`near` is the rough time in seconds of `from`; the match closest to it wins. `to` is the first match
that ends after `from`. Phrases are compared lowercase with punctuation removed, so they can be
copied straight out of transcript.txt.

resolve snaps each cut to the word timestamps (a little air either side, never into a neighbouring
word). Whisper's word times are only good to about a tenth of a second, so with --audio (the same WAV
that was transcribed) each cut is then moved to the nearest quiet instant next to the kept word, which
stops neighbouring words leaking in or word endings being clipped. It writes RESOLVED.json, including the exact words kept so the edit can be proof-read as text.
Word times can still be off by a few tenths around pauses. When verify_cut.py flags a cut, look at it
with inspect (it prints the words and the quiet gaps around a time) and pin the cut by adding
"start_at" or "end_at" (seconds in the source) to that keep.
render cuts each keep frame-accurately, puts a 15 ms audio fade on both sides of every cut, joins them
and normalises loudness.

check does the whole round in one call: resolve, render, take the cut's sound out, transcribe it and
compare it with what was meant (verify_cut.py). Give it --audio, or the cuts are not moved to the quiet
instants. It writes resolved.json, cut.mp4, cut.wav, verify/ and check.log into --workdir (default work).
Everything the stages print in full goes to check.log. The terminal gets a few lines: how many keeps and how
long, any keep that is "long", the cut, the match, then one CUT line per cut that looks wrong. For each of
those it also prints what inspect shows at the cut: the end of the keep before it and the start of the keep
itself (the first 8 cuts only; --no-inspect leaves them out). The last line is RESULT: clean, or how many
cuts to pin with start_at / end_at. If resolve has problems, check prints them and stops before rendering.
--language and --model go to the transcriber; without them they come from channel.json (the channel's
language and recording.transcribe.model) if one is found from the current folder, else the transcriber's
own defaults apply. A keep is "long" when its seconds per word is more than twice the median of all keeps
and it is at least 2.5 s longer than that median pace would need: it probably carries a pause, because a
word was timed early. Inserts are never flagged. Exit code: 0 clean, 1 some cuts flagged, 2 it stopped
(resolve problems, or a stage failed: the stage and the last lines of its error are printed).

list shows a resolved edit as short text. One line per keep: its time in the cut (m:ss), its section and its
first words (8, or what --words says). An insert shows as [insert] and the file name. --sections prints only
the first keep of each run of a section, with the length of that run. --text prints each keep's full
words under its time and section instead of the first few. The last line is the total length and the
number of keeps.

Paths inside EDIT.json (and inside overlay.py's and vertical.py's spec files) are relative to the video
folder: the folder above the spec when the spec is kept in the video's edit/ folder, else the spec's own folder.
"""
import argparse
import contextlib
import json
import os
import re
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))

LEAD, TAIL = 0.12, 0.22  # seconds of air kept before the first / after the last word


def norm(w):
    return re.sub(r"[^a-z0-9]", "", w.lower())


def flat_words(transcript):
    words = []
    for seg in transcript["segments"]:
        for w in seg["words"]:
            n = norm(w["word"])
            if n:
                words.append(dict(start=w["start"], end=w["end"], word=w["word"], n=n))
    return words


def find(words, phrase, after_index=0):
    """All start indexes >= after_index where phrase matches."""
    target = [norm(x) for x in phrase.split()]
    target = [t for t in target if t]
    hits = []
    for i in range(after_index, len(words) - len(target) + 1):
        if all(words[i + k]["n"] == target[k] for k in range(len(target))):
            hits.append((i, i + len(target) - 1))
    return hits


class Audio:
    """Short-window loudness lookups on a 16-bit mono WAV, standard library only."""

    def __init__(self, path):
        import array
        import wave
        with wave.open(path, "rb") as w:
            if w.getnchannels() != 1 or w.getsampwidth() != 2:
                sys.exit(f"{path}: need mono 16-bit WAV")
            self.sr = w.getframerate()
            self.samples = array.array("h")
            self.samples.frombytes(w.readframes(w.getnframes()))

    def energy(self, t, win=0.03):
        a = max(0, int((t - win / 2) * self.sr))
        chunk = self.samples[a:a + int(win * self.sr)]
        return sum(x * x for x in chunk) / max(len(chunk), 1)

    def threshold(self):
        """Energy below which a 30 ms window counts as quiet: midway (in dB) between the room and speech."""
        if not hasattr(self, "_thr"):
            step = int(0.25 * self.sr)
            e = sorted(self.energy(i / self.sr) for i in range(0, len(self.samples), step))
            self._thr = (max(e[len(e) // 10], 1.0) * e[len(e) * 9 // 10]) ** 0.5
        return self._thr

    def edge(self, start, limit, air):
        """Walk from `start` towards `limit` in 10 ms steps and stop at the first quiet instant, then take
        up to `air` seconds more of that quiet. If it never goes quiet, return the quietest instant passed."""
        step = 0.01 if limit >= start else -0.01
        thr, t, best, best_e = self.threshold(), start, start, float("inf")
        while (t - limit) * step <= 0:
            e = self.energy(t)
            if e < best_e:
                best, best_e = t, e
            if e < thr:
                stop = t + (air if step > 0 else -air)
                while (t + step - stop) * step <= 0 and (t + step - limit) * step <= 0 and self.energy(t + step) < thr:
                    t += step
                return t
            t += step
        return best


def cut_points(words, i0, i1, audio=None):
    """Where to cut so that words[i0..i1] are kept whole: (start, end) in seconds. Also used by vertical.py."""
    prev_end = words[i0 - 1]["end"] if i0 else 0.0
    next_start = words[i1 + 1]["start"] if i1 + 1 < len(words) else words[i1]["end"] + 1.0
    start = max(words[i0]["start"] - LEAD, (prev_end + words[i0]["start"]) / 2, 0.0)
    end = min(words[i1]["end"] + TAIL, (words[i1]["end"] + next_start) / 2)
    if audio:
        # trust the word times to a few hundredths; look for quiet between this word and its neighbour
        start = audio.edge(words[i0]["start"] + 0.04, max(prev_end - 0.03, words[i0]["start"] - 0.45, 0.0), LEAD)
        end = audio.edge(words[i1]["end"] - 0.04, min(next_start + 0.03, words[i1]["end"] + 0.45), TAIL)
    return start, end


def tc(t):
    return f"{int(t // 60):02d}:{t % 60:05.2f}"


def resolve_edit(transcript, edit_path, resolved_path, audio_path=None):
    """Resolve the paper edit and write RESOLVED.json. Returns (keeps, total seconds, problems); prints nothing."""
    words = flat_words(json.load(open(transcript, encoding="utf-8")))
    edit = json.load(open(edit_path, encoding="utf-8"))
    audio = Audio(audio_path) if audio_path else None
    out, problems, total, last_word = [], [], 0.0, -2
    base = spec_base(edit_path)
    for n, k in enumerate(edit, 1):
        if "insert" in k:  # a finished clip (title card, sting) dropped into the cut as it is
            path = os.path.normpath(os.path.join(base, k["insert"]))
            dur = float(subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                                                 "-of", "csv=p=0", path]))
            out.append(dict(n=n, section=k["section"], start=0.0, end=round(dur, 3), seconds=round(dur, 2),
                            out_start=round(total, 2), note=k.get("note", ""), visual=k.get("visual", ""),
                            text="", insert=path))
            total += dur
            continue
        starts = find(words, k["from"])
        if not starts:
            problems.append(f"#{n} from not found: {k['from']!r}")
            continue
        i0, _ = min(starts, key=lambda h: abs(words[h[0]]["start"] - k.get("near", 0)))
        if abs(words[i0]["start"] - k.get("near", words[i0]["start"])) > 20:
            problems.append(f"#{n} from matched {tc(words[i0]['start'])}, far from near={k.get('near')}")
        ends = find(words, k["to"], i0)
        if not ends:
            problems.append(f"#{n} to not found after from: {k['to']!r}")
            continue
        i1 = ends[0][1]
        prev_end = words[i0 - 1]["end"] if i0 else 0.0
        start, end = cut_points(words, i0, i1, audio)
        start, end = k.get("start_at", start), k.get("end_at", end)  # hand-set cut points win
        if out and "insert" not in out[-1] and i0 == last_word + 1 and "start_at" not in k:
            # carries straight on from the previous keep: no cut if the words run together, and never overlap
            start = out[-1]["end"] if words[i0]["start"] - prev_end < 0.6 else max(start, out[-1]["end"])
        last_word = i1
        if out and "insert" not in out[-1] and start < out[-1]["end"] - 0.01:
            # keeps listed in source order must not overlap; out-of-order keeps (re-used lines) are fine
            if start > out[-1]["start"]:
                problems.append(f"#{n} overlaps the previous keep")
        text = " ".join(w["word"] for w in words[i0:i1 + 1])
        out.append(dict(n=n, section=k["section"], start=round(start, 3), end=round(end, 3),
                        seconds=round(end - start, 2), out_start=round(total, 2),
                        note=k.get("note", ""), visual=k.get("visual", ""), text=text))
        total += end - start
    json.dump(dict(total_seconds=round(total, 1), keeps=out), open(resolved_path, "w", encoding="utf-8"), indent=1)
    return out, total, problems


def print_table(out, total):
    for k in out:
        what = f"[insert] {os.path.basename(k['insert'])}" if "insert" in k else f"{k['text'][:46]} … {k['text'][-40:]}"
        print(f"#{k['n']:02d} {k['section']:<14} {tc(k['start'])}-{tc(k['end'])} {k['seconds']:6.1f}s  {what}")
    sections = {}
    for k in out:
        sections[k["section"]] = sections.get(k["section"], 0) + k["seconds"]
    print("\n" + "  ".join(f"{s} {tc(v)}" for s, v in sections.items()))
    print(f"TOTAL {tc(total)} from {len(out)} keeps")


def resolve(a):
    out, total, problems = resolve_edit(a.transcript, a.edit, a.resolved, a.audio)
    print_table(out, total)
    for p in problems:
        print("PROBLEM:", p, file=sys.stderr)
    return 1 if problems else 0


def inspect_lines(words, audio, t, pad=1.2):
    """What inspect prints for one time, as a list of lines. Without audio only the words are shown."""
    lo, hi = t - pad, t + pad
    lines = [f"around {t:.2f} ({tc(t)})",
             "  words: " + " ".join(f"{w['word']}@{w['start']:.2f}-{w['end']:.2f}" for w in words if lo <= w["start"] <= hi)]
    if audio is None:
        return lines
    thr = audio.threshold()
    runs, cur, x = [], None, lo
    while x < hi:
        quiet = audio.energy(x) < thr
        if quiet and cur is None:
            cur = x
        if not quiet and cur is not None:
            runs.append((cur, x)); cur = None
        x += 0.01
    if cur is not None:
        runs.append((cur, hi))
    lines.append("  quiet: " + (" ".join(f"{a0:.2f}-{b0:.2f}" for a0, b0 in runs if b0 - a0 >= 0.05) or "none"))
    return lines


def inspect(a):
    """Show the words Whisper placed around a time, and where the audio is actually quiet."""
    words = flat_words(json.load(open(a.transcript, encoding="utf-8")))
    audio = Audio(a.audio)
    for t in a.times:
        print("\n".join(inspect_lines(words, audio, t, a.pad)))
    return 0


class Log:
    """The check.log file: what the stages print in full. Safe to write to from several threads."""

    def __init__(self, path):
        self.path, self.lock = path, threading.Lock()
        self.f = open(path, "w", encoding="utf-8")

    def write(self, text):
        with self.lock:
            self.f.write(text)
            self.f.flush()
        return len(text)

    def flush(self):
        pass


class StageError(Exception):
    """A program a stage ran failed; the message is the last lines of what it said."""


def tail(text, n=5):
    lines = [x.strip() for x in re.split(r"[\r\n]+", text) if x.strip()]
    return "\n".join(lines[-n:]) or "(no output)"


def sh(cmd, log=None):
    """Run a program. With a log its output goes there and a failure raises StageError; without one it runs as before."""
    if log is None:
        subprocess.run(cmd, check=True)
        return
    p = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8")
    log.write(f"$ {' '.join(cmd)}\n{p.stdout}{p.stderr}\n")
    if p.returncode:
        raise StageError(f"{os.path.basename(cmd[0])} exited {p.returncode}: {tail(p.stderr or p.stdout)}")


def concat_input(work, paths):
    """The rendered parts sit beside the list, so FFmpeg only needs their generated names."""
    lst = os.path.join(work, "concat.txt")
    with open(lst, "w", encoding="ascii", newline="\n") as f:
        for path in paths:
            f.write(f"file {os.path.basename(path)}\n")
    return ["-f", "concat", "-safe", "1", "-i", lst]


def render_cut(resolved, source, out, audio_track=0, workdir=None, log=None):
    keeps = json.load(open(resolved, encoding="utf-8"))["keeps"]
    work = workdir or os.path.join(os.path.dirname(os.path.abspath(out)), "segments")
    os.makedirs(work, exist_ok=True)

    def one(k):
        dur = k["end"] - k["start"]
        path = os.path.join(work, f"seg-{k['n']:03d}.mkv")
        fade = f"afade=t=in:d=0.015,afade=t=out:st={max(dur - 0.015, 0):.3f}:d=0.015"
        src, track = (k["insert"], 0) if "insert" in k else (source, audio_track)
        cmd = ["ffmpeg", "-v", "error", "-y", "-ss", f"{k['start']:.3f}", "-i", src, "-t", f"{dur:.3f}",
               "-map", "0:v:0", "-map", f"0:a:{track}", "-vf", "fps=30,scale=1920:1080,format=yuv420p",
               "-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-g", "60",
               "-af", fade, "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2", path]
        sh(cmd, log)
        return path

    with ThreadPoolExecutor(max_workers=4) as ex:
        paths = list(ex.map(one, keeps))
    sh(["ffmpeg", "-v", "error", "-y", *concat_input(work, paths),
        "-c:v", "copy", "-af", "loudnorm=I=-16:TP=-1.5:LRA=11", "-c:a", "aac", "-b:a", "192k",
        "-ar", "48000", "-movflags", "+faststart", out], log)


def render(a):
    render_cut(a.resolved, a.source, a.out, a.audio_track, a.workdir)
    print(a.out)
    return 0


def mmss(t):
    t = int(round(t))
    return f"{t // 60}:{t % 60:02d}"


def long_keeps(keeps):
    """Keeps whose length is out of line with their word count, as (keep, words, seconds, median pace).

    The pace is seconds per word. A keep is long when its pace is more than twice the median pace of all
    keeps that have words, and it is at least 2.5 s longer than the median pace would need for its words.
    Such a keep probably carries a pause, because a word was timed early. Inserts are never flagged."""
    paced = [(k, len(k["text"].split())) for k in keeps if "insert" not in k and k["text"].split()]
    if not paced:
        return []
    pace = sorted(k["seconds"] / n for k, n in paced)
    median = pace[len(pace) // 2] if len(pace) % 2 else (pace[len(pace) // 2 - 1] + pace[len(pace) // 2]) / 2
    return [(k, n, k["seconds"], median) for k, n in paced
            if k["seconds"] / n > 2 * median and k["seconds"] - n * median >= 2.5]


def profile_settings():
    """(language, model) from the channel.json found from the current folder, else (None, None)."""
    try:
        import channel
        path = channel.find(os.getcwd())
        ch = json.load(open(path, encoding="utf-8")) if path else {}
    except Exception:
        return None, None
    return (ch.get("channel") or {}).get("language"), ((ch.get("recording") or {}).get("transcribe") or {}).get("model")


def probe_duration(path):
    return float(subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                                          "-of", "csv=p=0", path], text=True, encoding="utf-8"))


def inspect_boundary(keeps, i, words, audio):
    """Lines of what inspect shows at the cut in front of keeps[i]: the end of the keep before and the start of keeps[i]."""
    spots = []
    if keeps[i].get("insert") and i + 1 < len(keeps):
        i += 1  # an insert has no source times: look at where the next keep starts instead
    if i > 0 and "insert" not in keeps[i - 1]:
        spots.append((f"end of #{keeps[i - 1]['n']:02d}:", keeps[i - 1]["end"]))
    if "insert" not in keeps[i]:
        spots.append((f"start of #{keeps[i]['n']:02d}:", keeps[i]["start"]))
    lines = []
    for label, t in spots:
        got = inspect_lines(words, audio, t)
        lines += [f"    {label} {got[0]}"] + [f"    {x}" for x in got[1:]]
    return lines


def check(a):
    """Resolve, render, transcribe the cut and verify it; print a short answer. Returns the exit code."""
    import verify_cut
    work = a.workdir
    os.makedirs(work, exist_ok=True)
    out_path = a.out or os.path.join(work, "cut.mp4")
    log = Log(os.path.join(work, "check.log"))
    resolved_path = os.path.join(work, "resolved.json")
    stage = "resolve"

    def stopped(what):
        print(f"FAILED    {stage}: {what}\n    (full output in {log.path})")
        print(f"RESULT    stopped at {stage}")
        return 2

    try:
        log.write("== resolve ==\n")
        with contextlib.redirect_stdout(log), contextlib.redirect_stderr(log):
            keeps, total, problems = resolve_edit(a.transcript, a.edit, resolved_path, a.audio)
            print_table(keeps, total)
        for p in problems:
            log.write(f"PROBLEM: {p}\n")
        note = "" if a.audio else "   (no --audio: cuts not moved to quiet instants)"
        if problems:
            print(f"resolve   {len(problems)} problem{'s' * (len(problems) != 1)}, {len(keeps)} keeps resolved{note}")
            print("\n".join(f"    {p}" for p in problems))
            print("RESULT    not rendered: fix the paper edit for the problems above, then run check again")
            return 2
        print(f"resolve   {len(keeps)} keeps, {mmss(total)} total{note}")
        for k, n, secs, median in long_keeps(keeps):
            print(f"long      #{k['n']:02d} {k['section']:<14} {secs:.1f}s for {n} words: may carry a pause")

        stage = "render"
        log.write("== render ==\n")
        render_cut(resolved_path, a.source, out_path, a.audio_track, os.path.join(work, "segments"), log)
        print(f"render    {out_path}  {mmss(probe_duration(out_path))}")

        stage = "extract audio"
        log.write("== extract audio ==\n")
        cut_wav = os.path.join(work, "cut.wav")
        sh(["ffmpeg", "-v", "error", "-y", "-i", out_path, "-vn", "-map", "0:a:0", "-ac", "1", "-ar", "16000", cut_wav], log)

        stage = "transcribe"
        log.write("== transcribe ==\n")
        language, model = profile_settings()
        language, model = a.language or language, a.model or model
        cmd = ["uv", "run", "--python", "3.12", "--with", "faster-whisper", os.path.join(HERE, "transcribe.py"),
               cut_wav, os.path.join(work, "verify")]
        cmd += (["--language", language] if language else []) + (["--model", model] if model else [])
        sh(cmd, log)

        stage = "verify"
        log.write("== verify ==\n")
        diffs, st = verify_cut.compare(json.load(open(resolved_path, encoding="utf-8")),
                                       json.load(open(os.path.join(work, "verify", "transcript.json"), encoding="utf-8")))
        for d in diffs:
            log.write(verify_cut.diff_line(d) + "\n")
        print(f"verify    {st['meant']} words meant, {st['heard']} heard, match {st['ratio']:.1%}; "
              f"{st['flagged']} difference{'s' * (st['flagged'] != 1)} at cuts, {st['noise']} elsewhere")

        stage = "inspect"
        words = audio = None
        done = []  # keeps whose cut has been inspected
        flagged = sorted({d["index"] for d in diffs})
        for d in diffs:
            print(verify_cut.diff_line(d))
            if a.no_inspect or d["index"] in done or len(done) >= 8:
                continue
            if words is None:
                words = flat_words(json.load(open(a.transcript, encoding="utf-8")))
                audio = Audio(a.audio) if a.audio else None
            done.append(d["index"])
            print("\n".join(inspect_boundary(keeps, d["index"], words, audio)))
        if not a.no_inspect and len(flagged) > len(done):
            print(f"    (inspected the first {len(done)} of {len(flagged)} flagged cuts; "
                  f"run cutlist.py inspect for the others)")
        if not diffs:
            print("RESULT    clean")
            return 0
        print(f"RESULT    {len(flagged)} cut{'s' * (len(flagged) != 1)} to pin "
              f"(start_at / end_at in {os.path.basename(a.edit)}), then run check again")
        return 1
    except (StageError, subprocess.CalledProcessError, OSError, ValueError, KeyError, SystemExit) as e:
        what = tail(str(e.code) if isinstance(e, SystemExit) else str(e))
        log.write(f"FAILED {stage}: {what}\n")
        return stopped(what.replace("\n", "\n    "))


def list_cut(a):
    """Print a resolved edit as short text: one line per keep, or sections only, or full words."""
    data = json.load(open(a.resolved, encoding="utf-8"))
    keeps = data["keeps"]
    width = max((len(k["section"]) for k in keeps), default=0)
    run_of, run = {}, None  # the first keep of each run of a section -> that run's total seconds
    for i, k in enumerate(keeps):
        if i and keeps[i - 1]["section"] == k["section"]:
            run_of[run] += k["seconds"]
        else:
            run = i
            run_of[run] = k["seconds"]
    for i, k in enumerate(keeps):
        if a.sections and i not in run_of:
            continue
        head = f"{mmss(k['out_start'])}  {k['section']:<{width}}"
        if a.sections:
            head += f"  {mmss(run_of[i])}"
        if "insert" in k:
            print(f"{head}  [insert] {os.path.basename(k['insert'])}")
        elif a.text:
            print(head.rstrip())
            print(f"    {k['text']}")
        else:
            words = k["text"].split()
            print(f"{head}  {' '.join(words[:a.words])}{'…' if len(words) > a.words else ''}")
    total = data.get("total_seconds", sum(k["seconds"] for k in keeps))
    print(f"total {mmss(total)}, {len(keeps)} keeps")
    return 0


def spec_base(path):
    """The folder that paths inside a spec file are relative to: the video folder. Specs live in the video's
    edit/ folder (the video folder is then one up) or, in older projects, in the video folder itself."""
    d = os.path.dirname(os.path.abspath(path))
    return os.path.dirname(d) if os.path.basename(d) == "edit" else d


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("resolve")
    r.add_argument("transcript"); r.add_argument("edit"); r.add_argument("resolved")
    r.add_argument("--audio", help="the WAV that was transcribed; refines cuts to the quietest instant")
    r.set_defaults(fn=resolve)
    i = sub.add_parser("inspect")
    i.add_argument("transcript"); i.add_argument("audio"); i.add_argument("times", type=float, nargs="+")
    i.add_argument("--pad", type=float, default=1.2)
    i.set_defaults(fn=inspect)
    d = sub.add_parser("render")
    d.add_argument("resolved"); d.add_argument("source"); d.add_argument("out")
    d.add_argument("--audio-track", type=int, default=0)
    d.add_argument("--workdir")
    d.set_defaults(fn=render)
    c = sub.add_parser("check")
    c.add_argument("transcript"); c.add_argument("edit"); c.add_argument("source")
    c.add_argument("--audio", help="the WAV that was transcribed; refines cuts to the quietest instant")
    c.add_argument("--workdir", default="work"); c.add_argument("--out")
    c.add_argument("--audio-track", type=int, default=0)
    c.add_argument("--language"); c.add_argument("--model")
    c.add_argument("--no-inspect", action="store_true", help="do not print inspect lines for flagged cuts")
    c.set_defaults(fn=check)
    l = sub.add_parser("list")
    l.add_argument("resolved")
    l.add_argument("--sections", action="store_true", help="only the first keep of each run of a section, with its length")
    l.add_argument("--text", action="store_true", help="each keep's full words under its time and section")
    l.add_argument("--words", type=int, default=8, help="words shown per keep (default 8)")
    l.set_defaults(fn=list_cut)
    a = ap.parse_args()
    sys.exit(a.fn(a))


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes default to a narrower code page
    main()
