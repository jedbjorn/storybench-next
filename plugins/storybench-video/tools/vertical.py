#!/usr/bin/env python3
"""Cut a vertical short (1080x1920) from a landscape recording: chosen lines of speech, a cropped picture
that drifts slowly, a branded label above it, burned-in captions and an optional facecam inset.

    vertical.py SPEC.json OUT.mp4 --brand BRAND.json [--workdir DIR] [--only N] [--guides] [--no-captions]

SPEC.json (paths are relative to the video folder: the folder above the spec when it is in edit/, else its own):
    {"source": "commentary.mp4", "audio_track": 0,          the recording the speech comes from
     "transcript": "work/transcript.json",                  from transcribe.py, for the word times
     "audio": "work/audio-16k.wav",                         optional: the WAV that was transcribed, snaps cuts to quiet
     "facecam": {"box": [x, y, w, h], "width": 280},        optional: where the speaker's camera is in the source
     "area": [x, y, w, h], "avoid": [[x, y, w, h]],         optional: pictures must stay inside area, clear of avoid
     "footnote": "* est. at API prices",                    optional: small print under every label
     "beats": [
       {"label": {"eyebrow": "...", "rank": "#8", "title": "Claude Haiku 5.5",
                  "stats": ["3m 21s", "est. $0.31*"], "tagline": "used instead of stats, in italic"},
        "say":  [{"from": "first words", "to": "last words", "near": 1530,       as in cutlist.py; also start_at / end_at
                  "caption": "Haiku. *Terrible.* Absolutely terrible."}],        optional: the words as they should read
        "show": [{"at": 1537.0, "frame": [cx, cy, w], "to": [cx, cy, w],          picture: crop centre and width in the source,
                  "still": true, "share": 1, "source": "other.mp4"}],            drifting to "to"; still = freeze that frame
        "pad": 0.25, "facecam": true},
       {"card": {"eyebrow": "...", "lines": ["Full breakdown", "i:on YouTube."], "sub": "..."}, "seconds": 2.5}
     ]}

Speech and picture are independent: the picture can come from any moment (or any file), so a line can play
over the best view of what it is about. Several "say" pieces are joined; several "show" shots share the
beat's length by "share". The facecam inset always follows the speech, so lips stay in sync.

A caption must have exactly as many words as the piece of speech it replaces (it borrows their times);
*stars* put a word in the highlight colour, and "+" stands for a spoken word that is part of the word
before it ("deep seek" -> "Deepseek +"). Without a caption, the transcript's own words are used.

Phone apps cover the top ~250 px, the bottom ~340 px and a strip down the right edge of the frame;
--guides tints those areas so a test frame shows what will be hidden.
Writes OUT.mp4 and OUT.mp4.resolved.json (same shape as cutlist.py's, so verify_cut.py can check the speech).
Needs ffmpeg and rsvg-convert. Fonts, colours, the mark and the look switches come from BRAND.json.
"""
import argparse
import html
import json
import math
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import cutlist  # noqa: E402
import kit  # noqa: E402

W, H, FPS = 1080, 1920, 30
PIC_Y, PIC_H = 490, 1200          # the picture window: full width, between the label and the bottom zone
CAP_X, CAP_Y, CAP_SIZE = 500, 1500, 62   # caption centre line (left of centre: the right edge has buttons)
CAP_WORDS, CAP_CHARS, CAP_PAUSE = 4, 22, 0.4
SAFE = dict(top=250, bottom=340, right=(940, 1000, 140, 580))


def esc(s):
    return html.escape(str(s))


def seconds_of(path):
    return float(subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "format=duration",
                                          "-of", "csv=p=0", path]))


class Brand(kit.Brand):
    def png(self, body, path, w=W, h=H):
        svg = f'<svg xmlns="http://www.w3.org/2000/svg" width="{w}" height="{h}" viewBox="0 0 {w} {h}">{body}</svg>'
        subprocess.run(["rsvg-convert", "-o", path], input=svg.encode(), check=True, env=self.env)
        return path

    def eyebrow(self, text, x, y, size=24):
        slash = (f'<path d="M{x + 12} {y - 21} L{x + 4} {y + 4}" stroke="{self.c["accent"]}" stroke-width="3.2" '
                 f'stroke-linecap="round"/>' if self.lead else "")
        return (f'{slash}<text x="{x + (30 if self.lead else 0)}" y="{y}" font-family="{self.f["label"]}" '
                f'font-size="{size}" letter-spacing="{size * 0.2:.1f}" fill="{self.c["text"]}" fill-opacity="0.9">'
                f'{esc(self.label(text))}</text>')

    def wordmark(self, x, y, scale=1.0):
        mark = f'<g transform="translate({x},{y}) scale({scale})">{self.mark}</g>' if self.mark else ""
        return (f'{mark}<text x="{x + (44 * scale if self.mark else 0):.0f}" '
                f'y="{y + 24.5 * scale:.0f}" font-family="{self.f["display"]}" font-size="{26 * scale:.0f}" '
                f'fill="{self.c["text"]}">{esc(self.name)}</text>')


def guides_svg():
    r = SAFE["right"]
    tint = 'fill="#ff3b3b" fill-opacity="0.16"'
    return (f'<rect x="0" y="0" width="{W}" height="{SAFE["top"]}" {tint}/>'
            f'<rect x="0" y="{H - SAFE["bottom"]}" width="{W}" height="{SAFE["bottom"]}" {tint}/>'
            f'<rect x="{r[0]}" y="{r[1]}" width="{r[2]}" height="{r[3]}" {tint}/>')


def label_svg(brand, label, footnote, face, guides):
    c, f = brand.c, brand.f
    x, out = 64, []
    ital = 'font-style="italic" ' if brand.italic else ""
    if label.get("eyebrow"):
        out.append(brand.eyebrow(label["eyebrow"], x, PIC_Y - 205))
    out.append(brand.wordmark(W - 64 - 172, PIC_Y - 232, 1.0))
    title, rank = label.get("title", ""), label.get("rank", "")
    size = label.get("title_size") or min(92, int((W - 2 * x - (125 if rank else 0)) / (0.43 * max(len(title), 1))))
    lead = (f'<tspan font-family="{f["label"]}" font-size="{size * 0.58:.0f}" letter-spacing="0" fill="{c["accent"]}">'
            f'{esc(rank)}</tspan><tspan dx="16">' if rank else "<tspan>")
    out.append(f'<text x="{x - 2}" y="{PIC_Y - 114}" font-family="{f["display"]}" font-size="{size}" '
               f'letter-spacing="{-size * 0.03:.1f}" fill="{c["text"]}">{lead}{esc(title)}</tspan></text>')
    if label.get("tagline"):
        out.append(f'<text x="{x}" y="{PIC_Y - 50}" font-family="{f["display"]}" {ital}font-size="50" '
                   f'letter-spacing="-1" fill="{c["highlight"]}">{esc(label["tagline"])}</text>')
    elif label.get("stats"):
        stats = "".join((f'<tspan dx="15" fill="{c["accent"]}">{esc(brand.separator)}</tspan><tspan dx="15">{esc(s)}</tspan>' if i else esc(s))
                        for i, s in enumerate(label["stats"]))
        out.append(f'<text x="{x}" y="{PIC_Y - 60}" font-family="{f["label"]}" font-size="29" fill="{c["text"]}" '
                   f'fill-opacity="0.92">{stats}</text>')
        note = label.get("footnote", footnote)
        if note:
            out.append(f'<text x="{x}" y="{PIC_Y - 22}" font-family="{f["label"]}" font-size="21" fill="{c["text"]}" '
                       f'fill-opacity="0.55">{esc(note)}</text>')
    if face:
        fx, fy, fw, fh = face
        out.append(f'<rect x="{fx}" y="{fy}" width="{fw}" height="{fh}" rx="22" fill="none" stroke="{c["text"]}" '
                   f'stroke-opacity="0.85" stroke-width="3"/>')
    if guides:
        out.append(guides_svg())
    return "".join(out)


def card_svg(brand, card, guides):
    c, f = brand.c, brand.f
    x, size = 72, card.get("size", 118)
    ital = 'font-style="italic" ' if brand.italic else ""
    lines = card["lines"]
    size = brand.fit([(l[2:], True) if l.startswith("i:") else (l, False) for l in lines], "display", size, W - 2 * x)
    top = (H - len(lines) * size * 1.06) / 2 - 40
    out = [f'<defs><radialGradient id="g" cx="0.8" cy="0.28" r="0.8"><stop offset="0" stop-color="{c["accent"]}" '
           f'stop-opacity="0.24"/><stop offset="1" stop-color="{c["background"]}" stop-opacity="0"/></radialGradient></defs>'
           f'<rect width="{W}" height="{H}" fill="{c["background"]}"/><rect width="{W}" height="{H}" fill="url(#g)"/>']
    if card.get("eyebrow"):
        out.append(brand.eyebrow(card["eyebrow"], x, top - 48, 26))
    for i, line in enumerate(lines):
        italic = line.startswith("i:")
        style = f'{ital}fill="{c["highlight"]}"' if italic else f'fill="{c["text"]}"'
        out.append(f'<text x="{x - 5}" y="{top + (i + 0.82) * size * 1.06:.0f}" font-family="{f["display"]}" '
                   f'font-size="{size}" letter-spacing="{-size * 0.03:.1f}" {style}>{esc(line[2:] if italic else line)}</text>')
    y = top + len(lines) * size * 1.06 + 70
    if card.get("sub"):
        out.append(f'<text x="{x}" y="{y:.0f}" font-family="{f["label"]}" font-size="27" letter-spacing="3.6" '
                   f'fill="{c["text"]}" fill-opacity="0.78">{esc(brand.label(card["sub"]))}</text>')
        y += 90
    out.append(brand.wordmark(x, y - 10, 1.5))
    if guides:
        out.append(guides_svg())
    return "".join(out)


def caption_svg(brand, tokens):
    """One caption line: type in the caption colour with an edge in the caption-edge colour, starred words in the caption-highlight colour."""
    c, f = brand.c, brand.f
    spans = "".join(f'<tspan fill="{c["caption_highlight"] if hi else c["caption"]}">{esc(t)}</tspan>'
                    for t, hi in tokens)
    spans = spans.replace("</tspan><tspan", "</tspan> <tspan")
    plain = esc(" ".join(t for t, _ in tokens))
    common = (f'x="{CAP_X}" y="{CAP_Y}" text-anchor="middle" font-family="{f["body"]}" font-weight="700" '
              f'font-size="{CAP_SIZE}" letter-spacing="-0.6"')
    return (f'<defs><filter id="s" x="-20%" y="-60%" width="140%" height="220%"><feGaussianBlur stdDeviation="9"/>'
            f'</filter></defs>'
            f'<text {common} fill="{c["caption_edge"]}" stroke="{c["caption_edge"]}" stroke-width="26" stroke-linejoin="round" '
            f'opacity="0.55" filter="url(#s)">{plain}</text>'
            f'<text {common} fill="{c["caption_edge"]}" stroke="{c["caption_edge"]}" stroke-width="13" stroke-linejoin="round">'
            f'{plain}</text><text {common} xml:space="preserve">{spans}</text>')


def resolve_say(words, audio, k):
    """One piece of speech -> cut points in the source, and its words with their times."""
    starts = cutlist.find(words, k["from"])
    if not starts:
        sys.exit(f"say: not found: {k['from']!r}")
    i0, _ = min(starts, key=lambda h: abs(words[h[0]]["start"] - k.get("near", 0)))
    ends = cutlist.find(words, k["to"], i0)
    if not ends:
        sys.exit(f"say: 'to' not found after 'from': {k['to']!r}")
    i1 = ends[0][1]
    start, end = cutlist.cut_points(words, i0, i1, audio)
    start, end = k.get("start_at", start), k.get("end_at", end)
    said = words[i0:i1 + 1]
    if k.get("caption"):
        shown = k["caption"].split()
        if len(shown) != len(said):
            sys.exit(f"caption has {len(shown)} words, the speech has {len(said)}: {k['caption']!r} / "
                     f"{' '.join(w['word'].strip() for w in said)!r}")
    else:
        shown = [w["word"].strip() for w in said]
    toks = []
    for t, w in zip(shown, said):
        a, b = max(w["start"], start) - start, min(w["end"], end) - start
        if t == "+" and toks:  # a spoken word with no text of its own ("deep seek" -> "Deepseek +")
            toks[-1]["end"] = b
        else:
            toks.append(dict(text=t.replace("*", ""), hi=t.startswith("*"), start=a, end=b))
    return dict(start=start, end=end, tokens=toks, text=" ".join(w["word"].strip() for w in said))


def chunk_captions(tokens):
    """Group words into short lines. Phrases end at punctuation and pauses; a phrase too long for one
    line is split into lines of about equal length, so no word is left on its own."""
    phrases, cur = [], []
    for i, t in enumerate(tokens):
        cur.append(t)
        nxt = tokens[i + 1] if i + 1 < len(tokens) else None
        last, length = t["text"][-1], sum(len(x["text"]) + 1 for x in cur)
        if (nxt is None or last in ".?!" or nxt["start"] - t["end"] > CAP_PAUSE
                or (last in ",:;" and length > 10)):  # a short "oh," or "I mean," stays with what follows
            phrases.append(cur)
            cur = []
    lines = []
    for ph in phrases:
        chars = sum(len(t["text"]) + 1 for t in ph)
        n = max(math.ceil((chars - 1) / CAP_CHARS), math.ceil(len(ph) / CAP_WORDS))
        cur, used, made = [], 0, 0
        for i, t in enumerate(ph):
            cur.append(t)
            used += len(t["text"]) + 1
            # break once this line has reached its share of the phrase, measured to the middle of the next word
            if i + 1 < len(ph) and made < n - 1 and used + len(ph[i + 1]["text"]) / 2 >= chars * (made + 1) / n:
                lines.append(cur)
                cur, made = [], made + 1
        lines.append(cur)
    out = []
    for i, ln in enumerate(lines):
        end = lines[i + 1][0]["start"] if i + 1 < len(lines) else ln[-1]["end"] + 0.35
        out.append(dict(start=ln[0]["start"], end=min(end, ln[-1]["end"] + 0.9),
                        tokens=[(t["text"], t["hi"]) for t in ln]))
    return out


def shot_filter(i, shot, dur, src_w, src_h):
    """ffmpeg filter for one shot: crop to the area needed, enlarge, then drift from "frame" to "to"."""
    ar = PIC_H / W
    (ax, ay, aw), (bx, by, bw) = shot["frame"], shot.get("to", shot["frame"])
    left, right = math.floor(min(ax - aw / 2, bx - bw / 2)), math.ceil(max(ax + aw / 2, bx + bw / 2))
    top, bot = math.floor(min(ay - aw * ar / 2, by - bw * ar / 2)), math.ceil(max(ay + aw * ar / 2, by + bw * ar / 2))
    if left < 0 or top < 0 or right > src_w or bot > src_h:
        sys.exit(f"shot at {shot.get('at')}: frame {shot['frame']} -> {shot.get('to')} covers x {left}..{right}, "
                 f"y {top}..{bot}, outside the {src_w}x{src_h} source")
    uw, uh = right - left, bot - top
    # work on a frame of the picture's shape that holds both ends of the drift (the padding is never in view),
    # enlarged so the tightest framing still has a full picture's worth of pixels
    ow = 2 * math.ceil(max(uw, uh / ar) / 2)
    oh = 2 * math.ceil(ow * ar / 2)
    px, py = (ow - uw) // 2, (oh - uh) // 2
    k = max(W / min(aw, bw), 1.0)
    fw, fh = 2 * math.ceil(ow * k / 2), 2 * math.ceil(oh * k / 2)
    kx, ky = fw / ow, fh / oh
    n = max(int(round(dur * FPS)), 1)
    p = f"min(on/{max(n - 1, 1)},1)"
    cx, cy = f"(({ax - left + px})+({bx - ax})*{p})", f"(({ay - top + py})+({by - ay})*{p})"
    hw = f"(({aw}+({bw - aw})*{p})/2)"
    x0, x1 = f"{kx:.6f}*({cx}-{hw})", f"{kx:.6f}*({cx}+{hw})"
    y0, y1 = f"{ky:.6f}*({cy}-{hw}*{ar:.6f})", f"{ky:.6f}*({cy}+{hw}*{ar:.6f})"
    # perspective samples between pixels, so a slow drift moves evenly (zoompan steps in whole pixels and shudders)
    return (f"[{i}:v]fps={FPS},crop={uw}:{uh}:{left}:{top},pad={ow}:{oh}:{px}:{py},"
            f"scale={fw}:{fh}:flags=lanczos,"
            f"perspective=x0='{x0}':y0='{y0}':x1='{x1}':y1='{y0}':x2='{x0}':y2='{y1}':x3='{x1}':y3='{y1}'"
            f":interpolation=cubic:eval=frame,scale={W}:{PIC_H}:flags=lanczos,"
            f"trim=duration={n / FPS:.4f},setpts=PTS-STARTPTS,setsar=1")


def check_frames(spec):
    """Every framing must stay inside spec["area"] (the part of the source worth showing, e.g. an app's
    viewport) and clear of each box in spec["avoid"] (e.g. the facecam corner). Returns the problems found."""
    area, avoid, ar, bad = spec.get("area"), spec.get("avoid", []), PIC_H / W, []
    for n, beat in enumerate(spec["beats"], 1):
        for shot in beat.get("show", []):
            if shot.get("source"):
                continue  # area and avoid describe the main source only
            for name in ("frame", "to"):
                if name not in shot:
                    continue
                cx, cy, w = shot[name]
                l, r, t, b = cx - w / 2, cx + w / 2, cy - w * ar / 2, cy + w * ar / 2
                where = f"beat {n}, shot at {shot.get('at')}, {name} {shot[name]} (x {l:.0f}..{r:.0f}, y {t:.0f}..{b:.0f})"
                if area and (l < area[0] or t < area[1] or r > area[0] + area[2] or b > area[1] + area[3]):
                    bad.append(f"{where} leaves the area {area}")
                for box in avoid:
                    if l < box[0] + box[2] and r > box[0] and t < box[1] + box[3] and b > box[1]:
                        bad.append(f"{where} overlaps {box}")
    return bad


def render_beat(n, beat, spec, brand, work, base, guides, captions=True):
    out = os.path.join(work, f"beat-{n:02d}.mkv")
    back = brand.c["background"].replace("#", "0x")
    if "card" in beat:
        dur = beat.get("seconds", 2.5)
        png = brand.png(card_svg(brand, beat["card"], guides), os.path.join(work, f"card-{n:02d}.png"))
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-loop", "1", "-framerate", str(FPS), "-t", f"{dur}", "-i", png,
                        "-f", "lavfi", "-t", f"{dur}", "-i", "anullsrc=r=48000:cl=stereo",
                        "-vf", f"fade=t=in:d=0.25,format=yuv420p", "-c:v", "libx264", "-preset", "veryfast",
                        "-crf", "12", "-g", "60", "-c:a", "pcm_s16le", out], check=True)
        return out
    says, pad = beat["_says"], beat.get("pad", 0.0)
    speech = sum(s["end"] - s["start"] for s in says)
    dur = speech + pad
    src = os.path.join(base, spec["source"])
    track = spec.get("audio_track", 0)
    face = beat["_face"]
    inputs, chains = [], []
    for s in says:
        inputs += ["-ss", f"{s['start']:.3f}", "-t", f"{s['end'] - s['start']:.3f}", "-i", src]
    k = len(says)
    # speech
    for i, s in enumerate(says):
        d = s["end"] - s["start"]
        chains.append(f"[{i}:a:{track}]afade=t=in:d=0.015,afade=t=out:st={max(d - 0.015, 0):.3f}:d=0.015,"
                      f"aresample=48000,aformat=channel_layouts=stereo[a{i}]")
    chains.append("".join(f"[a{i}]" for i in range(k)) + f"concat=n={k}:v=0:a=1,apad=pad_dur={pad:.3f}[a]")
    # picture
    shots = beat["show"]
    total_share = sum(s.get("share", 1) for s in shots)
    idx = k
    for j, shot in enumerate(shots):
        d = dur * shot.get("share", 1) / total_share
        path = os.path.join(base, shot["source"]) if shot.get("source") else src
        sw, sh = (int(v) for v in subprocess.check_output(
            ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height",
             "-of", "csv=p=0", path]).decode().strip().split(",")[:2])
        if shot.get("still"):
            still = os.path.join(work, f"still-{n:02d}-{j}.png")
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-ss", f"{shot['at']:.3f}", "-i", path,
                            "-frames:v", "1", still], check=True)
            inputs += ["-loop", "1", "-framerate", str(FPS), "-t", f"{d + 0.2:.3f}", "-i", still]
        else:
            inputs += ["-ss", f"{shot['at']:.3f}", "-t", f"{d + 0.2:.3f}", "-i", path]
        chains.append(shot_filter(idx, shot, d, sw, sh) + f"[s{j}]")
        idx += 1
    chains.append("".join(f"[s{j}]" for j in range(len(shots))) + f"concat=n={len(shots)}:v=1:a=0[pic]")
    chains.append(f"color=c={back}:s={W}x{H}:r={FPS}:d={dur:.3f}[bg];[bg][pic]overlay=0:{PIC_Y}:shortest=0[v0]")
    last = "v0"
    # facecam inset, cut with the speech
    if face:
        fx, fy, fw, fh = face
        bx, by, bw, bh = spec["facecam"]["box"]
        for i in range(k):
            chains.append(f"[{i}:v]fps={FPS},crop={bw}:{bh}:{bx}:{by},scale={fw}:{fh}:flags=lanczos,setsar=1[f{i}]")
        mask = brand.png(f'<rect width="{fw}" height="{fh}" fill="black"/><rect width="{fw}" height="{fh}" rx="22" '
                         f'fill="white"/>', os.path.join(work, f"mask-{fw}x{fh}.png"), fw, fh)
        inputs += ["-i", mask]
        chains.append("".join(f"[f{i}]" for i in range(k)) + f"concat=n={k}:v=1:a=0,"
                      f"tpad=stop_mode=clone:stop_duration={pad + 0.5:.3f},format=rgba[fc];"
                      f"[{idx}:v]format=gray[m];[fc][m]alphamerge[fcm];[{last}][fcm]overlay={fx}:{fy}:shortest=0[v1]")
        last, idx = "v1", idx + 1
    # label
    label = brand.png(label_svg(brand, beat.get("label", {}), spec.get("footnote", ""), face, guides),
                      os.path.join(work, f"label-{n:02d}.png"))
    inputs += ["-i", label]
    chains.append(f"[{last}][{idx}:v]overlay=0:0[v2]")
    last, idx = "v2", idx + 1
    # captions
    t0 = 0.0
    for si, s in enumerate(says if captions else []):
        for ci, cap in enumerate(chunk_captions(s["tokens"])):
            png = brand.png(caption_svg(brand, cap["tokens"]), os.path.join(work, f"cap-{n:02d}-{si}-{ci}.png"))
            inputs += ["-i", png]
            a, b = t0 + cap["start"], min(t0 + cap["end"], dur)
            chains.append(f"[{last}][{idx}:v]overlay=0:0:enable='between(t,{a:.3f},{b:.3f})'[c{idx}]")
            beat["_captions"].append(dict(start=round(a, 2), end=round(b, 2), text=" ".join(t for t, _ in cap["tokens"])))
            last, idx = f"c{idx}", idx + 1
        t0 += s["end"] - s["start"]
    chains.append(f"[{last}]trim=duration={dur:.3f},format=yuv420p[v]")
    subprocess.run(["ffmpeg", "-v", "error", "-y", *inputs, "-filter_complex", ";".join(chains),
                    "-map", "[v]", "-map", "[a]", "-t", f"{dur:.3f}", "-r", str(FPS), "-c:v", "libx264",
                    "-preset", "veryfast", "-crf", "12", "-g", "60", "-c:a", "pcm_s16le", "-ar", "48000", out],
                   check=True)
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("spec"); ap.add_argument("out")
    ap.add_argument("--brand", required=True)
    ap.add_argument("--workdir")
    ap.add_argument("--only", type=int, help="render just this beat (1-based) to check it")
    ap.add_argument("--guides", action="store_true", help="tint the areas phone apps cover")
    ap.add_argument("--no-captions", action="store_true", help="leave the captions off (for a cover frame, or to caption in the app)")
    ap.add_argument("--loudness", type=float, default=-14.0, help="integrated loudness target in LUFS")
    a = ap.parse_args()
    base = cutlist.spec_base(a.spec)
    spec = json.load(open(a.spec, encoding="utf-8"))
    brand = Brand(a.brand)
    work = a.workdir or os.path.join(os.path.dirname(os.path.abspath(a.out)), "work", "vertical")
    os.makedirs(work, exist_ok=True)
    problems = check_frames(spec)
    if problems:
        sys.exit("\n".join(problems))
    words = cutlist.flat_words(json.load(open(os.path.join(base, spec["transcript"]), encoding="utf-8")))
    audio = cutlist.Audio(os.path.join(base, spec["audio"])) if spec.get("audio") else None

    keeps, t, kn = [], 0.0, 0
    for n, beat in enumerate(spec["beats"], 1):
        beat["_captions"] = []
        if "card" in beat:
            beat["_start"] = t
            t += beat.get("seconds", 2.5)
            continue
        beat["_says"] = [resolve_say(words, audio, k) for k in beat["say"]]
        beat["_face"] = None
        if spec.get("facecam") and beat.get("facecam", True):
            bx, by, bw, bh = spec["facecam"]["box"]
            fw = 2 * round(spec["facecam"].get("width", 280) / 2)
            fh = 2 * round(fw * bh / bw / 2)
            beat["_face"] = (W - 24 - fw, PIC_Y + 24, fw, fh)
        beat["_start"] = t
        section = beat.get("label", {}).get("title", f"beat {n}")
        for s in beat["_says"]:
            kn += 1
            keeps.append(dict(n=kn, section=section, start=round(s["start"], 3), end=round(s["end"], 3),
                              seconds=round(s["end"] - s["start"], 2), out_start=round(t, 2), text=s["text"]))
            t += s["end"] - s["start"]
        t += beat.get("pad", 0.0)
    for k in keeps:
        print(f"#{k['n']:02d} {k['section'][:22]:<22} {cutlist.tc(k['start'])}-{cutlist.tc(k['end'])} "
              f"{k['seconds']:5.1f}s  at {k['out_start']:5.1f}  {k['text']}")
    print(f"TOTAL {t:.1f}s in {len(spec['beats'])} beats")

    todo = [(n, b) for n, b in enumerate(spec["beats"], 1) if a.only in (None, n)]
    with ThreadPoolExecutor(max_workers=4) as ex:
        paths = list(ex.map(lambda nb: render_beat(nb[0], nb[1], spec, brand, work, base, a.guides, not a.no_captions), todo))
    # Card-only exports already contain the intended silence.
    normalize = ["-af", f"loudnorm=I={a.loudness}:TP=-1.5:LRA=11"] if any("card" not in beat for _, beat in todo) else []
    subprocess.run(["ffmpeg", "-v", "error", "-y", *cutlist.concat_input(work, paths),
                    "-c:v", "libx264", "-preset", "slow", "-crf", "17", "-pix_fmt", "yuv420p", "-r", str(FPS),
                    *normalize, "-c:a", "aac", "-b:a", "192k", "-ar", "48000",
                    "-movflags", "+faststart", a.out], check=True)
    captions = [dict(c, start=round(c["start"] + b["_start"], 2), end=round(c["end"] + b["_start"], 2))
                for b in spec["beats"] for c in b["_captions"]]
    json.dump(dict(total_seconds=round(t, 1), keeps=keeps, captions=captions),
              open(a.out + ".resolved.json", "w", encoding="utf-8"), indent=1)
    print(a.out, f"{seconds_of(a.out):.1f}s")


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes default to a narrower code page
    main()
