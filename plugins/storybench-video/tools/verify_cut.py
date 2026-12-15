#!/usr/bin/env python3
"""Check a rendered cut by ear, without ears: compare what was meant to be said with what is heard.

    verify_cut.py RESOLVED.json CUT_TRANSCRIPT.json

RESOLVED.json is what cutlist.py resolve wrote (the words each keep should contain).
CUT_TRANSCRIPT.json is transcribe.py run on the rendered cut's audio.

Whisper never transcribes the same audio identically twice, so differences in the middle of a keep are
almost always spelling noise (um/uh, "deep seek"/"deepseek"). Differences within three words of a cut
are the ones to look at: an extra word there means a neighbour leaked in, a missing or shortened word
means the cut clipped it. Those are printed as CUT lines; everything else is counted.

cutlist.py check runs this as its last step. It uses compare(), which returns the flagged differences
and the summary numbers instead of printing them.
"""
import difflib
import json
import re
import sys

FILLERS = {"um", "uh", "like", "so", "and", "yeah", "oh", "you", "know", "i"}


def norm(w):
    return re.sub(r"[^a-z0-9]", "", w.lower())


def compare(resolved, heard):
    """Compare what each keep should say with what the cut's transcript heard.

    Returns (diffs, stats). diffs is the flagged differences (those within three words of a cut), in
    order, each a dict: t (seconds into the cut), index (position in resolved["keeps"]), n, section,
    kind, meant, heard. stats holds meant and heard (word counts), ratio, flagged and noise."""
    exp, cuts = [], []
    for i, k in enumerate(resolved["keeps"]):
        cuts.append((len(exp), k["n"], k["section"], i))
        exp += [n for n in (norm(w) for w in k["text"].split()) if n]
    got = [(norm(w["word"]), w["start"]) for s in heard["segments"] for w in s["words"] if norm(w["word"])]
    g = [x[0] for x in got]
    sm = difflib.SequenceMatcher(None, exp, g, autojunk=False)
    noise = 0
    diffs = []
    for tag, i1, i2, j1, j2 in sm.get_opcodes():
        if tag == "equal":
            continue
        near = [c for c in cuts if abs(c[0] - i1) <= 3 or abs(c[0] - i2) <= 3]
        if not near:
            noise += 1
            continue
        t = got[min(j1, len(got) - 1)][1]
        e, h = " ".join(exp[i1:i2]), " ".join(g[j1:j2])
        kind = "leak?" if tag == "insert" else "clipped?" if tag == "delete" or len(h) < len(e) else "differs"
        if tag == "insert" and set(g[j1:j2]) <= FILLERS:
            kind = "leak? (filler)"
        diffs.append(dict(t=t, index=near[0][3], n=near[0][1], section=near[0][2], kind=kind, meant=e, heard=h))
    stats = dict(meant=len(exp), heard=len(g), ratio=sm.ratio(), flagged=len(diffs), noise=noise)
    return diffs, stats


def diff_line(d):
    t = d["t"]
    return (f"CUT at {int(t // 60):02d}:{t % 60:04.1f}  keep #{d['n']:02d} {d['section']:<14} {d['kind']:<15} "
            f"meant {d['meant']!r}  heard {d['heard']!r}")


def main():
    if len(sys.argv) != 3 or sys.argv[1] in ("-h", "--help"):
        print(__doc__.strip())
        sys.exit(0 if sys.argv[1:2] in (["-h"], ["--help"]) else 2)
    diffs, stats = compare(json.load(open(sys.argv[1], encoding="utf-8")), json.load(open(sys.argv[2], encoding="utf-8")))
    for d in diffs:
        print(diff_line(d))
    print(f"\n{stats['meant']} words meant, {stats['heard']} heard, match {stats['ratio']:.1%}; "
          f"{stats['flagged']} differences at cuts, {stats['noise']} elsewhere (transcription noise)")


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes default to a narrower code page
    main()
