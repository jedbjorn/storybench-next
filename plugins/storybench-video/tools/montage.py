#!/usr/bin/env python3
"""Build a montage of other people's clips and headlines from a plan: clips that start one at a time, pile up
and end all at once on a hard cut. The result is one clip with its own sound, dropped into the cut as an insert.

    montage.py timeline PLAN.json
    montage.py build PLAN.json BRAND.json [--manifest edit/media-manifest.json] [--workdir work/montage]
                     [--out FILE] [--force]
    montage.py level FILE [FROM TO]

timeline  lays the items out on the montage's own clock and prints one line each: when it starts, how long it
          is, how much of the item before it is still running, how many sounds play at once, its label. Then a
          line per phase and the total. It flags a GAP (a stretch no item covers, which would be black) and a
          TIGHT item (more words in "find" than its length can hold at about three words a second). No files
          are needed: run it while the plan is being written.
build     cuts every item to its length from the files in the manifest (the windows clips_words.py set), fills
          the frame with it at 1920x1080 30 fps, labels it where its phase asks, lays the items on the clock
          with later ones on top, mixes the sound, brings it to the loudness target and writes the montage.
          Parts are kept in --workdir and built again only when the item changed (--force: all of them).
          It stops before building if any item cannot be used, and names them.
          It prints the length, the loudness it reached, and whether sound runs to the last frame.
level     prints the loudness of a file, or of FROM to TO seconds of it. After the montage is in the cut, compare
          its stretch with a stretch of the presenter: the render's loudness pass can lift an insert.

THE PLAN (edit/montage-plan.json; written by the design tier). The fields every item shares (id, kind, source,
in, out, find, by, alt, file ...) are at the top of clips_fetch.py. A montage adds:
    {"output": "../../assets/montage/intro-montage.mp4",
     "media": "../../assets/montage/src",       where the downloads are; nothing else lives there
     "total_seconds": 34.0,                     optional: the last item is held to here. Default: where it ends
     "duck_db": -8,                             how far under a ducked sound sits
     "loudness": {"lufs": -16, "true_peak": -1.2},
     "phases": [                                how each stretch of the curve behaves; these three are the default
       {"name": "One voice at a time", "labels": true,  "handover": "step"},
       {"name": "They pile up",        "labels": true,  "handover": "duck"},
       {"name": "Overwhelm",           "labels": false, "handover": "stack"}],
     "items": [
       {"id": "m01", "kind": "video", "phase": 1,
        "len": 5.0,                             seconds on screen
        "overlap": 0.05,                        how much of the item before is still running when this one
                                                starts, as a fraction of that item: 0.05 = its last twentieth
        "at": 4.75,                             or say where it starts outright, in seconds on the montage's clock
        "audio": "keep" | "duck" | "mute",      full level, sitting under the others, or silent. Stills are silent
        "label": "Example News 2025",           optional: the label's words; default is the outlet and year of "by".
                                                false: no label on this item
        "handover": "duck",                     optional: this item's own, instead of its phase's
        ...}]}
"at" is worked out from "overlap" when it is not given: the item before's start plus its length less the overlap.
"handover" says what a clip's sound does when the next item comes in: "step" fades it out in under a tenth of a
second (one voice at a time); "duck" drops it by duck_db and lets it run out under the new one; "stack" leaves
it at full level, so sounds pile up. An item with "audio": "duck" sits under the others for its whole length.
"labels" puts a small source label at the bottom left of each item in that phase, in the brand's label style.
An item with "held" is left out. Anything else in the plan ("idea", "ending", "not_confirmed", "what", "why") is
for people and is not read.

Sound: each clip is first brought to the same level (so a quiet upload and a loud one sit together), then the
mix is brought to the loudness target with one gain and a limiter at the true-peak ceiling. Nothing fades at
the end: clips still sounding in the last third of a second run on to the last frame, and picture and sound stop
together. What follows the montage in the cut should be silence or a quiet voice; that contrast is the effect.
Stills are placed on their own page colour with a slow push-in. Needs ffmpeg, rsvg-convert, fc-match and Pillow.
"""
import argparse
import hashlib
import json
import os
import re
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import clipkit  # noqa: E402
import kit  # noqa: E402

W, H, FPS, SR = clipkit.W, clipkit.H, clipkit.FPS, 48000
PHASES = [dict(name="One voice at a time", labels=True, handover="step"),
          dict(name="They pile up", labels=True, handover="duck"),
          dict(name="Overwhelm", labels=False, handover="stack")]
WORDS_A_SECOND = 4.0  # a "find" with more than this cannot be said in the slot


def lay(plan, path="the plan"):
    """Fill in every item's start and its phase's behaviour; return (items, total seconds)."""
    phases = plan.get("phases") or PHASES
    items = [it for it in plan["items"] if not it.get("held")]  # a held item is planned, not built
    if not items:
        clipkit.fail(f"{path}: every item is held")
    for k, it in enumerate(items):
        if not isinstance(it.get("len"), (int, float)) or it["len"] <= 0:
            clipkit.fail(f"{path}: {it['id']} needs a len in seconds")
        n = int(it.get("phase", 1))
        if not 1 <= n <= len(phases):
            clipkit.fail(f"{path}: {it['id']} is in phase {n}, and there are {len(phases)} phases")
        ph = phases[n - 1]
        it["_phase"] = n
        it["_handover"] = it.get("handover") or ph.get("handover", "stack")
        if it["_handover"] not in ("step", "duck", "stack"):
            clipkit.fail(f"{path}: {it['id']}: handover must be step, duck or stack")
        it["_label"] = clipkit.label_text(it) if ph.get("labels") and it.get("label") is not False else ""
        if it.get("audio", "mute" if it["kind"] == "still" else "keep") not in ("keep", "duck", "mute"):
            clipkit.fail(f"{path}: {it['id']}: audio must be keep, duck or mute")
        it["_audio"] = "mute" if it["kind"] == "still" else it.get("audio", "keep")
        if it.get("at") is None:
            prev = items[k - 1] if k else None
            it["at"] = round(prev["at"] + prev["len"] * (1 - float(it.get("overlap", 0))), 3) if prev else 0.0
        if k and it["at"] < items[k - 1]["at"]:
            clipkit.fail(f"{path}: {it['id']} starts before the item listed above it; list items in the order they start")
    end = max(it["at"] + it["len"] for it in items)
    total = float(plan.get("total_seconds") or end)
    total = round(total * FPS) / FPS
    for it in items:
        last = it is items[-1]
        it["_len"] = round(total - it["at"], 3) if last else round(min(it["len"], total - it["at"]), 3)
        if it["_len"] <= 0:
            clipkit.fail(f"{path}: {it['id']} starts at {it['at']}, after the montage ends ({total:.2f})")
    return items, total


def sounding(items, t):
    return sum(1 for it in items if it["_audio"] != "mute" and it["at"] <= t < it["at"] + it["_len"])


def timeline(a):
    plan = json.load(open(a.plan, encoding="utf-8"))
    items, total = lay(plan, a.plan)
    phases = plan.get("phases") or PHASES
    flags = 0
    print(f"{'id':8} {'at':>6} {'len':>5} {'over':>5} {'ph':>2} {'kind':5} {'audio':5} {'sounds':>6}  label")
    covered = 0.0
    for k, it in enumerate(items):
        prev = items[k - 1] if k else None
        over = max(0.0, prev["at"] + prev["_len"] - it["at"]) / prev["_len"] if prev else 0.0
        notes = []
        if it["at"] > covered + 1 / FPS:
            notes.append(f"GAP: nothing on screen from {covered:.2f} to {it['at']:.2f}")
        covered = max(covered, it["at"] + it["_len"])
        said = len(clipkit.tokens(it.get("find", "")))
        if it["kind"] == "video" and it["_audio"] != "mute" and said > it["_len"] * WORDS_A_SECOND:
            notes.append(f"TIGHT: {said} words in {it['_len']:.1f} s")
        flags += len(notes)
        print(f"{it['id']:8} {it['at']:6.2f} {it['_len']:5.2f} {over * 100:4.0f}% {it['_phase']:2d} {it['kind']:5} "
              f"{it['_audio']:5} {sounding(items, it['at'] + 0.01):6d}  {it['_label']}"
              + ("".join(f"\n         {n}" for n in notes)))
    for n, ph in enumerate(phases, 1):
        mine = [it for it in items if it["_phase"] == n]
        if mine:
            print(f"phase {n}  {ph.get('name', ''):22} {len(mine):2d} items, {mine[0]['at']:.1f} to {mine[-1]['at'] + mine[-1]['_len']:.1f} s, "
                  f"{max(i['_len'] for i in mine):.1f} down to {min(i['_len'] for i in mine):.1f} s each, "
                  f"up to {max(sounding(items, i['at'] + 0.01) for i in mine)} sounds at once, "
                  f"labels {'on' if ph.get('labels') else 'off'}, {ph.get('handover', 'stack')}")
    for it in plan["items"]:
        if it.get("held"):
            print(f"held     {it['id']}: {it['held']} (left out of the montage)")
    print(f"total    {total:.2f} s, {len(items)} items ({sum(1 for i in items if i['kind'] == 'video')} clips, "
          f"{sum(1 for i in items if i['kind'] == 'still')} stills)" + (f"   {flags} to look at" if flags else ""))
    return 1 if flags else 0


# ---------- picture ---------------------------------------------------------------------------------------------

def stale(out, facts):
    """True when the part must be (re)built: it is missing or was made from other facts."""
    sig = hashlib.sha256(json.dumps(facts, sort_keys=True, default=str).encode()).hexdigest()
    note = out + ".sig"
    if os.path.exists(out) and os.path.exists(note) and open(note, encoding="utf-8").read() == sig:
        return False, sig
    return True, sig


def video_part(it, entry, src, brand, work, force):
    i, n = it["id"], round(it["_len"] * FPS)
    out = os.path.join(work, f"{i}-v.mp4")
    cut = clipkit.local(entry, clipkit.window(it, entry)[0]) if it["kind"] == "video" else 0.0
    todo, sig = stale(out, [src, os.path.getmtime(src), it["kind"], n, round(cut, 3), it["_label"], brand.c, brand.f, brand.upper, brand.lead])
    if not todo and not force:
        return out
    label = clipkit.source_label(brand, it["_label"], os.path.join(work, f"{i}-label.png")) if it["_label"] else None
    enc = ["-an", "-c:v", "libx264", "-crf", "12", "-preset", "fast", "-g", "1", "-pix_fmt", "yuv420p", "-r", str(FPS),
           "-frames:v", str(n), out]
    if it["kind"] == "still":
        canvas = clipkit.still_canvas(src, os.path.join(work, f"{i}-canvas.png"), "page", crop=it.get("crop"))
        inputs = ["-loop", "1", "-framerate", str(FPS), "-i", canvas]
        chain = f"[0:v]format=rgb24,{clipkit.drift(n, W * 2, H * 2, 0.08)},scale={W}:{H}:flags=lanczos,setsar=1[pic]"
    else:
        inputs = ["-ss", f"{cut:.3f}", "-t", f"{it['_len'] + 0.1:.3f}", "-i", src]
        chain = (f"[0:v]fps={FPS},scale={W}:{H}:force_original_aspect_ratio=increase:flags=lanczos,crop={W}:{H},"
                 f"setsar=1[pic]")
    if label:
        inputs += ["-loop", "1", "-framerate", str(FPS), "-i", label]
        chain += ";[pic][1:v]overlay=0:0:format=auto,format=yuv420p[o]"
    else:
        chain += ";[pic]format=yuv420p[o]"
    clipkit.run(["ffmpeg", "-v", "error", "-y", *inputs, "-filter_complex", chain, "-map", "[o]", *enc])
    got = clipkit.probe(out)
    if not got or got["seconds"] < it["_len"] - 1.5 / FPS:
        clipkit.fail(f"FAILED  {i}: its file gives {got['seconds'] if got else 0:.2f} s from {cut:.2f}, and {it['_len']:.2f} s are "
                     f"needed: fetch it again with a wider --pad, or shorten its len")
    open(out + ".sig", "w", encoding="utf-8").write(sig)
    return out


def build_video(items, parts, total, work):
    frames = round(total * FPS)
    cmd = ["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"color=c=black:s={W}x{H}:r={FPS}:d={total:.3f}"]
    chain, last = [], "0:v"
    for k, (it, part) in enumerate(zip(items, parts), 1):
        cmd += ["-i", part]
        chain.append(f"[{k}:v]setpts=PTS-STARTPTS+{it['at']:.3f}/TB[p{k}]")
        chain.append(f"[{last}][p{k}]overlay=0:0:eof_action=pass:repeatlast=0[o{k}]")
        last = f"o{k}"
    chain.append(f"[{last}]trim=end_frame={frames},setpts=PTS-STARTPTS,format=yuv420p[v]")
    out = os.path.join(work, "video.mp4")
    clipkit.run(cmd + ["-filter_complex", ";".join(chain), "-map", "[v]", "-an", "-c:v", "libx264", "-crf", "12",
                       "-preset", "medium", "-pix_fmt", "yuv420p", "-r", str(FPS), out])
    return out


# ---------- sound -----------------------------------------------------------------------------------------------

def volume_of(path, ss=None, seconds=None, tail=None):
    """(mean dB, peak dB) of a stretch of a file's sound; None for a stretch that cannot be measured."""
    cmd = ["ffmpeg", "-hide_banner", "-nostats"]
    if tail:
        cmd += ["-sseof", f"-{tail}"]
    if ss is not None:
        cmd += ["-ss", f"{ss:.3f}", "-t", f"{seconds:.3f}"]
    p = subprocess.run(cmd + ["-i", path, "-vn", "-af", "volumedetect", "-f", "null", "-"], capture_output=True, text=True, encoding="utf-8")
    mean = re.search(r"mean_volume: (-?[\d.]+) dB", p.stderr)
    peak = re.search(r"max_volume: (-?[\d.]+) dB", p.stderr)
    return (float(mean.group(1)), float(peak.group(1))) if mean and peak else None


def loudness(path, start=None, end=None):
    """(integrated LUFS, true peak dBTP), each None when it cannot be measured (silence, or under half a second)."""
    cmd = ["ffmpeg", "-hide_banner", "-nostats"]
    if start is not None:
        cmd += ["-ss", f"{start:.3f}", "-to", f"{end:.3f}"]
    p = subprocess.run(cmd + ["-i", path, "-vn", "-af", "loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json", "-f", "null", "-"],
                       capture_output=True, text=True, encoding="utf-8")
    try:
        j = json.loads(p.stderr[p.stderr.rindex("{"):p.stderr.rindex("}") + 1])
    except ValueError:
        clipkit.fail(f"FAILED  loudness of {path}: " + (p.stderr.strip().splitlines() or ["no output"])[-1])

    def num(key):
        try:
            v = float(j[key])
            return v if v == v and abs(v) != float("inf") else None
        except (KeyError, ValueError):
            return None
    return num("input_i"), num("input_tp")


def build_audio(plan, items, entries, files, total, work):
    """Mix every sounding clip at its place on the clock. Returns (wav, clips mixed, gain applied in dB)."""
    duck = 10 ** (float(plan.get("duck_db", -8)) / 20)
    target = {**dict(lufs=-16.0, true_peak=-1.2), **(plan.get("loudness") or {})}
    samples = round(total * SR)
    inputs, chain, mixed, gains = [], [], [], {}
    for k, it in enumerate(items):
        i = it["id"]
        if it["_audio"] == "mute" or not clipkit.probe(files[i])["audio"]:
            continue
        seconds = it["_len"]
        to_end = it["at"] + seconds > total - 0.35
        if to_end:  # still sounding at the end: it runs on into the cut
            seconds = total - it["at"]
        cut = clipkit.local(entries[i], clipkit.window(it, entries[i])[0])
        vol = volume_of(files[i], cut, seconds)
        if not vol or vol[0] < -70:
            continue
        gain = max(-12.0, min(14.0, -24.0 - vol[0]))   # every clip to the same level, within limits,
        gain = min(gain, -3.0 - vol[1])                # and its peak held under -3 dB
        gains[i] = round(gain, 1)
        steps = [f"aresample={SR}", "aformat=sample_fmts=fltp:channel_layouts=stereo", f"asetpts=N/{SR}/TB", f"volume={gain:.2f}dB"]
        nxt = items[k + 1] if k + 1 < len(items) else None
        t = nxt["at"] - it["at"] if nxt else None
        if it["_audio"] == "duck":
            steps.append(f"volume={duck:.4f}")
        elif t is not None and 0 <= t < seconds and it["_handover"] == "duck":
            steps.append(f"aeval='val(ch)*(1-{1 - duck:.4f}*clip((t-{t:.3f})/0.05,0,1))':c=same")
        elif t is not None and 0 <= t < seconds and it["_handover"] == "step":
            steps.append(f"aeval='val(ch)*clip(1-(t-{t:.3f})/0.08,0,1)':c=same")
        steps.append("afade=t=in:st=0:d=0.006")
        if not to_end:
            steps.append(f"afade=t=out:st={max(seconds - 0.006, 0):.3f}:d=0.006")
        if it["at"] > 0:
            steps.append(f"adelay={round(it['at'] * SR)}S:all=1")
        n = len(mixed)
        inputs += ["-ss", f"{cut:.3f}", "-t", f"{seconds:.3f}", "-i", files[i]]
        chain.append(f"[{n}:a:0]{','.join(steps)}[a{n}]")
        mixed.append(i)
    raw, out = os.path.join(work, "mix.wav"), os.path.join(work, "audio.wav")
    silent = ["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"anullsrc=r={SR}:cl=stereo", "-af",
              f"atrim=end_sample={samples}", "-c:a", "pcm_f32le"]
    if not mixed:
        clipkit.run(silent + [out])
        return out, mixed, 0.0
    join = "".join(f"[a{n}]" for n in range(len(mixed)))
    mix = f"{join}amix=inputs={len(mixed)}:normalize=0:dropout_transition=0:duration=longest," if len(mixed) > 1 else f"{join}"
    chain.append(f"{mix}apad=whole_dur={total:.3f},atrim=end_sample={samples}[mix]")
    clipkit.run(["ffmpeg", "-v", "error", "-y", *inputs, "-filter_complex", ";".join(chain), "-map", "[mix]",
                 "-c:a", "pcm_f32le", "-ar", str(SR), raw])
    json.dump(gains, open(os.path.join(work, "audio-gains.json"), "w", encoding="utf-8"), indent=1)
    have, _ = loudness(raw)
    gain = max(-30.0, min(30.0, float(target["lufs"]) - have)) if have is not None else 0.0
    ceiling = 10 ** (float(target["true_peak"]) / 20)
    clipkit.run(["ffmpeg", "-v", "error", "-y", "-i", raw, "-af",
                 f"volume={gain:.2f}dB,aresample=192000,alimiter=limit={ceiling:.4f}:attack=3:release=40:level=0,aresample={SR},"
                 f"atrim=end_sample={samples}", "-c:a", "pcm_f32le", "-ar", str(SR), out])
    return out, mixed, gain


def build(a):
    plan, base, _ = clipkit.load_plan(a.plan, clipkit.default_media(a.plan))
    items, total = lay(plan, a.plan)
    brand = kit.Brand(a.brand)
    manifest = clipkit.load_manifest(clipkit.manifest_path(a.plan, a.manifest))
    bad = [(it["id"], why) for it in items for why in [clipkit.usable(it, manifest.get(it["id"]), base)] if why]
    if bad:
        for i, why in bad:
            print(f"{i:8} CANNOT BE USED  {why}")
        print(f"RESULT   not built: {len(bad)} of {len(items)} items cannot be used. Fetch them, or the plan drops them.")
        return 2
    out = a.out or os.path.normpath(os.path.join(base, plan.get("output") or "../../assets/montage/montage.mp4"))
    os.makedirs(a.workdir, exist_ok=True)
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    entries = {it["id"]: manifest[it["id"]] for it in items}
    files = {i: clipkit.entry_file(e, base) for i, e in entries.items()}
    parts = [video_part(it, entries[it["id"]], files[it["id"]], brand, a.workdir, a.force) for it in items]
    video = build_video(items, parts, total, a.workdir)
    audio, mixed, gain = build_audio(plan, items, entries, files, total, a.workdir)
    clipkit.run(["ffmpeg", "-v", "error", "-y", "-i", video, "-i", audio, "-map", "0:v", "-map", "1:a", "-c:v", "libx264",
                 "-crf", "16", "-preset", "medium", "-pix_fmt", "yuv420p", "-r", str(FPS), "-c:a", "aac", "-b:a", "192k",
                 "-ar", str(SR), "-ac", "2", "-t", f"{total:.3f}", "-movflags", "+faststart", out])
    got = clipkit.probe(out)
    print(f"montage  {os.path.relpath(out)}   {got['seconds']:.2f} s, {len(items)} items "
          f"({sum(1 for i in items if i['kind'] == 'video')} clips, {sum(1 for i in items if i['kind'] == 'still')} stills), "
          f"{len(mixed)} with sound")
    lufs, peak = loudness(out)
    print("loudness " + (f"{lufs:.1f} LUFS, true peak {peak:.1f} dBTP   (one gain of {gain:+.1f} dB, then the limiter)"
                         if lufs is not None else "no sound to measure"))
    tail = volume_of(out, tail=0.25)
    ok = True
    if mixed:
        if tail and tail[0] > -45:
            print(f"ending   sound runs to the last frame ({tail[0]:.0f} dB over the last quarter second): a hard cut")
        else:
            ok = False
            print("ending   QUIET: the last quarter second is silent, so the cut onto what follows will not land. "
                  "Let the last sounding clips reach the end (their at plus len within 0.35 s of the total).")
    print("RESULT   built" if ok else "RESULT   built, with a quiet ending to look at")
    return 0 if ok else 1


def level(a):
    if a.span and len(a.span) != 2:
        clipkit.fail("level takes FILE, or FILE FROM TO in seconds")
    lufs, peak = loudness(a.file, *(a.span or []))
    where = f"{a.span[0]:.1f} to {a.span[1]:.1f} s" if a.span else "the whole file"
    print(f"level    {where}: " + (f"{lufs:.1f} LUFS, true peak {peak:.1f} dBTP" if lufs is not None
                                    else "too quiet or too short to measure"))
    return 0


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("timeline"); p.add_argument("plan"); p.set_defaults(fn=timeline)
    p = sub.add_parser("build"); p.add_argument("plan"); p.add_argument("brand"); p.add_argument("--manifest")
    p.add_argument("--workdir", default="work/montage"); p.add_argument("--out"); p.add_argument("--force", action="store_true")
    p.set_defaults(fn=build)
    p = sub.add_parser("level"); p.add_argument("file"); p.add_argument("span", nargs="*", type=float); p.set_defaults(fn=level)
    a = ap.parse_args()
    sys.exit(a.fn(a))


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes default to a narrower code page
    main()
