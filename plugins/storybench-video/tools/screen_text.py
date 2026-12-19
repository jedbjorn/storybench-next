#!/usr/bin/env python3
"""Read the on-screen text of a screen recording, with positions, to find and blur personal details.

    screen_text.py read  VIDEO DUMP.json [--fps 3] [--ignore X:Y:W:H[@FROM-TO] ...] [--start T] [--end T]
                         [--threshold 12] [--margin 32] [--full-share 0.5] [--workers N] [--lang eng]
    screen_text.py find  DUMP.json --pattern REGEX [--pattern REGEX ...] [--gap 3] [--brief 3] [--expect-hits]
    screen_text.py boxes DUMP.json [DUMP.json ...] -o OUT.json --pattern REGEX [...] [--pad 6] [--pad-x 0] [--min-size 32]
                         [--pad-time 0.4] [--cover words|line] [--clip FROM TO] [--gap 3]
    screen_text.py show  DUMP.json [--from T] [--to T] [--all] [--positions] [--region X:Y:W:H] [--min-conf N]
                         [--settle 2] [--short]
    screen_text.py audit VIDEO [--dump DUMP.json] [--expect hits|clean] [--boxes BOXES.json] [--pattern REGEX ...]
                         [--control REGEX] [--profile channel.json] [--ignore X:Y:W:H[@FROM-TO] ...] [--lang LANG]
                         [--fps 3] [--dense-fps 30] [--dense-pad 1.0] [--workdir work] [--no-dense] [--wide]

read   samples FPS frames a second, inverts and doubles each one (small light-on-dark text is otherwise
       missed) and reads it with tesseract (--psm 11, one process per core, OMP_THREAD_LIMIT=1). A frame is
       compared with what was last read, on a grayscale copy at 1/8 size: only the rows of the screen that
       changed are read again (as full-width strips, MARGIN px taller each way), the rest keeps its words,
       and a frame with no change is not read at all. When the strips cover more than FULL_SHARE of the
       height the whole frame is read. --ignore leaves a region out of the comparison (a facecam corner; a
       time range after @ limits it, e.g. 1435:807:485:273@2:10-); it is still read along with any strip
       that crosses it. --threshold is the gray-level change, on the 1/8 copy, that counts as a change.
find   prints, per pattern (case-insensitive), each stretch of time a match is on screen: first and last
       sample it was read in, how many samples in between read it, its text and box. Matching runs on lines
       rebuilt from the words, so a match may span words ("Springfield 12345"); the box covers the matching
       words only. A match that moves (scrolling) is followed; its box is then the area it travelled over.
       --gap (seconds) joins a stretch across samples where the match was not read at the same place: text
       recognition misreads a word now and then ("M seille") while it stays on screen. For the same reason
       a stretch is widened, by up to GAP, over the samples just before and after it in which a line much
       like its own sits in the same place (counted apart as misread). A match read in at
       most BRIEF samples (a menu, a suggestion list) may have been elsewhere, or had company, between
       samples: find prints the read commands that go over those seconds at every frame (--fps 30); give
       boxes all the dumps. Nothing on screen for less than a sample interval is certain to be sampled.
       --expect-hits turns the exit code round: 0 when something is found. Use it on the untouched
       recording first: if the search finds nothing there, it is blind, and a clean result on the masked
       copy means nothing.
boxes  writes the matches as a box list for mask.py: [{"from", "to", "x", "y", "w", "h", "what"}], seconds
       and pixels of the source. Each box is padded by PAD px (PAD + PAD_X left and right) and PAD_TIME
       seconds each side (at least one sample interval; never before 0). Between two samples where a match
       moved, the box covers both positions. Before its first and after its last sample the box also
       covers one step further along its path, when it was moving or when the words around it show the
       page scrolling at that moment. Boxes that overlap in place and time are merged when that
       blurs little extra. --cover line blurs the whole rebuilt line instead of the matching words.
       Boxes are at least MIN_SIZE px each way: ffmpeg's gblur (mask.py) leaves bright green streaks in
       a blurred crop under about 32 px tall.
       --clip FROM TO keeps the boxes within FROM..TO and shifts them to start at 0, for an excerpt cut
       from the source at FROM. Several dumps (a whole read and dense re-reads of parts) give one list.
show   prints what was read between two times as lines of text: the screen at the first sample, then the
       lines that appear (+) and go (-). Re-reads spell lines a little differently, so a line counts as
       new only if it was not read in the last SETTLE seconds, and as gone once it has not been read for
       that long. Lines under 3 letters or digits are left out (--short keeps them); --all prints the
       whole screen at each change instead. Times are seconds or [h:]m:ss.
audit  does the search and the proof in one call and prints a short answer. It finds channel.json (--profile,
       else in VIDEO's folder or above it, else in the current folder) and searches every privacy.hide and
       privacy.ask pattern in it, plus any --pattern. --ignore and --lang default to the profile's facecam
       box and screen language; a flag on the command line wins. With no profile and no --pattern it stops.
       1. It reads VIDEO, unless --dump names a dump that exists and is newer than VIDEO: then that dump is
          used as it is. The dump goes to --dump, else to WORKDIR/screen-text-NAME.json.
       2. It finds every pattern, as find does.
       3. It proves the reader can see. The control is a plain word that the dump shows in the most samples
          and that no pattern matches (six letters or more; or give --control REGEX). If the control is not
          found the result is FAILED, whatever else was found.
       4. It reads again at --dense-fps (30), unless --no-dense: the seconds around every match seen in only
          a few samples, and with --boxes (a mask.py box list) DENSE-PAD seconds either side of the start
          and end of every box. Ranges that overlap are joined. The dense dumps go to WORKDIR/dense/ and are
          searched with the same patterns. The dense line names them on one line, ready to give to boxes.
       5. --wide also lists shapes that often mean a personal detail: an @, e-mail-like text, long key-like
          strings, phone-like numbers, paths with a user folder (/home/NAME, C:\\Users\\NAME). They never
          decide the result. A person looks at them.
       It prints one line per pattern with the times of its stretches (the first 8, then a count), the
       control, the dense line and the RESULT: FOUND, CLEAN or FAILED. The matched text is not printed. The
       full list, with text and boxes as find prints them, goes to WORKDIR/audit-NAME.txt: keep it private.
       --expect hits (the default) is for the untouched recording: exit 0 when the control is found, and
       each hide pattern not found is said so (it is not there, or the search cannot see it). --expect clean
       is for the blurred copy, a cut or a published file: exit 0 only when no pattern has a stretch (dense
       ones too) and the control is found, else 1. Exit 2 is a setup problem: no profile and no pattern, a
       video that cannot be read, a pattern that does not compile.

DUMP.json: {"video", "fps", "width", "height", "duration", "ignore", "stats", "frames": [{"t", "read",
"words"}, ...]}. Each word is [x, y, w, h, confidence 0-100, text] in source pixels. "read" is "full", a
list of [y0, y1] strips read again, or absent; a frame without "words" shows the words of the one before.
Needs ffmpeg and tesseract. Proof that a blur worked: read the masked copy and find nothing with
--expect-hits on the same patterns that find something in the source.
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from difflib import SequenceMatcher

SCALE = 8          # the comparison copy is 1/SCALE of the frame each way
INVERT = bytes(255 - i for i in range(256))


# ---------- small helpers ----------

def parse_time(s):
    s = s.strip()
    if not s:
        return None
    t = 0.0
    for part in s.split(":"):
        t = t * 60 + float(part)
    return t


def fmt(t):
    h, rest = divmod(t, 3600)
    m, s = divmod(rest, 60)
    return (f"{int(h)}:{int(m):02d}:{s:04.1f}" if h else f"{int(m):02d}:{s:04.1f}")


def parse_region(s):
    x, y, w, h = (int(float(v)) for v in s.split(":"))
    return x, y, w, h


def parse_ignore(s):
    rect, _, span = s.partition("@")
    lo, hi = (None, None)
    if span:
        a, _, b = span.partition("-")
        lo, hi = parse_time(a), parse_time(b)
    return {"rect": list(parse_region(rect)), "from": lo, "to": hi}


def union(a, b):
    x0, y0 = min(a[0], b[0]), min(a[1], b[1])
    x1, y1 = max(a[0] + a[2], b[0] + b[2]), max(a[1] + a[3], b[1] + b[3])
    return (x0, y0, x1 - x0, y1 - y0)


def intersects(a, b, slack=0):
    return (a[0] - slack < b[0] + b[2] and b[0] - slack < a[0] + a[2] and
            a[1] - slack < b[1] + b[3] and b[1] - slack < a[1] + a[3])


def read_exact(f, n):
    buf = bytearray(n)
    view, got = memoryview(buf), 0
    while got < n:
        k = f.readinto(view[got:])
        if not k:
            return None
        got += k
    return buf


# ---------- read ----------

def ocr_strip(strip, width, height, y0, psm, lang):
    """Invert and double a strip of gray pixels, read it with tesseract, return words in frame pixels."""
    inv = strip.translate(INVERT)
    wide = bytearray(2 * len(inv))
    wide[0::2] = inv
    wide[1::2] = inv
    row = 2 * width
    img = bytearray(4 * width * height)
    for r in range(height):
        src = wide[r * row:(r + 1) * row]
        img[2 * r * row:(2 * r + 1) * row] = src
        img[(2 * r + 1) * row:(2 * r + 2) * row] = src
    cmd = ["tesseract", "stdin", "stdout", "--psm", str(psm)] + (["-l", lang] if lang else []) + ["tsv"]
    run = subprocess.run(cmd, input=b"P5\n%d %d\n255\n" % (row, 2 * height) + img, capture_output=True,
                         env=dict(os.environ, OMP_THREAD_LIMIT="1"))
    if run.returncode:   # an unread strip must not pass for an empty one
        raise RuntimeError(f"tesseract failed: {run.stderr.decode('utf-8', 'replace').strip()[:300]}")
    out = run.stdout.decode("utf-8", "replace")
    words = []
    for line in out.splitlines()[1:]:
        f = line.split("\t")
        if len(f) < 12 or f[0] != "5" or not f[11].strip():
            continue
        left, top, w, h = (int(v) for v in f[6:10])
        x, y = left // 2, top // 2 + y0
        words.append([x, y, (left + w + 1) // 2 - x, (top + h + 1) // 2 + y0 - y,
                      round(float(f[10])), f[11].strip()])
    return words


class Comparer:
    """Finds the rows of the 1/8 copy that differ from the reference by more than the threshold.

    Pixels are spread into 16-bit lanes of one big integer, so a whole frame is compared in a few
    integer operations: lane = a - b + 0x7FFF - T has bit 15 set exactly when a - b > T."""

    def __init__(self, sw, sh, threshold):
        self.sw, self.sh, self.n = sw, sh, sw * sh
        k = 0x7FFF - threshold
        self.k = int.from_bytes(bytes([k & 0xFF, k >> 8]) * self.n, "little")
        self.masks = {}

    def lanes(self, small):
        b = bytearray(2 * self.n)
        b[0::2] = small
        return int.from_bytes(b, "little")

    def mask(self, rects):
        key = tuple(map(tuple, rects))
        if key not in self.masks:
            m = bytearray(b"\x00\x80" * self.n)
            for x, y, w, h in rects:
                x0, x1 = max(0, x // SCALE), min(self.sw, -(-(x + w) // SCALE))
                for r in range(max(0, y // SCALE), min(self.sh, -(-(y + h) // SCALE))):
                    m[2 * (r * self.sw + x0):2 * (r * self.sw + x1)] = bytes(2 * (x1 - x0))
            self.masks[key] = int.from_bytes(m, "little")
        return self.masks[key]

    def changed_rows(self, cur, ref, mask):
        f = (((cur + self.k) - ref) | ((ref + self.k) - cur)) & mask
        if not f:
            return []
        flags = f.to_bytes(2 * self.n, "little")[1::2]
        return [r for r in range(self.sh) if flags.find(b"\x80", r * self.sw, (r + 1) * self.sw) >= 0]


def strips_for(rows, sy, margin, height):
    out = []
    for r in rows:
        y0, y1 = max(0, int(r * sy) - margin), min(height, int((r + 1) * sy + 0.999) + margin)
        if out and y0 <= out[-1][1]:
            out[-1][1] = max(out[-1][1], y1)
        else:
            out.append([y0, y1])
    return out


def merge_strip(prev, strips_words, height):
    """Words of a frame where only some strips were read again."""
    keep = [w for w in prev if not any(y0 <= w[1] and w[1] + w[3] <= y1 for (y0, y1), _ in strips_words)]
    for (y0, y1), words in strips_words:
        for w in words:   # a word cut by the strip's edge belongs to the words kept from before
            if (y0 > 0 and w[1] <= y0 + 1) or (y1 < height and w[1] + w[3] >= y1 - 1):
                continue
            keep.append(w)
    return keep


def read_video(a, quiet=False):
    """Sample and read a video as cmd_read does, write the dump to a.dump and return it."""
    started = time.time()
    probe = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                            "stream=width,height:format=duration", "-of", "json", a.video],
                           capture_output=True, text=True, check=True, encoding="utf-8")
    info = json.loads(probe.stdout)
    width, height = info["streams"][0]["width"], info["streams"][0]["height"]
    duration = float(info["format"].get("duration", 0) or 0)
    start = a.start or 0.0
    end = min(a.end, duration) if a.end else duration
    sw, sh = width // SCALE, height // SCALE
    sy = height / sh
    ignores = []
    for g in (parse_ignore(s) for s in a.ignore):
        x, y, w, h = g["rect"]   # clip to the frame; a profile's facecam box can lie outside a vertical Short
        x0, y0, x1, y1 = max(0, x), max(0, y), min(width, x + w), min(height, y + h)
        if x1 <= x0 or y1 <= y0:
            print(f"  ignore {x}:{y}:{w}:{h} is outside the {width}x{height} frame; dropped", file=sys.stderr)
            continue
        ignores.append(dict(g, rect=[x0, y0, x1 - x0, y1 - y0]))
    frame_bytes = width * height

    cmd = ["ffmpeg", "-v", "error", "-nostdin"] + (["-ss", str(start)] if start else [])
    cmd += (["-t", str(end - start)] if a.end else []) + ["-i", a.video]
    # round=up: sample n is the frame at n/fps (the default keeps one up to half an interval later)
    # The frame and its small copy come as one picture, the copy padded to the same width and stacked
    # underneath, so a single pipe carries both (a second pipe cannot be handed to ffmpeg on Windows).
    cmd += ["-filter_complex", f"[0:v]fps={a.fps}:round=up,format=gray,split[big][s];"
                               f"[s]scale={sw}:{sh}:flags=area,pad={width}:{sh}:0:0[small];[big][small]vstack[out]",
            "-map", "[out]", "-f", "rawvideo", "pipe:1"]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE)

    comparer = Comparer(sw, sh, a.threshold)
    workers = a.workers or max(2, (os.cpu_count() or 4) - 2)
    pool = ThreadPoolExecutor(max_workers=workers)
    slots = threading.BoundedSemaphore(workers * 3)

    def submit(strip, y0, y1):
        slots.acquire()
        fut = pool.submit(ocr_strip, strip, width, y1 - y0, y0, a.psm, a.lang)
        fut.add_done_callback(lambda _: slots.release())
        return fut

    plans, ref_small, ref = [], None, None
    n_full = n_part = rows_read = 0
    next_report = 60.0
    i = 0
    while True:
        stacked = read_exact(proc.stdout, frame_bytes + width * sh)
        if stacked is None:
            break
        big = stacked[:frame_bytes]
        small = b"".join(stacked[y:y + sw] for y in range(frame_bytes, len(stacked), width))
        t = round(start + i / a.fps, 3)
        cur = comparer.lanes(small)
        if ref is None:
            strips = [[0, height]]
        else:
            active = [g["rect"] for g in ignores
                      if (g["from"] is None or t >= g["from"]) and (g["to"] is None or t < g["to"])]
            rows = comparer.changed_rows(cur, ref, comparer.mask(active))
            strips = strips_for(rows, sy, a.margin, height)
            if sum(y1 - y0 for y0, y1 in strips) > a.full_share * height:
                strips = [[0, height]]
        if not strips:
            plans.append((t, None))
        elif strips == [[0, height]]:
            plans.append((t, [((0, height), submit(bytes(big), 0, height))]))
            ref_small, n_full, rows_read = bytearray(small), n_full + 1, rows_read + height
        else:
            plans.append((t, [((y0, y1), submit(bytes(big[y0 * width:y1 * width]), y0, y1)) for y0, y1 in strips]))
            n_part += 1
            for y0, y1 in strips:
                rows_read += y1 - y0
                r0, r1 = -(-y0 // sy), int(y1 // sy)   # comparison rows wholly inside the strip
                ref_small[int(r0) * sw:r1 * sw] = small[int(r0) * sw:r1 * sw]
        if strips:
            ref = comparer.lanes(ref_small)
        i += 1
        if not quiet and t - start >= next_report:
            print(f"\r  {fmt(t)} of {fmt(end)}, {n_full + n_part} of {i} frames read", end="", file=sys.stderr)
            next_report += 60.0
    proc.stdout.close()
    proc.wait()
    if not quiet:
        print(file=sys.stderr)
    if proc.returncode:
        sys.exit(f"ffmpeg failed ({proc.returncode})")

    frames, words = [], []
    for t, plan in plans:
        if plan is None:
            frames.append({"t": t})
            continue
        got = [(span, fut.result()) for span, fut in plan]
        if plan[0][0] == (0, height):
            words, read = got[0][1], "full"
        else:
            words, read = merge_strip(words, got, height), [list(span) for span, _ in got]
        words.sort(key=lambda w: (w[1], w[0]))
        frames.append({"t": t, "read": read, "words": words})
    pool.shutdown()

    n = len(frames)
    stats = {"sampled": n, "read_full": n_full, "read_part": n_part,
             "share_of_frames_read": round((n_full + n_part) / max(n, 1), 4),
             "share_of_pixels_read": round(rows_read / max(n * height, 1), 4),
             "seconds": round(time.time() - started, 1), "workers": workers}
    dump = {"video": os.path.basename(a.video), "fps": a.fps, "width": width, "height": height,
            "start": start, "duration": round(end, 3), "threshold": a.threshold, "margin": a.margin,
            "ignore": ignores, "stats": stats, "frames": frames}
    with open(a.dump, "w", encoding="utf-8") as f:
        json.dump(dump, f, separators=(",", ":"), ensure_ascii=False)
    return dump


def cmd_read(a):
    dump = read_video(a)
    stats = dump["stats"]
    n, n_full, n_part = stats["sampled"], stats["read_full"], stats["read_part"]
    print(f"{n} frames sampled at {a.fps}/s; {n_full + n_part} recognised ({100 * stats['share_of_frames_read']:.1f}%): "
          f"{n_full} whole, {n_part} in strips; {100 * stats['share_of_pixels_read']:.1f}% of the pixels; "
          f"{stats['seconds']} s -> {a.dump}")


# ---------- dump, lines, matches ----------

def load(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def frames_of(dump):
    """(index, t, words, changed) for every sample; changed is False when the words are the previous ones."""
    words = []
    for i, fr in enumerate(dump["frames"]):
        changed = "words" in fr
        if changed:
            words = fr["words"]
        yield i, fr["t"], words, changed


def lines_of(words, min_conf=None, region=None):
    """Rebuild lines: words that share a row and sit close together. Returns [(text, words, spans)]."""
    ws = [w for w in words if (min_conf is None or w[4] >= min_conf) and (region is None or intersects(w, region))]
    rows = []
    for w in sorted(ws, key=lambda w: w[1] + w[3] / 2):
        cy, home = w[1] + w[3] / 2, None
        for row in reversed(rows):
            if row["cy"] < cy - 80:
                break
            overlap = min(row["y1"], w[1] + w[3]) - max(row["y0"], w[1])
            if overlap >= 0.5 * min(w[3], row["y1"] - row["y0"]):
                home = row
                break
        if home is None:
            rows.append({"cy": cy, "y0": w[1], "y1": w[1] + w[3], "words": [w]})
        else:
            home["words"].append(w)
    lines = []
    for row in rows:
        seg = []
        for w in sorted(row["words"], key=lambda w: w[0]):
            if seg:
                p = seg[-1]
                if w[0] - (p[0] + p[2]) > 1.5 * max(p[3], w[3], 6):
                    lines.append(seg)
                    seg = []
            seg.append(w)
        lines.append(seg)
    out = []
    for seg in lines:
        spans, pos = [], 0
        for w in seg:
            spans.append((pos, pos + len(w[5])))
            pos += len(w[5]) + 1
        out.append((" ".join(w[5] for w in seg), seg, spans))
    out.sort(key=lambda l: (l[1][0][1], l[1][0][0]))
    return out


def bbox(words):
    b = tuple(words[0][:4])
    for w in words[1:]:
        b = union(b, w[:4])
    return b


def matches_in(words, patterns):
    found = []
    for text, seg, spans in lines_of(words):
        for p, rx in enumerate(patterns):
            for m in rx.finditer(text):
                hit = [w for w, (s, e) in zip(seg, spans) if s < max(m.end(), m.start() + 1) and e > m.start()]
                if hit:
                    found.append({"p": p, "text": " ".join(w[5] for w in hit), "box": bbox(hit),
                                  "line": bbox(seg), "ltext": text})
    return found


def norm(s):
    return re.sub(r"\W", "", s.lower())


def similar(a, b):
    """Most of the shorter line is found in the longer one (a line may pick up a neighbour)."""
    a, b = norm(a), norm(b)
    if not a or not b:
        return a == b
    common = sum(m.size for m in SequenceMatcher(None, a, b, autojunk=False).get_matching_blocks())
    return common >= 0.9 * min(len(a), len(b))


def content_shift(before, after, box):
    """How the content around a box moved from one sample to the next (scrolling), from the words both
    show once; (0, 0) when nothing near it is seen moving."""
    near = (box[0] - 400, 0, box[2] + 800, 10 ** 6)
    ones = []
    for ws in (before, after):
        ws = [w for w in ws if len(w[5]) >= 4 and w[4] >= 50 and intersects(w, near)]
        c = Counter(w[5] for w in ws)
        ones.append({w[5]: w for w in ws if c[w[5]] == 1})
    moves = [(b[0] - a[0], b[1] - a[1]) for k, a in ones[0].items()
             if (b := ones[1].get(k)) and abs(b[2] - a[2]) <= 3 and (abs(b[0] - a[0]) > 3 or abs(b[1] - a[1]) > 3)]
    best = max(((sum(1 for n in moves if abs(n[0] - m[0]) <= 3 and abs(n[1] - m[1]) <= 3), m) for m in moves),
               default=(0, (0, 0)))
    return best[1] if best[0] >= 3 else (0, 0)


def tracks_of(dump, patterns, gap):
    """Follow each match from sample to sample; a track is one stretch of one match on screen.
    Each track also gets "shift_in"/"shift_out": how the page moved just before it was first read and
    just after it was last read, so a box can follow a detail that scrolled in or out between samples."""
    max_skip = max(1, round(gap * dump["fps"]))
    done, live, cached, every = [], [], [], []
    for i, t, words, changed in frames_of(dump):
        every.append(words)
        if changed:
            cached = matches_in(words, patterns)
        live_now = []
        for tr in live:
            if i - tr["obs"][-1]["i"] > max_skip:
                done.append(tr)
            else:
                live_now.append(tr)
        live = live_now
        pairs = []
        for mi, m in enumerate(cached):
            for ti, tr in enumerate(live):
                last = tr["obs"][-1]
                if last["p"] != m["p"]:
                    continue
                # the same text on a similar line, shifted along one axis, is the same match scrolling
                same = norm(last["text"]) == norm(m["text"]) and similar(last["ltext"], m["ltext"])
                if intersects(last["box"], m["box"], 4) or (same and (intersects(
                        (last["box"][0], 0, last["box"][2], 1), (m["box"][0], 0, m["box"][2], 1)) or intersects(
                        (0, last["box"][1], 1, last["box"][3]), (0, m["box"][1], 1, m["box"][3])))):
                    d = abs(last["box"][0] - m["box"][0]) + abs(last["box"][1] - m["box"][1]) + (0 if same else 1000)
                    pairs.append((d, mi, ti))
        used_m, used_t = set(), set()
        for d, mi, ti in sorted(pairs):
            if mi in used_m or ti in used_t:
                continue
            used_m.add(mi), used_t.add(ti)
            live[ti]["obs"].append(dict(cached[mi], i=i, t=t))
        for mi, m in enumerate(cached):
            if mi not in used_m:
                live.append({"p": m["p"], "obs": [dict(m, i=i, t=t)]})
    done += live
    lines_at = {}

    def misread(k, o):
        """At sample k, the line of observation o in the same place, read too badly for the pattern."""
        if k not in lines_at:
            lines_at[k] = lines_of(every[k])
        for text, seg, _ in lines_at[k]:
            if intersects(bbox(seg), o["line"], 4) and similar(text, o["ltext"]):
                return dict(o, i=k, t=dump["frames"][k]["t"], ltext=text, near=True)
        return None

    for tr in done:   # widen each stretch over neighbouring samples that hold its line, misread
        for step in (-1, 1):
            for _ in range(max_skip):
                end = tr["obs"][0] if step < 0 else tr["obs"][-1]
                k = end["i"] + step
                o = misread(k, end) if 0 <= k < len(every) else None
                if o is None:
                    break
                tr["obs"].insert(0, o) if step < 0 else tr["obs"].append(o)
    for tr in done:
        first, last = tr["obs"][0], tr["obs"][-1]
        tr["shift_in"] = content_shift(every[first["i"] - 1], every[first["i"]], first["box"]) if first["i"] else (0, 0)
        tr["shift_out"] = (content_shift(every[last["i"]], every[last["i"] + 1], last["box"])
                           if last["i"] + 1 < len(every) else (0, 0))
    done.sort(key=lambda tr: (tr["obs"][0]["t"], tr["p"]))
    return done


def track_text(tr):
    return Counter(o["text"] for o in tr["obs"]).most_common(1)[0][0]


def compile_patterns(pats):
    return [re.compile(p, re.I) for p in pats]


# ---------- find ----------

def describe_track(tr, label, fps):
    """The line find prints for one stretch (and the line it matched), and how many samples it spans."""
    obs = tr["obs"]
    t0, t1 = obs[0]["t"], obs[-1]["t"]
    span = round((t1 - t0) * fps) + 1
    area = bbox([o["box"] for o in obs])
    moved = any(o["box"][:2] != obs[0]["box"][:2] for o in obs)
    x, y, w, h = obs[0]["box"]
    where = f"x {x}-{x + w} y {y}-{y + h}"
    if moved:
        lx, ly, lw, lh = obs[-1]["box"]
        where += f" .. x {lx}-{lx + lw} y {ly}-{ly + lh} (moves; covers x {area[0]}-{area[0] + area[2]} y {area[1]}-{area[1] + area[3]})"
    read = [o for o in obs if not o.get("near")]
    texts = Counter(o["text"] for o in read)
    variants = "" if len(texts) == 1 else f"  also read as: {', '.join(repr(k) for k in list(texts)[1:4])}"
    line = Counter(o["ltext"] for o in read).most_common(1)[0][0]
    near = [o for o in obs if o.get("near")]
    near = (f"; {len(near)} more where its line is there but misread, e.g. {near[0]['ltext'][:60]!r}"
            if near else "")
    return (f"{fmt(t0)} - {fmt(t1)}  ({t0:.2f}-{t1:.2f} s)  /{label}/  {track_text(tr)!r}  {where}  "
            f"matched in {len(read)} of {span} samples{near}{variants}\n    line: {line[:160]!r}"), span


def merge_spans(spans):
    out = []
    for lo, hi in sorted(spans):
        if out and lo <= out[-1][1]:
            out[-1][1] = max(out[-1][1], hi)
        else:
            out.append([lo, hi])
    return out


def cmd_find(a):
    dump = load(a.dump)
    patterns = compile_patterns(a.pattern)
    tracks = tracks_of(dump, patterns, a.gap)
    step = 1 / dump["fps"]
    brief = []
    for tr in tracks:
        obs = tr["obs"]
        text, span = describe_track(tr, a.pattern[tr["p"]], dump["fps"])
        print(text)
        if span <= a.brief and dump["fps"] < 30:
            brief.append((max(0.0, obs[0]["t"] - 2), obs[-1]["t"] + 2))
    print(f"{len(tracks)} stretches; {len(dump['frames'])} samples at {step:.3f} s")
    if brief:   # on screen for a moment: it may have been elsewhere between samples, or there may be more
        spans = merge_spans(brief)
        print("Brief stretches; read them at every frame and give boxes both dumps:")
        ign = " ".join("--ignore " + ":".join(map(str, g["rect"])) + (
            "" if g["from"] is None and g["to"] is None else
            f"@{'' if g['from'] is None else g['from']}-{'' if g['to'] is None else g['to']}")
            for g in dump.get("ignore", []))
        for k, (lo, hi) in enumerate(spans):
            print(f"  screen_text.py read VIDEO dense-{k + 1}.json --fps 30 --start {lo:.1f} --end {hi:.1f} {ign}".rstrip())
    sys.exit(0 if bool(tracks) == a.expect_hits else 1)


# ---------- boxes ----------

def shift(box, dx, dy):
    return (box[0] + dx, box[1] + dy, box[2], box[3])


def track_boxes(tr, cover, pad_t, dump):
    obs = tr["obs"]
    key = "line" if cover == "line" else "box"
    bs = [o[key] for o in obs]
    segs = []

    def moving(b0, b1):
        return abs(b0[0] - b1[0]) > 4 or abs(b0[1] - b1[1]) > 4

    first, last = bs[0], bs[-1]
    if len(bs) > 1 and moving(bs[0], bs[1]):
        first = union(bs[0], shift(bs[0], bs[0][0] - bs[1][0], bs[0][1] - bs[1][1]))
    if len(bs) > 1 and moving(bs[-2], bs[-1]):
        last = union(bs[-1], shift(bs[-1], bs[-1][0] - bs[-2][0], bs[-1][1] - bs[-2][1]))
    if tr["shift_in"] != (0, 0):     # the page moved just before: it came from further back
        first = union(first, shift(bs[0], -tr["shift_in"][0], -tr["shift_in"][1]))
    if tr["shift_out"] != (0, 0):    # the page moved just after: it went that way, maybe out of view
        last = union(last, shift(bs[-1], *tr["shift_out"]))
    segs.append([obs[0]["t"] - pad_t, obs[0]["t"], first])
    for o0, o1, b0, b1 in zip(obs, obs[1:], bs, bs[1:]):
        b = b0 if b0 == b1 else union(b0, b1)
        if segs[-1][2] == b and segs[-1][1] >= o0["t"]:
            segs[-1][1] = o1["t"]
        else:
            segs.append([o0["t"], o1["t"], b])
    segs.append([obs[-1]["t"], obs[-1]["t"] + pad_t, last])
    return segs


def merge_boxes(boxes, slack=1.25):
    def vol(b):
        return b["w"] * b["h"] * max(b["to"] - b["from"], 1e-3)

    changed = True
    while changed:
        changed = False
        boxes.sort(key=lambda b: b["from"])
        out = []
        for b in boxes:
            for o in out:
                if o["to"] + 0.02 < b["from"] or b["to"] + 0.02 < o["from"]:
                    continue
                if not intersects((o["x"], o["y"], o["w"], o["h"]), (b["x"], b["y"], b["w"], b["h"]), 2):
                    continue
                x, y, w, h = union((o["x"], o["y"], o["w"], o["h"]), (b["x"], b["y"], b["w"], b["h"]))
                m = {"from": min(o["from"], b["from"]), "to": max(o["to"], b["to"]), "x": x, "y": y, "w": w, "h": h}
                if vol(m) <= slack * (vol(o) + vol(b)):
                    whats = o["what"].split(" / ") + [s for s in b["what"].split(" / ") if s not in o["what"].split(" / ")]
                    o.update(m, what=" / ".join(whats))
                    changed = True
                    break
            else:
                out.append(b)
        boxes = out
    return boxes


def grow(lo, hi, size, limit):
    """Widen lo..hi about its middle to at least size, kept within 0..limit."""
    if hi - lo >= size:
        return lo, hi
    lo = max(0, (lo + hi - size) // 2)
    hi = min(limit, lo + size)
    return max(0, hi - size), hi


def cmd_boxes(a):
    patterns = compile_patterns(a.pattern)
    boxes = []
    for path in a.dump:
        dump = load(path)
        W, H = dump["width"], dump["height"]
        pad_t = max(a.pad_time, 1 / dump["fps"])
        end = dump.get("duration") or dump["frames"][-1]["t"] + 1 / dump["fps"]
        for tr in tracks_of(dump, patterns, a.gap):
            what = f"{track_text(tr)} (pattern {a.pattern[tr['p']]})"
            for t0, t1, (x, y, w, h) in track_boxes(tr, a.cover, pad_t, dump):
                x0, y0 = max(0, x - a.pad - a.pad_x), max(0, y - a.pad)
                x1, y1 = min(W, x + w + a.pad + a.pad_x), min(H, y + h + a.pad)
                x0, x1 = grow(x0, x1, a.min_size, W)
                y0, y1 = grow(y0, y1, a.min_size, H)
                x0, y0 = x0 - x0 % 2, y0 - y0 % 2              # even edges suit 4:2:0 video
                x1, y1 = min(W, x1 + x1 % 2), min(H, y1 + y1 % 2)
                boxes.append({"from": max(0.0, t0), "to": min(end, t1), "x": x0, "y": y0, "w": x1 - x0,
                              "h": y1 - y0, "what": what})
    boxes = merge_boxes(boxes)
    if a.clip:
        lo, hi = parse_time(a.clip[0]), parse_time(a.clip[1])
        boxes = [dict(b, **{"from": max(b["from"], lo) - lo, "to": min(b["to"], hi) - lo})
                 for b in boxes if b["to"] > lo and b["from"] < hi]
    for b in boxes:
        b["from"], b["to"] = int(b["from"] * 100) / 100, -(-b["to"] * 100 // 1) / 100
    boxes.sort(key=lambda b: (b["from"], b["y"], b["x"]))
    with open(a.out, "w", encoding="utf-8") as f:
        f.write("[\n" + ",\n".join("  " + json.dumps(b, ensure_ascii=False) for b in boxes) + "\n]\n")
    for b in boxes:
        print(f"{fmt(b['from'])} - {fmt(b['to'])}  ({b['from']:.2f}-{b['to']:.2f} s)  "
              f"x {b['x']} y {b['y']} w {b['w']} h {b['h']}  {b['what']}")
    print(f"{len(boxes)} boxes -> {a.out}")


# ---------- show ----------

def cmd_show(a):
    dump = load(a.dump)
    lo = parse_time(a.from_) if a.from_ else float("-inf")
    hi = parse_time(a.to) if a.to else float("inf")
    region = parse_region(a.region) if a.region else None
    on, seen, last_t, prev = {}, {}, None, None   # normalised line -> text shown / time last read
    current = set()

    def line_str(text, seg):
        return f"[{seg[0][0]:4d},{seg[0][1]:4d}] {text}" if a.positions else text

    for i, t, words, changed in frames_of(dump):
        if t < lo or t > hi:
            continue
        last_t = t
        out = []
        if changed or prev is None:
            lines = [(text, seg) for text, seg, _ in lines_of(words, a.min_conf, region)
                     if a.short or len(norm(text)) >= 3]
            if a.all:
                if [l[0] for l in lines] != prev:
                    out = [f"   {line_str(text, seg)}" for text, seg in lines]
                prev = [l[0] for l in lines]
            else:
                current = set()
                for text, seg in lines:
                    k = norm(text)
                    if k not in on and (prev is None or t - seen.get(k, -1e9) > a.settle):
                        out.append((" + " if prev is not None else "   ") + line_str(text, seg))
                    on[k] = text
                    current.add(k)
                prev = prev or []
        if not a.all:   # gone: not read for SETTLE seconds
            for k in current:
                seen[k] = t
            for k in [k for k in on if t - seen[k] > a.settle]:
                out.append(" - " + on.pop(k))
        if out:
            print(f"== {fmt(t)}")
            print("\n".join(out))
    if last_t is not None:
        print(f"== {fmt(last_t)}  (last sample in range)")


# ---------- audit ----------

# General shapes that often mean a personal detail: (name, pattern). They never decide pass or fail.
WIDE = [
    ("@", r"@"),
    ("e-mail-like", r"[\w.+-]+@[\w-]+(?:\.[\w-]+)+"),
    ("key-like", r"(?<![\w-])(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[A-Za-z0-9_-]{24,}(?![\w-])"),
    # 9 to 15 digits in groups; not a date (2026-12-09) or a dotted quad (192.168.0.1)
    ("phone-like", r"(?<![\w.:/-])(?!\d{4}-\d{2}-\d{2})(?!\d{1,3}(?:\.\d{1,3}){3})"
                   r"(?=(?:[ .()+-]*\d){9,15}(?![ .()+-]*\d))\+?\(?\d{2,4}\)?(?:[ .-]\d{2,4}){2,4}(?![\w.:/-])"),
    ("user-folder path", r"(?:/home|/Users)/[^/\s]+|[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s]+"),
]
BRIEF = 3          # a match read in at most this many samples is looked at again, densely
CONTROL_MIN = 6    # letters in a control


def ts(t, dec=0):
    """Short time: m:ss, h:mm:ss, with DEC decimals for the seconds."""
    t = max(t, 0.0)
    if not dec:
        h, rest = divmod(int(t), 3600)
        m, s = divmod(rest, 60)
        return f"{h}:{m:02d}:{s:02d}" if h else f"{m}:{s:02d}"
    t = round(t, dec)
    h, rest = divmod(t, 3600)
    m, s = divmod(rest, 60)
    sec = f"{s:0{3 + dec}.{dec}f}"
    return f"{int(h)}:{int(m):02d}:{sec}" if h else f"{int(m)}:{sec}"


def short_what(what):
    return what.split(" (")[0].strip()[:30]


def stretch_str(tr, fps, dec=0):
    t0, t1 = tr["obs"][0]["t"], tr["obs"][-1]["t"]
    a, b = ts(t0, dec), ts(t1, dec)
    span = round((t1 - t0) * fps) + 1
    return (a if a == b else f"{a}-{b}") + (" (brief)" if span <= BRIEF else "")


def cut_list(items, limit=8):
    return ", ".join(items[:limit]) + (f", ... ({len(items)} in all)" if len(items) > limit else "")


def stop(msg, code=2):
    print(f"audit: {msg}", file=sys.stderr)
    sys.exit(code)


def pick_control(dump, rxs, ignore_rects):
    """A plain word or short line, CONTROL_MIN letters or more, read in the most samples, that no pattern
    matches. Returns (text, samples) or None."""
    segments, weight = [], 0
    for _, _, words, changed in frames_of(dump):
        if changed or not segments:
            segments.append([words, 1])
        else:
            segments[-1][1] += 1
    counts, shown = Counter(), {}
    for words, weight in segments:
        good = [w for w in words if w[4] >= 70 and not any(intersects(w, r) for r in ignore_rects)]
        seen = set()
        for text, seg, _ in lines_of(good):
            if any(rx.search(text) for rx in rxs):
                continue
            cands = [w[5] for w in seg if re.fullmatch(r"[A-Za-z]{%d,}" % CONTROL_MIN, w[5])]
            if re.fullmatch(r"[A-Za-z]{3,}(?: [A-Za-z]{3,}){1,3}", text) and len(text) >= CONTROL_MIN:
                cands.append(text)
            for c in cands:
                if any(rx.search(c) for rx in rxs):
                    continue
                shown.setdefault(c.lower(), c)
                seen.add(c.lower())
        for c in seen:
            counts[c] += weight
    if not counts:
        return None
    best = max(counts.items(), key=lambda kv: (kv[1], len(kv[0])))
    return shown[best[0]], best[1]


def literal_regex(text):
    body = r"\s+".join(re.escape(w) for w in text.split())
    return r"\b" + body + r"\b"


def audit_ranges(tracks, dump, boxes, pad, n_patterns):
    """Seconds to read again at every frame: around brief matches, and around the ends of each box."""
    spans = []
    if dump["fps"] < 30:
        for tr in tracks:
            if tr["p"] < n_patterns:
                t0, t1 = tr["obs"][0]["t"], tr["obs"][-1]["t"]
                if round((t1 - t0) * dump["fps"]) + 1 <= BRIEF:
                    spans.append((max(0.0, t0 - 2), t1 + 2))
    for b in boxes:
        for edge in (b["from"], b["to"]):
            spans.append((max(0.0, edge - pad), edge + pad))
    end = dump["duration"]
    return [(lo, min(hi, end)) for lo, hi in merge_spans(spans) if lo < end]


def cmd_audit(a):
    import channel
    started = time.time()
    video = a.video
    base = os.path.splitext(os.path.basename(video))[0]
    for prog in ("ffmpeg", "ffprobe", "tesseract"):
        if not shutil.which(prog):
            stop(f"{prog} is not installed (channel.py check says what each program is for)")
    if not os.path.isfile(video):
        stop(f"no such video: {video}")
    try:
        probe = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                                "stream=width,height:format=duration", "-of", "json", video],
                               capture_output=True, text=True, check=True, encoding="utf-8")
        info = json.loads(probe.stdout)
        vwidth = info["streams"][0]["width"]
        vduration = float(info["format"]["duration"])
    except (subprocess.CalledProcessError, KeyError, IndexError, ValueError):
        stop(f"cannot read {video} as a video")

    # 1. profile, patterns, settings
    profile_path, profile = a.profile, None
    if not profile_path:
        profile_path = channel.find(os.path.dirname(os.path.abspath(video))) or channel.find(os.getcwd())
    elif not os.path.isfile(profile_path):
        stop(f"no such profile: {profile_path}")
    if profile_path:
        try:
            with open(profile_path, encoding="utf-8") as f:
                profile = json.load(f)
        except (OSError, ValueError) as err:
            stop(f"cannot read the profile {profile_path}: {err}")
    privacy = (profile or {}).get("privacy") or {}
    items = []
    for kind in ("hide", "ask"):
        for k, it in enumerate(privacy.get(kind) or []):
            if not isinstance(it, dict) or not it.get("pattern"):
                stop(f"privacy.{kind} item {k + 1} has no pattern")
            items.append({"kind": kind, "what": it.get("what") or f"{kind} {k + 1}", "pattern": it["pattern"]})
    n_profile = len(items)
    for k, p in enumerate(a.pattern):
        items.append({"kind": "extra", "what": p, "pattern": p, "k": k + 1})
    if not items:
        stop("no patterns: there is no channel.json (give --profile, or run the setup skill) and no --pattern", 2)
    rxs = []
    for it in items:
        try:
            rxs.append(re.compile(it["pattern"], re.I))
        except re.error as err:
            who = (f"--pattern #{it['k']}" if it["kind"] == "extra" else f"privacy.{it['kind']} '{short_what(it['what'])}'")
            stop(f"{who} does not compile ({err})")
    control_rx = None
    if a.control:
        try:
            control_rx = re.compile(a.control, re.I)
        except re.error as err:
            stop(f"--control does not compile ({err})")
    wide_rx = [re.compile(p, re.I) for _, p in WIDE] if a.wide else []

    rec = (profile or {}).get("recording") or {}
    ignore = list(a.ignore)
    if not ignore and isinstance(rec.get("facecam"), dict) and rec["facecam"].get("box"):
        ignore = [":".join(str(int(v)) for v in rec["facecam"]["box"])]
    lang = a.lang or rec.get("screen_language") or None
    try:
        ignore_rects = [parse_ignore(s)["rect"] for s in ignore]
    except ValueError:
        stop("--ignore must look like X:Y:W:H or X:Y:W:H@FROM-TO")
    boxes = []
    if a.boxes:
        try:
            with open(a.boxes, encoding="utf-8") as f:
                boxes = [{"from": float(b["from"]), "to": float(b["to"])} for b in json.load(f)]
        except (OSError, ValueError, KeyError, TypeError):
            stop(f"cannot read {a.boxes} as a box list ([{{\"from\", \"to\", \"x\", \"y\", \"w\", \"h\", \"what\"}}])")
    counts = {k: sum(1 for it in items if it["kind"] == k) for k in ("hide", "ask", "extra")}
    print(f"profile   {os.path.abspath(profile_path) if profile_path else 'none'}: {counts['hide']} hide, {counts['ask']} ask, "
          f"{counts['extra']} extra pattern{'s' if counts['extra'] != 1 else ''}; "
          f"ignore {', '.join(ignore) or 'none'}; lang {lang or 'default'}")

    # 2. read, or reuse
    os.makedirs(a.workdir, exist_ok=True)
    dump_path = a.dump or os.path.join(a.workdir, f"screen-text-{base}.json")
    reuse = bool(a.dump and os.path.isfile(a.dump) and os.path.getmtime(a.dump) > os.path.getmtime(video))
    read_args = dict(video=video, ignore=ignore, start=None, end=None, threshold=12, margin=32, full_share=0.5,
                     workers=None, psm=11, lang=lang)
    try:
        if reuse:
            try:
                dump = load(dump_path)
                dump["frames"], dump["duration"], dump["fps"]
            except (OSError, ValueError, KeyError):
                stop(f"cannot use {dump_path} as a screen-text dump")
            if abs(dump["duration"] - vduration) > 1.5:
                stop(f"{dump_path} was read from a video of {dump['duration']:.0f} s, this one is {vduration:.0f} s: "
                     f"leave out --dump to read again")
            how = "reused"
        else:
            print(f"audit: reading {video}", file=sys.stderr)
            dump = read_video(argparse.Namespace(dump=dump_path, fps=a.fps, **read_args), quiet=True)
            how = f"read in {time.time() - started:.0f} s"
    except RuntimeError as err:
        stop(str(err))
    except SystemExit as err:
        if isinstance(err.code, str):
            stop(err.code)
        raise
    print(f"read      {dump_path}  ({how}, {dump['fps']:g} fps, {ts(dump['duration'])}, {len(dump['frames'])} samples)")

    # 3. find, with the control and the wide shapes in the same pass
    n = len(rxs)
    control_text = None
    if control_rx is None:
        picked = pick_control(dump, rxs, ignore_rects)
        if picked:
            control_text = picked[0]
            control_rx = re.compile(literal_regex(picked[0]), re.I)
    tracks = tracks_of(dump, rxs + ([control_rx] if control_rx else []) + wide_rx, 3.0)
    by = {}
    for tr in tracks:
        by.setdefault(tr["p"], []).append(tr)
    fps = dump["fps"]
    listing = []   # full text, with what was matched: private

    def list_tracks(label, trs, f):
        listing.append(f"== {label}  ({len(trs)} stretches)")
        for tr in trs:
            listing.append(describe_track(tr, f, fps)[0])

    # 4. dense re-read
    dense_tracks, dense_paths, ranges = {}, [], []
    if not a.no_dense:
        ranges = audit_ranges([t for t in tracks if t["p"] < n], dump, boxes, a.dense_pad, n)
        if ranges:
            os.makedirs(os.path.join(a.workdir, "dense"), exist_ok=True)
            print(f"audit: reading {len(ranges)} ranges at {a.dense_fps:g} fps", file=sys.stderr)
        for lo, hi in ranges:
            path = os.path.join(a.workdir, "dense", f"{base}-{lo:.1f}-{hi:.1f}.json")
            try:
                dd = read_video(argparse.Namespace(dump=path, fps=a.dense_fps, **dict(read_args, start=lo, end=hi)),
                                quiet=True)
            except RuntimeError as err:
                stop(str(err))
            except SystemExit as err:
                stop(err.code if isinstance(err.code, str) else f"dense read failed ({err.code})")
            dense_paths.append(path)
            for tr in tracks_of(dd, rxs, 3.0):
                dense_tracks.setdefault(tr["p"], []).append(tr)

    def seen_in_main(p, tr):
        t0, t1 = tr["obs"][0]["t"], tr["obs"][-1]["t"]
        return any(m["obs"][0]["t"] - 1 <= t1 and t0 <= m["obs"][-1]["t"] + 1 for m in by.get(p, []))

    more = {p: [tr for tr in trs if not seen_in_main(p, tr)] for p, trs in dense_tracks.items()}
    more = {p: v for p, v in more.items() if v}

    # report
    total = {p: len(by.get(p, [])) + len(more.get(p, [])) for p in range(n)}
    for p, it in enumerate(items):
        trs = by.get(p, [])
        label = it["what"] if it["kind"] == "extra" else short_what(it["what"])
        times = cut_list([stretch_str(tr, fps) for tr in trs]) if trs else ""
        line = f"{it['kind']:<9} {label:<30} {len(trs)} stretch{'es' if len(trs) != 1 else ''}"
        if trs:
            line += f"   {times}"
        if more.get(p):
            line += f"   +{len(more[p])} in dense"
        if a.expect == "hits" and it["kind"] == "hide" and not total[p]:
            line += "   not found: either it is not in this recording or the search cannot see it"
        print(line)
        list_tracks(f"{it['kind']}: {it['what']}", trs, it["pattern"])
        if more.get(p):
            list_tracks(f"{it['kind']}: {it['what']} (dense re-read only)", more[p], it["pattern"])

    ctracks = by.get(n, [])
    csamples = sum(1 for tr in ctracks for o in tr["obs"] if not o.get("near"))
    control_found = bool(ctracks)
    shown = control_text if control_text is not None else a.control
    if control_rx is None:
        print("control   none: the reader found no plain word of 6 letters or more in the dump")
    elif control_found:
        print(f"control   {shown!r} read in {csamples} samples" + ("" if a.control else " (chosen from the dump)"))
    else:
        print(f"control   {shown!r} NOT found")
    if ctracks:
        list_tracks(f"control {shown!r}", ctracks[:1], shown)

    if a.no_dense:
        print("dense     skipped (--no-dense)")
    elif not ranges:
        print("dense     nothing to re-read (no brief matches, no boxes)")
    else:
        secs = sum(hi - lo for lo, hi in ranges)
        n_more = sum(len(v) for v in more.values())
        detail = ""
        if n_more:
            ms = sorted(((tr["obs"][0]["t"], tr["obs"][-1]["t"], p) for p, v in more.items() for tr in v))
            detail = " (" + cut_list([f"{ts(t0, 1)}-{ts(t1, 1)} " + (items[p]["what"] if items[p]["kind"] == "extra"
                                                                    else short_what(items[p]["what"]))
                                      for t0, t1, p in ms], 5) + ")"
        print(f"dense     {len(ranges)} range{'s' if len(ranges) != 1 else ''}, {secs:.0f} s at {a.dense_fps:g} fps: {n_more} more stretches{detail}   "
              f"dumps: {' '.join(dense_paths)}")

    if a.wide:
        for k, (name, _) in enumerate(WIDE):
            trs = by.get(n + (1 if control_rx else 0) + k, [])
            lines = {norm(Counter(o["ltext"] for o in tr["obs"]).most_common(1)[0][0]) for tr in trs}
            ex = [ts(tr["obs"][0]["t"]) for tr in trs[:5]]
            print(f"wide      {name:<17} {len(trs)} stretch{'es' if len(trs) != 1 else ''}, {len(lines)} distinct line{'s' if len(lines) != 1 else ''}"
                  + (f"   e.g. {', '.join(ex)}" if ex else ""))
            list_tracks(f"wide: {name}", trs, WIDE[k][1])

    n_stretches = sum(total.values())
    n_found = sum(1 for v in total.values() if v)
    if not control_found:
        verdict, code = "FAILED: control not found, so the reader cannot be trusted to see; nothing else counts", 1
    elif n_stretches:
        verdict = f"FOUND: {n_stretches} stretches of {n_found} pattern{'s' if n_found != 1 else ''}"
        code = 0 if a.expect == "hits" else 1
    else:
        verdict, code = f"CLEAN: 0 stretches of {n} pattern{'s' if n != 1 else ''}, control found", 0
    # The verdict closes the listing: Storybench reads it before it offers to delete an original.
    listing_path = os.path.join(a.workdir, f"audit-{base}.txt")
    with open(listing_path, "w", encoding="utf-8") as f:
        f.write(f"audit of {video}\nPRIVATE: this file holds the matched text.\n\n" + "\n".join(listing)
                + f"\n\nRESULT    {verdict}\n")
    print(f"listing   {listing_path}  (matched text and boxes; private)")
    print(f"RESULT    {verdict}")
    sys.exit(code)


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)

    r = sub.add_parser("read", help="sample a video and read its text, with positions")
    r.add_argument("video"); r.add_argument("dump")
    r.add_argument("--fps", type=float, default=3.0)
    r.add_argument("--ignore", action="append", default=[], metavar="X:Y:W:H[@FROM-TO]")
    r.add_argument("--start", type=parse_time); r.add_argument("--end", type=parse_time)
    r.add_argument("--threshold", type=int, default=12)
    r.add_argument("--margin", type=int, default=32)
    r.add_argument("--full-share", type=float, default=0.5)
    r.add_argument("--workers", type=int)
    r.add_argument("--psm", type=int, default=11)
    r.add_argument("--lang")
    r.set_defaults(fn=cmd_read)

    f = sub.add_parser("find", help="when and where each pattern is on screen")
    f.add_argument("dump")
    f.add_argument("--pattern", "-p", action="append", required=True)
    f.add_argument("--gap", type=float, default=3.0)
    f.add_argument("--brief", type=int, default=3)
    f.add_argument("--expect-hits", action="store_true")
    f.set_defaults(fn=cmd_find)

    b = sub.add_parser("boxes", help="box list for mask.py")
    b.add_argument("dump", nargs="+")
    b.add_argument("--out", "-o", required=True)
    b.add_argument("--pattern", "-p", action="append", required=True)
    b.add_argument("--pad", type=int, default=6)
    b.add_argument("--pad-x", type=int, default=0)
    b.add_argument("--min-size", type=int, default=32)
    b.add_argument("--pad-time", type=float, default=0.4)
    b.add_argument("--cover", choices=["words", "line"], default="words")
    b.add_argument("--clip", nargs=2, metavar=("FROM", "TO"))
    b.add_argument("--gap", type=float, default=3.0)
    b.set_defaults(fn=cmd_boxes)

    s = sub.add_parser("show", help="print the text read between two times")
    s.add_argument("dump")
    s.add_argument("--from", dest="from_"); s.add_argument("--to")
    s.add_argument("--all", action="store_true")
    s.add_argument("--positions", action="store_true")
    s.add_argument("--region")
    s.add_argument("--min-conf", type=float)
    s.add_argument("--settle", type=float, default=2.0)
    s.add_argument("--short", action="store_true")
    s.set_defaults(fn=cmd_show)

    u = sub.add_parser("audit", help="search a video for personal details and prove the search can see")
    u.add_argument("video")
    u.add_argument("--dump", metavar="DUMP.json")
    u.add_argument("--expect", choices=["hits", "clean"], default="hits")
    u.add_argument("--boxes", metavar="BOXES.json")
    u.add_argument("--pattern", "-p", action="append", default=[], metavar="REGEX")
    u.add_argument("--control", metavar="REGEX")
    u.add_argument("--profile", metavar="channel.json")
    u.add_argument("--ignore", action="append", default=[], metavar="X:Y:W:H[@FROM-TO]")
    u.add_argument("--lang")
    u.add_argument("--fps", type=float, default=3.0)
    u.add_argument("--dense-fps", type=float, default=30.0)
    u.add_argument("--dense-pad", type=float, default=1.0)
    u.add_argument("--workdir", default="work")
    u.add_argument("--no-dense", action="store_true")
    u.add_argument("--wide", action="store_true")
    u.set_defaults(fn=cmd_audit)

    a = ap.parse_args()
    a.fn(a)


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes default to a narrower code page
    main()
