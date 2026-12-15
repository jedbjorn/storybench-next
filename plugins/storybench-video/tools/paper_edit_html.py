#!/usr/bin/env python3
"""Write the paper edit as one HTML page: what is kept, what is cut and why, and what needs a decision.

    paper_edit_html.py TRANSCRIPT.json RESOLVED.json NOTES.json OUT.html [--overlays CUT.mp4.overlays.json]

NOTES.json:
    {"title": "...", "source": "commentary-raw.mp4", "output": "rough-cut-v1.mp4",
     "summary": ["sentence", ...],
     "decisions": [{"q": "question", "detail": "context", "default": "what the cut does now"}],
     "facts": [{"at": 1029, "said": "...", "data": "...", "status": "cut" | "in the cut"}],
     "cuts": [{"near": 100, "why": "reason this stretch is out"}],      # matched to the gap containing `near`
     "ignore_sections": ["Cold open"]}                                # re-used lines, not part of the gap maths
"""
import sys
import argparse
import html
import json


def tc(t):
    return f"{int(t // 60)}:{int(t % 60):02d}"


def esc(s):
    return html.escape(str(s))


CSS = """
:root{--bg:#f6f7f9;--panel:#fff;--ink:#1a1d21;--muted:#5d6673;--line:#dfe3e8;--keep:#1c6b3a;--keep-bg:#e9f5ee;
--cut:#9a3324;--cut-bg:#fbeeeb;--ask:#6b4e00;--ask-bg:#fff3cd;--accent:#1f5fbf}
@media (prefers-color-scheme:dark){:root{--bg:#14171a;--panel:#1c2024;--ink:#e8eaed;--muted:#9aa3ad;--line:#30363d;
--keep:#8fcf9f;--keep-bg:#16281d;--cut:#f0a193;--cut-bg:#2d1a16;--ask:#ffd76a;--ask-bg:#3d3210;--accent:#7fb0ff}}
*{box-sizing:border-box}body{margin:0;font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
background:var(--bg);color:var(--ink)}main{max-width:980px;margin:0 auto;padding:32px 24px 80px}
h1{font-size:1.7em;margin:0 0 4px}h2{font-size:1.25em;margin:38px 0 10px;padding-top:14px;border-top:1px solid var(--line)}
h3{font-size:1.05em;margin:26px 0 8px}.meta{color:var(--muted);margin:0 0 18px}
table{border-collapse:collapse;width:100%;font-size:.92em}th,td{border-bottom:1px solid var(--line);padding:6px 10px;
text-align:left;vertical-align:top}th{color:var(--muted);font-weight:600}td.n,th.n{text-align:right;white-space:nowrap;
font-variant-numeric:tabular-nums}
.keep,.cut,.ask{border-radius:6px;padding:10px 14px;margin:8px 0}
.keep{background:var(--keep-bg);border-left:4px solid var(--keep)}
.cut{background:var(--cut-bg);border-left:4px solid var(--cut)}
.ask{background:var(--ask-bg);border-left:4px solid var(--ask)}
.tag{font-size:.8em;font-weight:650;letter-spacing:.02em;margin-right:8px;white-space:nowrap}
.keep .tag{color:var(--keep)}.cut .tag{color:var(--cut)}.ask .tag{color:var(--ask)}
.t{font-variant-numeric:tabular-nums;color:var(--muted);font-size:.85em;white-space:nowrap}
.words{margin:6px 0 0}.note{color:var(--muted);font-size:.9em;margin:6px 0 0}
details summary{cursor:pointer}details .words{color:var(--muted)}
ul{padding-left:1.2em}li{margin:5px 0}a{color:var(--accent)}
nav a{margin-right:14px;white-space:nowrap}
"""


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("transcript"); ap.add_argument("resolved"); ap.add_argument("notes"); ap.add_argument("out")
    ap.add_argument("--overlays")
    a = ap.parse_args()
    words = [w for s in json.load(open(a.transcript, encoding="utf-8"))["segments"] for w in s["words"]]
    source_len = json.load(open(a.transcript, encoding="utf-8"))["duration"]
    res = json.load(open(a.resolved, encoding="utf-8"))
    notes = json.load(open(a.notes, encoding="utf-8"))
    overlays = json.load(open(a.overlays, encoding="utf-8")) if a.overlays else []
    ignore = set(notes.get("ignore_sections", []))
    keeps = res["keeps"]
    t = 0.0
    for k in keeps:
        k["out"] = t
        t += k["end"] - k["start"]
    total = t

    def said(lo, hi):
        return " ".join(w["word"] for w in words if lo <= (w["start"] + w["end"]) / 2 < hi)

    # gaps between keeps, in source order
    main_keeps = sorted((k for k in keeps if k["section"] not in ignore and "insert" not in k),
                        key=lambda k: k["start"])
    gaps, pos = [], 0.0
    for k in main_keeps:
        if k["start"] - pos > 0.05:
            gaps.append(dict(start=pos, end=k["start"], before=k["n"]))
        pos = max(pos, k["end"])
    if source_len - pos > 0.05:
        gaps.append(dict(start=pos, end=source_len, before=None))
    for g in gaps:
        g["text"] = said(g["start"], g["end"])
        g["why"] = "; ".join(c["why"] for c in notes.get("cuts", []) if g["start"] <= c["near"] < g["end"])
    gap_before = {g["before"]: g for g in gaps}

    h = [f"<!doctype html><html lang='en'><head><meta charset='utf-8'><meta name='viewport' "
         f"content='width=device-width,initial-scale=1'><title>{esc(notes['title'])}</title><style>{CSS}</style></head><body><main>"]
    h.append(f"<h1>{esc(notes['title'])}</h1>")
    kept_main = sum(k["end"] - k["start"] for k in main_keeps)
    covered, pos = 0.0, 0.0
    for k in main_keeps:
        covered += max(0.0, k["end"] - max(k["start"], pos))
        pos = max(pos, k["end"])
    h.append(f"<p class='meta'>{esc(notes['source'])} is {tc(source_len)}. The cut runs {tc(total)} "
             f"({len(keeps)} pieces). {tc(source_len - covered)} of the recording is left out.</p>")
    h.append("<nav><a href='#decisions'>Your calls</a><a href='#order'>Running order</a><a href='#broll'>Overlays</a>"
             "<a href='#facts'>Number checks</a><a href='#edit'>The edit, line by line</a></nav>")
    for s in notes.get("summary", []):
        h.append(f"<p>{esc(s)}</p>")

    h.append("<h2 id='decisions'>Your calls</h2>")
    for d in notes.get("decisions", []):
        h.append(f"<div class='ask'><span class='tag'>YOUR CALL</span><b>{esc(d['q'])}</b>"
                 f"<p class='note'>{esc(d['detail'])}</p><p class='note'><b>In this cut:</b> {esc(d['default'])}</p></div>")

    h.append("<h2 id='order'>Running order</h2><table><tr><th>Section</th><th class='n'>Starts</th>"
             "<th class='n'>Length</th><th>On screen</th></tr>")
    sections = []
    for k in keeps:
        if sections and sections[-1]["name"] == k["section"]:
            sections[-1]["len"] += k["end"] - k["start"]
            if k["visual"] and k["visual"] not in sections[-1]["visual"]:
                sections[-1]["visual"].append(k["visual"])
        else:
            sections.append(dict(name=k["section"], out=k["out"], len=k["end"] - k["start"],
                                 visual=[k["visual"]] if k["visual"] else []))
    for s in sections:
        h.append(f"<tr><td><a href='#s-{esc(s['name']).replace(' ', '-')}-{int(s['out'])}'>{esc(s['name'])}</a></td>"
                 f"<td class='n'>{tc(s['out'])}</td><td class='n'>{tc(s['len'])}</td>"
                 f"<td>{esc('; '.join(s['visual']))}</td></tr>")
    h.append("</table>")

    if overlays:
        h.append("<h2 id='broll'>Clips and cards laid over the commentary</h2><p class='meta'>Your voice carries on underneath; "
                 "the facecam stays in its corner where noted.</p><table><tr><th class='n'>At</th><th class='n'>Length</th>"
                 "<th>Clip</th></tr>")
        for o in overlays:
            h.append(f"<tr><td class='n'>{tc(o['out_from'])}</td><td class='n'>{o['seconds']:.1f}s</td>"
                     f"<td>{esc(o['clip'].split('/')[-1])}</td></tr>")
        h.append("</table>")

    if notes.get("facts"):
        h.append("<h2 id='facts'>Number checks</h2><p class='meta'>Places where what was said differs from the stats "
                 "report or the logs.</p><table><tr><th class='n'>Source</th><th>Said</th><th>Data</th><th>Status</th></tr>")
        for f in notes["facts"]:
            h.append(f"<tr><td class='n'>{tc(f['at'])}</td><td>{esc(f['said'])}</td><td>{esc(f['data'])}</td>"
                     f"<td>{esc(f['status'])}</td></tr>")
        h.append("</table>")

    h.append("<h2 id='edit'>The edit, line by line</h2><p class='meta'>Green is in the cut, red is out. Times on the left "
             "are positions in the cut; times in brackets are positions in the original recording.</p>")
    current = None
    for k in keeps:
        if k["section"] != current:
            current = k["section"]
            h.append(f"<h3 id='s-{esc(current).replace(' ', '-')}-{int(k['out'])}'>{esc(current)}</h3>")
        if "insert" in k:
            h.append(f"<div class='ask'><span class='tag'>INSERT {k['end'] - k['start']:.1f}s</span>"
                     f"<span class='t'>{tc(k['out'])}</span> <span class='t'>· {esc(k['visual'])}</span>"
                     + (f"<p class='note'>{esc(k['note'])}</p>" if k["note"] else "") + "</div>")
            continue
        g = gap_before.get(k["n"]) if k["section"] not in ignore else None
        if g and g["end"] - g["start"] >= 1.5:
            h.append(f"<div class='cut'><details><summary><span class='tag'>CUT {g['end'] - g['start']:.0f}s</span>"
                     f"<span class='t'>[{tc(g['start'])}–{tc(g['end'])}]</span> {esc(g['why'] or 'pause or false start')}"
                     f"</summary><p class='words'>{esc(g['text'])}</p></details></div>")
        h.append(f"<div class='keep'><span class='tag'>KEEP {k['end'] - k['start']:.0f}s</span>"
                 f"<span class='t'>{tc(k['out'])} &nbsp;[{tc(k['start'])}–{tc(k['end'])}]</span>"
                 + (f" <span class='t'>· {esc(k['visual'])}</span>" if k["visual"] else "")
                 + f"<p class='words'>{esc(k['text'])}</p>"
                 + (f"<p class='note'>{esc(k['note'])}</p>" if k["note"] else "") + "</div>")
    g = gap_before.get(None)
    if g and g["end"] - g["start"] >= 1.5:
        h.append(f"<div class='cut'><span class='tag'>CUT {g['end'] - g['start']:.0f}s</span>end of recording</div>")
    h.append("</main></body></html>")
    open(a.out, "w", encoding="utf-8").write("\n".join(h))
    print(a.out, f"{len(keeps)} keeps, {len(gaps)} gaps, cut runs {tc(total)}")


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes default to a narrower code page
    main()
