#!/usr/bin/env python3
"""Set each downloaded clip's cut from the words spoken in it, not from the captions' times.

    uv run --python 3.12 --with faster-whisper clips_words.py retime PLAN.json [ID ...]
                 [--manifest edit/media-manifest.json] [--workdir work/clips] [--language en]
                 [--model large-v3-turbo] [--lead 0.06] [--no-transcribe]
    python clips_words.py words PLAN.json ID [ID ...] [--workdir work/clips]
    python clips_words.py pin PLAN.json ID IN [OUT] [--note "why"] [--manifest ...]

A plan's "in" and "out" are read off captions, and caption times are off by up to a second and a half. So every
video that was fetched is transcribed on its own, word by word (a few seconds each), and the plan's "find"
words are looked for in what was really said.

retime  transcribes the clips with "find" that have not been read yet (the words are kept in WORKDIR/words.json),
        then for each of them puts the start of the window a little before the first of those words
        (--lead seconds) and writes "in_used", "out_used" and "heard" into the manifest. The window is as long
        as the plan says: "len" in a montage plan, "out" minus "in" in a b-roll plan. One line per clip:
            ok        the words were found; "moved" is how far the captions were off
            ok~       found, but not word for word (the transcriber or the plan spells something differently)
            LONG      the words take longer to say than the window is: the window is set and cuts them short
            MISSING   the words are not said in the seconds that were fetched; nothing is written
            OUTSIDE   the window runs past the file: fetch that id again with a wider --pad
            by eye    the item has no "find" (a clip shown for its picture): the plan's times are kept
            pinned    someone set it by hand; left alone
        The last line is RESULT with the ids a person has to look at. Exit code 1 when there are any.
        --no-transcribe works from words.json alone and needs no speech model (plain python).
words   prints what is said in a clip with each word's time in the source video, to choose a pin from.
pin     sets a window by hand, in the source's seconds (the times `words` prints), and marks it pinned so
        retime leaves it alone. OUT defaults to IN plus the window's length. Whoever pins says why in --note.

Language and model come from channel.json when one is found above the current folder (channel.language,
recording.transcribe.model); a clip in another language needs --language. The model is the one transcribe.py
uses, so it is already downloaded if a recording has been transcribed on this machine.
A phrase is compared as lower-case letters and digits only, so "entry-level" matches "entry -level" and
"$500 billion" matches "500 billion". Times in the manifest are seconds in the source video.
"""
import argparse
import difflib
import json
import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import clipkit  # noqa: E402


def load_words(workdir):
    path = os.path.join(workdir, "words.json")
    return (json.load(open(path, encoding="utf-8")) if os.path.exists(path) else {}), path


def transcribe(todo, workdir, store, store_path, language, model):
    """todo: [(id, file, covers)]. Adds {"covers", "words": [[word, start, end]]} (seconds in the file) to store."""
    try:
        import numpy as np
        from faster_whisper import WhisperModel
    except ImportError:
        clipkit.fail("the speech model is not here: run this as\n    uv run --python 3.12 --with faster-whisper "
                     "clips_words.py retime ...\nor give --no-transcribe to use the words already read")
    import wave
    whisper = WhisperModel(model, device="cpu", compute_type="int8")
    for i, path, covers in todo:
        wav = os.path.join(workdir, f"{i}.wav")
        words = []
        if clipkit.probe(path)["audio"]:
            clipkit.run(["ffmpeg", "-v", "error", "-y", "-i", path, "-map", "0:a:0", "-ac", "1", "-ar", "16000", wav])
            with wave.open(wav, "rb") as w:
                samples = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0
            os.remove(wav)
            segments, _ = whisper.transcribe(samples, language=language, word_timestamps=True, vad_filter=False,
                                             condition_on_previous_text=False, beam_size=5)
            words = [[x.word.strip(), round(x.start, 2), round(x.end, 2)] for s in segments for x in (s.words or [])]
        store[i] = dict(covers=covers, words=words)
        json.dump(store, open(store_path, "w", encoding="utf-8"), ensure_ascii=False)
        print(f"read     {i}: {len(words)} words", file=sys.stderr, flush=True)


def match(words, phrase, near):
    """Where `phrase` is said: (index of its first word, index of its last, how alike 0..1), or None.
    Both sides are reduced to letters and digits and compared run against run, so a word the transcriber split
    or joined still matches. Of equally good places the one nearest `near` (seconds in the file) wins."""
    want = "".join(clipkit.tokens(phrase))
    n = len(clipkit.tokens(phrase))
    if not want:
        return None
    flat = []  # (token, index of the word it came from)
    for k, (w, _, _) in enumerate(words):
        flat += [(t, k) for t in clipkit.tokens(w)]
    best = []
    for size in range(max(1, n - 2), n + 3):
        for at in range(len(flat) - size + 1):
            run = flat[at:at + size]
            score = difflib.SequenceMatcher(None, "".join(t for t, _ in run), want, autojunk=False).ratio()
            if score >= 0.82:
                best.append((score, run[0][1], run[-1][1]))
    if not best:
        return None
    top = max(b[0] for b in best)
    close = [b for b in best if b[0] >= top - 0.001]
    score, first, last = min(close, key=lambda b: abs(words[b[1]][1] - (near if near is not None else 0)))
    return first, last, score


def heard(words, start, end):
    return " ".join(w for w, a, b in words if a >= start - 0.05 and b <= end + 0.12)


def slot(item):
    if item.get("len") is not None:
        return float(item["len"])
    if item.get("in") is not None and item.get("out") is not None:
        return float(item["out"]) - float(item["in"])
    return None


def setup(a):
    plan, base, _ = clipkit.load_plan(a.plan, clipkit.default_media(a.plan))
    mpath = clipkit.manifest_path(a.plan, a.manifest)
    return plan, base, mpath, clipkit.load_manifest(mpath)


def retime(a):
    plan, base, mpath, manifest = setup(a)
    os.makedirs(a.workdir, exist_ok=True)
    store, store_path = load_words(a.workdir)
    items = [it for it in plan["items"] if it["kind"] == "video" and (not a.ids or it["id"] in a.ids)]
    ready = [it for it in items if not clipkit.usable(it, manifest.get(it["id"]), base)]
    todo = [(it["id"], clipkit.entry_file(manifest[it["id"]], base), manifest[it["id"]].get("file_covers"))
            for it in ready if it.get("find") and store.get(it["id"], {}).get("covers") != manifest[it["id"]].get("file_covers")]
    if todo and a.no_transcribe:
        clipkit.fail("not read yet: " + ", ".join(t[0] for t in todo) + " (run without --no-transcribe)")
    if todo:
        prof = clipkit.profile()
        transcribe(todo, a.workdir, store, store_path,
                   a.language or (prof.get("channel") or {}).get("language") or "en",
                   a.model or ((prof.get("recording") or {}).get("transcribe") or {}).get("model") or "large-v3-turbo")
    tally, look = dict(ok=0, eye=0, pinned=0), []
    for it in items:
        i, e = it["id"], manifest.get(it["id"])
        why = clipkit.usable(it, e, base)
        if why:
            if not it.get("held"):
                look.append(f"{i} (not fetched)")
            print(f"{i:8} skipped  {why}")
            continue
        t0 = float(e["file_covers"][0])
        words = [(w, s + t0, f + t0) for w, s, f in store.get(i, {}).get("words", [])]  # in the source's seconds
        length = slot(it)
        if e.get("pinned"):
            e["heard"] = heard(words, e["in_used"], e["out_used"])
            tally["pinned"] += 1
            print(f"{i:8} pinned   {e['in_used']:.2f}-{e['out_used']:.2f}   heard: {e['heard']}")
            continue
        if not it.get("find"):
            if it.get("in") is not None and not it.get("window"):
                e["in_used"], e["out_used"] = float(it["in"]), float(it["in"]) + (length or 0)
            tally["eye"] += 1
            print(f"{i:8} by eye   no \"find\": the plan's times are kept; look at the picture before it is built")
            continue
        if length is None:
            look.append(f"{i} (no length)")
            print(f"{i:8} NO LENGTH  the plan gives neither len nor in and out")
            continue
        m = match(words, it["find"], it.get("in"))
        if not m:
            look.append(f"{i} (missing)")
            print(f"{i:8} MISSING  \"{it['find']}\" is not said in {e['file_covers'][0]:.1f}-{e['file_covers'][1]:.1f} s of the source")
            continue
        first, last, score = m
        start = words[first][1] - a.lead
        if first and words[first - 1][2] > start:
            start = min(words[first][1], max(start, words[first - 1][2]))
        start = round(max(t0, start), 2)
        end = round(start + length, 2)
        says = words[last][2] - words[first][1]
        e.update(in_used=start, out_used=end, heard=heard(words, start, end), pinned=False)
        moved = f"moved {start - float(it['in']):+.2f}" if it.get("in") is not None else ""
        if end > e["file_covers"][1] + 0.05:
            look.append(f"{i} (outside)")
            print(f"{i:8} OUTSIDE  the window {start:.2f}-{end:.2f} runs past the file, which ends at {e['file_covers'][1]:.2f}: fetch it again with a wider --pad")
        elif says > length + 0.15:
            look.append(f"{i} (long)")
            print(f"{i:8} LONG     the words take {says:.1f} s to say, the window is {length:.1f} s   {start:.2f}-{end:.2f}   heard: {e['heard']}")
        else:
            tally["ok"] += 1
            print(f"{i:8} {'ok ' if score > 0.999 else 'ok~'}      {start:.2f}-{end:.2f}   {moved:12} heard: {e['heard']}")
    clipkit.save_manifest(mpath, manifest)
    print(f"RESULT   {tally['ok']} set from their words, {tally['eye']} by eye, {tally['pinned']} pinned, "
          + (f"{len(look)} for a person: {', '.join(look)}" if look else "none to look at"))
    return 1 if look else 0


def show_words(a):
    plan, base, mpath, manifest = setup(a)
    store, _ = load_words(a.workdir)
    for i in a.ids:
        if i not in store or i not in manifest:
            print(f"{i}: not read yet (retime reads it)")
            continue
        t0 = float(store[i]["covers"][0])
        e = manifest[i]
        used = f"   window now {e['in_used']:.2f}-{e['out_used']:.2f}" if e.get("in_used") is not None else ""
        print(f"{i}: the file holds {store[i]['covers'][0]:.2f}-{store[i]['covers'][1]:.2f} s of the source{used}")
        print("  " + " ".join(f"{w}[{s + t0:.2f}]" for w, s, f in store[i]["words"]))
    return 0


def pin(a):
    plan, base, mpath, manifest = setup(a)
    it = next((x for x in plan["items"] if x["id"] == a.id), None)
    if not it or a.id not in manifest:
        clipkit.fail(f"{a.id} is not in the plan and the manifest")
    e = manifest[a.id]
    out = a.out if a.out is not None else a.start + (slot(it) or 0)
    covers = e.get("file_covers") or [0, 0]
    if a.start < covers[0] - 0.01 or out > covers[1] + 0.05 or out <= a.start:
        clipkit.fail(f"{a.start}-{out} is not inside the file, which holds {covers[0]}-{covers[1]} s of the source")
    store, _ = load_words(a.workdir)
    t0 = float(covers[0])
    words = [(w, s + t0, f + t0) for w, s, f in store.get(a.id, {}).get("words", [])]
    e.update(in_used=round(a.start, 2), out_used=round(out, 2), pinned=True, heard=heard(words, a.start, out))
    if a.note:
        e["note"] = (e.get("note") + " " if e.get("note") else "") + a.note
    clipkit.save_manifest(mpath, manifest)
    print(f"{a.id:8} pinned   {e['in_used']:.2f}-{e['out_used']:.2f}   heard: {e['heard']}")
    return 0


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("retime"); p.add_argument("plan"); p.add_argument("ids", nargs="*")
    p.add_argument("--language"); p.add_argument("--model"); p.add_argument("--lead", type=float, default=0.06)
    p.add_argument("--no-transcribe", action="store_true"); p.set_defaults(fn=retime)
    q = sub.add_parser("words"); q.add_argument("plan"); q.add_argument("ids", nargs="+"); q.set_defaults(fn=show_words)
    r = sub.add_parser("pin"); r.add_argument("plan"); r.add_argument("id"); r.add_argument("start", type=float)
    r.add_argument("out", type=float, nargs="?"); r.add_argument("--note"); r.set_defaults(fn=pin)
    for x in (p, q, r):
        x.add_argument("--manifest"); x.add_argument("--workdir", default="work/clips")
    a = ap.parse_args()
    sys.exit(a.fn(a))


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes default to a narrower code page
    main()
