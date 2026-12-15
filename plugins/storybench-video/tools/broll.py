#!/usr/bin/env python3
"""Turn fetched clips and page screenshots into b-roll that lies over the presenter's own words, and list it
for overlay.py.

    broll.py build PLAN.json BRAND.json [ID ...] [--manifest edit/media-manifest.json] [--clips DIR]
                   [--workdir work/broll] [--overlays edit/overlays.json]
    broll.py check PLAN.json [--overlays edit/overlays.json] [--resolved work/resolved.json] [--clips DIR]

build  makes one 1920x1080 30 fps clip per item, without sound (the presenter keeps talking), and writes the
       items into the overlays file:
         a video   the seconds the manifest says (set by clips_words.py), whole picture on the backing colour
                   ("fit": "fill" crops it to fill the frame instead), with its label as a lower third
         a still   "show": "tight" (default) the picture, such as a headline cropped to its words, on the
                   backing colour with a slow push-in and the label as a lower third; "full" the picture fills
                   the frame; "pip" a card at the side of the frame with the label under it, as a transparent
                   .mov, so the presenter stays in the picture
       Clips go to --clips (default the plan's "clips", else ../../assets/broll); parts are made in --workdir.
       The overlays file keeps everything that is not b-roll (cards, callouts) and gets the b-roll items first,
       so that a callout listed after them shows on top. Items built earlier and not named now stay as they
       are; an item that left the plan or is held leaves the file.
check  proves the placement before the render. One line per problem:
         MISSING / SHORT   the clip is not built, or is shorter than the stretch it has to cover
         NOT IN CUT        its "from" or "to" is not in the cut (needs --resolved; the same rule as overlay.py)
         AVOID             it covers a moment the plan lists under "avoid"
         OVER              it shares time with a card or a callout from the overlays file, or with another
                           b-roll item ("with" on the item accepts one on purpose)
       The last line is RESULT clean, or how many to fix. Exit code 0 or 1.

THE PLAN (edit/broll-plan.json; written by the design tier). The fields every item shares (id, kind, source, in,
out, find, by, alt, file, selector ...) are at the top of clips_fetch.py. B-roll adds:
    {"media": "../../assets/broll/src",       where the downloads are; nothing else lives there
     "clips": "../../assets/broll",           where the built clips go
     "facecam": true,                         for every item unless it says otherwise: true puts the camera corner
                                              back on top (overlay.py's --facecam box), "W:H:X:Y" names the box
                                              (the corner changed size in this recording), false leaves it covered
     "backing": "brand" | "page" | "#101014", what a picture sits on: the brand's background colour, the picture's
                                              own corner colour (a white page stays white), or a colour
     "avoid": [{"at": 1907.4, "why": "the next slide arrives"},        moments no b-roll may cover, in seconds
               {"from": 1879, "to": 1903, "why": "points at the screen"}],     of the recording
     "items": [
       {"id": "b01", "kind": "still",
        "section": "Part one",                as in overlays.json: needed when the line is used twice
        "from": 1942.6, "to": 1953.1,         the stretch of the recording it lies over, in seconds
        "said": "what is being said under it",          for people: the check by ear
        "label": "Example outage" | ["Example outage", "19 Jul 2024"],   the words on it: a title, or a title
                                              and facts. No "label": no words
        "show": "tight" | "full" | "pip",     stills
        "crop": [x0, y0, x1, y1],             stills: keep this part of the picture, in its own pixels
        "pip": {"side": "right", "width": 640},
        "fit": "pad" | "fill",                videos
        "facecam": "407:229:1513:851",        this item's own, instead of the plan's
        "with": "callout-date",               a card or callout (part of its file name) it is meant to share time with
        ...}]}
"at" in "avoid" covers a second either side. Times are in the recording, as in overlays.json and the paper edit.
An item with "held" is left out. Anything else in the plan ("not_confirmed", "what", "why", notes) is for people.
Needs ffmpeg, rsvg-convert, fc-match and Pillow; labels are drawn by lower_third.py from the brand file.
"""
import argparse
import html
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import clipkit  # noqa: E402
import kit  # noqa: E402

W, H, FPS = clipkit.W, clipkit.H, clipkit.FPS
ENC = ["-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "17", "-pix_fmt", "yuv420p", "-r", str(FPS)]


def label_parts(label):
    """(title, eyebrow, facts) from a string, a list or {"title", "eyebrow", "stats"}."""
    if isinstance(label, dict):
        return str(label.get("title", "")), str(label.get("eyebrow", "")), [str(s) for s in label.get("stats", [])]
    if isinstance(label, list):
        return str(label[0]), "", [str(s) for s in label[1:]]
    return str(label), "", []


def lower_third(item, brand_path, work):
    png = os.path.join(work, f"{item['id']}-label.png")
    title, eyebrow, facts = label_parts(item["label"])
    cmd = [sys.executable, os.path.join(HERE, "lower_third.py"), brand_path, png, "--title", title, "--no-mark"]
    if eyebrow:
        cmd += ["--eyebrow", eyebrow]
    for fact in facts:
        cmd += ["--stat", fact]
    clipkit.run(cmd)
    return png


def labelled(chain_in, seconds, has_label):
    """Lay input 1 (the lower third, looped) over [chain_in], fading in and out."""
    if not has_label:
        return f"[{chain_in}]format=yuv420p[v]"
    return (f"[1:v]format=rgba,fade=in:st=0.4:d=0.4:alpha=1,fade=out:st={max(seconds - 0.8, 0.5):.2f}:d=0.4:alpha=1[lt];"
            f"[{chain_in}][lt]overlay=0:0:format=auto,format=yuv420p[v]")


def backing_of(plan, brand, still):
    b = plan.get("backing", "brand")
    if b == "page":
        return "page" if still else brand.c["background"]
    return brand.c["background"] if b == "brand" else b


def render_video(item, entry, src, plan, brand, brand_path, work, out):
    start, end = clipkit.window(item, entry)
    seconds = end - start
    if seconds <= 0:
        clipkit.fail(f"{item['id']}: no length (in {start}, out {end})")
    lab = bool(item.get("label"))
    inputs = ["-ss", f"{clipkit.local(entry, start):.3f}", "-t", f"{seconds:.3f}", "-i", src]
    if lab:
        inputs += ["-loop", "1", "-framerate", str(FPS), "-t", f"{seconds:.3f}", "-i", lower_third(item, brand_path, work)]
    if item.get("fit") == "fill":
        fit = f"scale={W}:{H}:force_original_aspect_ratio=increase:flags=lanczos,crop={W}:{H}"
    else:
        fit = (f"scale={W}:{H}:force_original_aspect_ratio=decrease:flags=lanczos,"
               f"pad={W}:{H}:(ow-iw)/2:(oh-ih)/2:color={backing_of(plan, brand, False)}")
    clipkit.run(["ffmpeg", "-v", "error", "-y", *inputs, "-filter_complex", f"[0:v]fps={FPS},{fit},setsar=1[pic];"
                 + labelled("pic", seconds, lab), "-map", "[v]", *ENC, "-t", f"{seconds:.3f}", out])
    return out


def render_still(item, src, plan, brand, brand_path, work, out):
    seconds = item["to"] - item["from"] + 0.3
    lab = bool(item.get("label"))
    canvas = clipkit.still_canvas(src, os.path.join(work, f"{item['id']}-canvas.png"), backing_of(plan, brand, True),
                                  show=item.get("show", "tight"), crop=item.get("crop"), fit=(0.78, 0.69),
                                  centre_y=0.44 if lab else 0.5, enlarge=4)
    inputs = ["-loop", "1", "-framerate", str(FPS), "-t", f"{seconds:.3f}", "-i", canvas]
    if lab:
        inputs += ["-loop", "1", "-framerate", str(FPS), "-t", f"{seconds:.3f}", "-i", lower_third(item, brand_path, work)]
    chain = (f"[0:v]format=rgb24,{clipkit.drift(round(seconds * FPS), W * 2, H * 2, 0.06)},"
             f"scale={W}:{H}:flags=lanczos,setsar=1[pic];")
    clipkit.run(["ffmpeg", "-v", "error", "-y", *inputs, "-filter_complex", chain + labelled("pic", seconds, lab),
                 "-map", "[v]", *ENC, "-t", f"{seconds:.3f}", out])
    return out


def render_pip(item, src, brand, work, out):
    """A card at the side of a transparent frame: the picture drifting slowly inside it, the label under it."""
    from PIL import Image
    seconds = item["to"] - item["from"] + 0.3
    c, f = brand.c, brand.f
    opts = item.get("pip") or {}
    im = Image.open(src).convert("RGB")
    if item.get("crop"):
        im = im.crop(tuple(int(v) for v in item["crop"]))
    cw = int(opts.get("width", 640))
    ch = round(im.height * cw / im.width)
    if ch > 560:
        cw, ch = round(cw * 560 / ch), 560
    cw, ch = cw - cw % 2, ch - ch % 2
    pad = 14
    title = label_parts(item["label"])[0] if item.get("label") else ""
    cap_h = 64 if title else 0
    whole = ch + 2 * pad + cap_h
    cx = 40 + pad if opts.get("side") == "left" else W - 40 - pad - cw
    cy = int(opts["top"]) if "top" in opts else max(40, min((H - whole) // 2 - 40, 780 - whole)) + pad
    content = os.path.join(work, f"{item['id']}-content.png")
    im.resize((cw * 2, ch * 2), Image.LANCZOS).save(content)
    caption = ""
    if title:
        lead = f'<tspan fill="{c["accent"]}">/</tspan> ' if brand.lead else ""
        size = 18
        while size > 11 and clipkit.text_width(brand, "label", ("/ " if brand.lead else "") + brand.label(title), size, 1.2) > cw:
            size -= 1
        caption = (f'<text x="{cx}" y="{cy + ch + pad + 30}" font-family="{f["label"]}" font-size="{size}" letter-spacing="1.2" '
                   f'fill="{c["text"]}" xml:space="preserve">{lead}{html.escape(brand.label(title))}</text>')
    plate = clipkit.svg_png(brand, (
        f'<rect x="{cx - pad}" y="{cy - pad}" width="{cw + 2 * pad}" height="{whole}" rx="14" fill="{c["background"]}" '
        f'fill-opacity="0.95" stroke="{c["text"]}" stroke-opacity="0.22" stroke-width="2"/>'
        f'<rect x="{cx - pad}" y="{cy}" width="4" height="{whole - 2 * pad}" fill="{c["accent"]}"/>{caption}'),
        os.path.join(work, f"{item['id']}-plate.png"))
    loop = ["-loop", "1", "-framerate", str(FPS), "-t", f"{seconds:.3f}"]
    chain = (f"[0:v]format=rgb24,{clipkit.drift(round(seconds * FPS), cw * 2, ch * 2, 0.05)},scale={cw}:{ch}:flags=lanczos,setsar=1[c];"
             f"[1:v]format=rgba[p];[p][c]overlay={cx}:{cy}:format=auto,"
             f"fade=in:st=0:d=0.35:alpha=1,fade=out:st={seconds - 0.35:.2f}:d=0.35:alpha=1,format=argb[v]")
    clipkit.run(["ffmpeg", "-v", "error", "-y", *loop, "-i", content, *loop, "-i", plate, "-filter_complex", chain,
                 "-map", "[v]", "-an", "-c:v", "qtrle", "-pix_fmt", "argb", "-r", str(FPS), "-t", f"{seconds:.3f}", out])
    return out


def clip_path(item, clips):
    return os.path.join(clips, item["id"] + (".mov" if item.get("show") == "pip" else ".mp4"))


def folders(a, plan, base):
    clips = a.clips or os.path.normpath(os.path.join(base, plan.get("clips") or "../../assets/broll"))
    overlays = a.overlays or os.path.join(os.path.dirname(os.path.abspath(a.plan)), "overlays.json")
    return clips, overlays


def build(a):
    plan, base, _ = clipkit.load_plan(a.plan, clipkit.default_media(a.plan))
    brand = kit.Brand(a.brand)
    manifest = clipkit.load_manifest(clipkit.manifest_path(a.plan, a.manifest))
    clips, overlays_path = folders(a, plan, base)
    os.makedirs(clips, exist_ok=True)
    os.makedirs(a.workdir, exist_ok=True)
    ids = {it["id"] for it in plan["items"]}
    for i in a.ids:
        if i not in ids:
            clipkit.fail(f"{i} is not an id in {a.plan}")
    made, left_out = {}, set()
    for it in plan["items"]:
        i = it["id"]
        for key in ("from", "to"):
            if not isinstance(it.get(key), (int, float)):
                clipkit.fail(f"{a.plan}: {i} needs \"{key}\" in seconds of the recording")
        if it["to"] <= it["from"]:
            clipkit.fail(f"{a.plan}: {i} ends before it starts")
        entry = manifest.get(i)
        why = clipkit.usable(it, entry, base)
        if why:
            left_out.add(i)
            if not a.ids or i in a.ids:
                print(f"{i:8} left out  {why}")
            continue
        if a.ids and i not in a.ids:
            continue
        src, out = clipkit.entry_file(entry, base), clip_path(it, clips)
        if it["kind"] == "video":
            render_video(it, entry, src, plan, brand, a.brand, a.workdir, out)
        elif it.get("show") == "pip":
            render_pip(it, src, brand, a.workdir, out)
        else:
            render_still(it, src, plan, brand, a.brand, a.workdir, out)
        seconds = clipkit.probe(out)["seconds"]
        face = it.get("facecam", plan.get("facecam", True))
        o = {"broll": i, "clip": os.path.relpath(out, base), "from": it["from"], "to": it["to"], "align": "start", "facecam": face,
             "note": (label_parts(it["label"])[0] if it.get("label") else it.get("what", ""))[:80]}
        for key in ("section", "keep", "keep_to"):
            if it.get(key) is not None:
                o[key] = it[key]
        if out.endswith(".mov"):
            o["alpha"] = True
        made[i] = o
        slot = it["to"] - it["from"]
        print(f"{i:8} {os.path.relpath(out):40} {seconds:5.1f} s for {slot:5.1f} s   facecam {json.dumps(face)}"
              + ("   SHORT for its stretch" if seconds < slot - 0.05 else ""), flush=True)
    old = json.load(open(overlays_path, encoding="utf-8")) if os.path.exists(overlays_path) else []
    kept = {o["broll"]: o for o in old if o.get("broll") in ids and o["broll"] not in left_out}
    kept.update(made)
    merged = [kept[it["id"]] for it in plan["items"] if it["id"] in kept] + [o for o in old if not o.get("broll")]
    os.makedirs(os.path.dirname(os.path.abspath(overlays_path)), exist_ok=True)
    with open(overlays_path, "w", encoding="utf-8") as f:
        json.dump(merged, f, indent=1, ensure_ascii=False)
    print(f"RESULT   {len(made)} built, {len(left_out)} left out; {os.path.relpath(overlays_path)} lists {len(kept)} b-roll items "
          f"before {len(merged) - len(kept)} others")
    return 0


def in_cut(keeps, t, n=None, section=None):
    """overlay.py's rule for whether a time in the recording is in the cut."""
    for k in keeps:
        if "insert" in k and section != k["section"]:
            continue
        if ((n is None or k["n"] == n) and (section is None or k["section"] == section)
                and k["start"] - 0.5 <= t <= k["end"] + 0.5):
            return True
    return False


def check(a):
    plan, base, _ = clipkit.load_plan(a.plan, clipkit.default_media(a.plan))
    clips, overlays_path = folders(a, plan, base)
    overlays = json.load(open(overlays_path, encoding="utf-8")) if os.path.exists(overlays_path) else []
    listed = {o["broll"]: o for o in overlays if o.get("broll")}
    others = [o for o in overlays if not o.get("broll")]
    keeps = json.load(open(a.resolved, encoding="utf-8"))["keeps"] if a.resolved else None
    avoid = [(float(v["at"]) - 1, float(v["at"]) + 1, v.get("why", "")) if "at" in v else (float(v["from"]), float(v["to"]), v.get("why", ""))
             for v in plan.get("avoid", [])]
    items = [it for it in plan["items"] if not it.get("held")]
    problems, boxes = 0, {}

    def flag(kind, i, text):
        nonlocal problems
        problems += 1
        print(f"{kind:11} {i:8} {text}")

    for k, it in enumerate(items):
        i, t0, t1 = it["id"], it["from"], it["to"]
        o = listed.get(i)
        clip = os.path.normpath(os.path.join(base, o["clip"])) if o else clip_path(it, clips)
        got = clipkit.probe(clip) if os.path.exists(clip) else None
        if not o or not got:
            flag("MISSING", i, "not built or not in the overlays file: broll.py build")
        elif got["seconds"] < (t1 - t0) - 0.05:
            flag("SHORT", i, f"the clip is {got['seconds']:.1f} s and has to cover {t1 - t0:.1f} s: the picture under it would show again")
        if o:
            boxes[str(o.get("facecam"))] = boxes.get(str(o.get("facecam")), 0) + 1
        if keeps is not None:
            for name, t, n in (("from", t0, it.get("keep")), ("to", t1, it.get("keep_to", it.get("keep")))):
                if not in_cut(keeps, t, n, it.get("section")):
                    flag("NOT IN CUT", i, f"its {name} ({t}) is not in the cut" + (f" in section {it['section']}" if it.get("section") else "")
                         + ": that line was cut or moved")
        for s, e, why in avoid:
            if t0 < e and s < t1:
                flag("AVOID", i, f"{t0}-{t1} covers {s:.1f}-{e:.1f} ({why})")
        for o2 in others:
            if o2.get("section") and it.get("section") and o2["section"] != it["section"]:
                continue
            if t0 < o2["to"] and o2["from"] < t1:
                name = os.path.basename(o2["clip"])
                if it.get("with") and str(it["with"]) in name:
                    continue
                flag("OVER", i, f"{t0}-{t1} shares {max(t0, o2['from']):.1f}-{min(t1, o2['to']):.1f} with {name}")
        for it2 in items[k + 1:]:
            if (it.get("section") == it2.get("section") or not it.get("section") or not it2.get("section")) \
                    and t0 < it2["to"] and it2["from"] < t1:
                flag("OVER", i, f"{t0}-{t1} shares time with {it2['id']} ({it2['from']}-{it2['to']})")
    names = {"True": "the profile's box", "False": "covered", "None": "covered"}
    print(f"placed   {len(items)} items, {sum(it['to'] - it['from'] for it in items):.0f} s of b-roll; facecam: "
          + (", ".join(f"{names.get(b, b)} on {n}" for b, n in sorted(boxes.items())) or "not set"))
    print("RESULT   clean" if not problems else f"RESULT   {problems} to fix")
    return 1 if problems else 0


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("build"); p.add_argument("plan"); p.add_argument("brand"); p.add_argument("ids", nargs="*")
    p.add_argument("--manifest"); p.add_argument("--workdir", default="work/broll"); p.set_defaults(fn=build)
    q = sub.add_parser("check"); q.add_argument("plan"); q.add_argument("--resolved"); q.set_defaults(fn=check)
    for x in (p, q):
        x.add_argument("--clips"); x.add_argument("--overlays")
    a = ap.parse_args()
    sys.exit(a.fn(a))


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes default to a narrower code page
    main()
