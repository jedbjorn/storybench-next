#!/usr/bin/env python3
# Modified by Storybench for cross-platform production. See ../NOTICE.
"""Look at, fetch and credit other people's clips and pages for a montage or for b-roll.

    clips_fetch.py look URL [--captions] [--find "words wanted"] [--around SECONDS] [--lang en]
    clips_fetch.py look --vtt FILE.vtt [--find "words wanted"] [--around SECONDS]
    clips_fetch.py fetch PLAN.json [ID ...] [--manifest edit/media-manifest.json] [--pad 2.5:4] [--alt]
                         [--again] [--jobs 3] [--browser PATH] [--locale en-US]
    clips_fetch.py credits MANIFEST.json [PLAN.json ...] [--out FILE]

look     reads a video's listing without downloading it: title, channel, upload date, length, licence. With
         --captions it also prints the captions with their times; --find prints only where those words are, and
         --around only the twenty seconds either side of a time. This is how a plan's "in" and "out" are found
         and how an address is shown to exist. Caption times are rough (off by up to 1.5 s): good enough to choose a
         window, never to cut on.
fetch    downloads what a plan asks for and writes the manifest. A video item gets only its window: the plan's
         "in" less the first --pad number to its "out" plus the second (the pad is there because caption times
         are rough), at up to 1080p, as MEDIA/ID.mp4. Never the whole video. A still item is a screenshot of its
         page: MEDIA/ID.png is the crop of one element (the headline by default) and MEDIA/ID-page.png the top
         of the page. Items already fetched are skipped unless named or --again is given; --alt uses each named
         item's "alt" source. An item with "file" is not fetched: the file is taken as it is. An item with
         "held" is recorded as held and left alone.
         Videos need yt-dlp. Stills need a browser driven by playwright: run fetch as
         `uv run --with playwright clips_fetch.py fetch ...`; it uses Chrome, Chromium or Edge from the
         PATH or their usual install folders (--browser names another), in a fresh profile with no cookies and none of the owner's logins.
         Cookie banners are refused or hidden. A page that will not load this way is a FAILED line: use the
         item's alt, or ask the owner for a screenshot and name it in "file".
credits  prints the list of sources for the upload text, one line per source, from the manifest: who, the
         title, the date and the address. With plans it lists only what those plans still use. A licence that
         limits use (non-commercial, no derivatives) is printed under the line as FLAG.

THE ITEMS of a plan (the montage plan and the b-roll plan share these; each adds its own, see montage.py and
broll.py). The design tier writes them:
    {"id": "m01",                      names the files; letters, digits, - and _
     "kind": "video" | "still",
     "source": "https://...",          the video's or the page's address, as found; never a guessed one
     "in": 36.3, "out": 41.3,          video: where the moment is in the source, in seconds (from the captions)
     "find": "the words wanted",       video with speech: what the window must hold; clips_words.py sets the cut by it
     "window": [0, 30],                video: fetch exactly these seconds instead (when "in" is a guess)
     "by": "Example News, 2025-05-30", who published it and when: the credit, and the label in a montage
     "licence": "CC BY-NC 2.5",        only when the source states one
     "alt": {"source": "...", "in": 12.0, "out": 16.0},      a second source for the same story
     "file": "../../assets/own/shot.png",   a file already on disk (the owner's own, or a screenshot they took)
     "selector": "h1", "part": [0, 0.5, 1, 1], "wait": 6,    still: the element to crop to (null: the top of the
                                       page only), the part of it to keep as fractions, seconds to let the page settle
     "held": "why",                    planned but not to be fetched or built until someone decides
     "what": "...", "why": "...", "confirmed": "listing and captions read"}     for people; not read by the tools
"media" at the top of a plan is the folder its downloads go to (default ../../assets/montage/src for a plan with
"montage" in its name, else ../../assets/broll/src). Keep it for downloads only.

THE MANIFEST (edit/media-manifest.json) is what was actually fetched and used, one entry per id. It is the
record behind the credits and the place the builders read their files and times from:
    {"m01": {"id": "m01", "kind": "video", "plan": "montage-plan.json", "status": "ok" | "failed" | "held",
             "source_url": "https://...", "used_alt": false, "fetched": "2026-01-31",
             "file": "../../assets/montage/src/m01.mp4",
             "file_covers": [33.8, 45.3],      which seconds of the source the file holds
             "size": [1920, 1080], "title": "...", "channel": "...", "uploaded": "2025-05-30",
             "publication": "Example News, 2025-05-30", "licence": null,
             "in_used": 36.8, "out_used": 41.8, "heard": "the words in that window", "pinned": false,
             "note": "anything a person should know", "error": "why it failed"}}
fetch writes everything down to "licence"; clips_words.py writes "in_used", "out_used", "heard" and "pinned".
"note" is for people and is kept. Times are seconds in the source video, not in the file.
"""
import argparse
import datetime
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import clipkit  # noqa: E402
import kit  # noqa: E402

FIELDS = "%(.{title,channel,uploader,upload_date,duration,license,webpage_url,width,height})j"
REFUSE = ["Reject all", "Reject All", "Do not consent", "Decline all", "Decline", "Deny", "Only necessary",
          "Necessary only", "Disagree", "No thanks", "Refuse", "Continue without", "Reject"]
BANNERS = ("[id*=consent i],[class*=consent i],[id*=cookie i],[class*=cookie i],[id*=onetrust i],[id^=sp_message],"
           "[class*=gdpr i],[id*=gdpr i]")
LIMITS = re.compile(r"\bNC\b|non.?commercial|\bND\b|no.?deriv|all rights reserved", re.I)


def ytdlp():
    path = shutil.which("yt-dlp")
    if not path:
        clipkit.fail("yt-dlp is not installed (install yt-dlp separately): it is what downloads "
                     "a clip's window. python channel.py check lists it under optional.")
    return path


def web(url):
    """Only http(s) addresses go to the downloader or the browser: nothing that could be read as an option or a file."""
    return isinstance(url, str) and re.match(r"https?://\S+\Z", url) is not None


def mmss(t):
    return f"{int(t // 60)}:{t % 60:04.1f}"


def secs(stamp):
    out = 0.0
    for part in stamp.split(":"):
        out = out * 60 + float(part)
    return out


# ---------- look ------------------------------------------------------------------------------------------------

def parse_vtt(text):
    """[(seconds, word)] from a WebVTT file. Automatic captions repeat each line and carry a time inside it for
    every word; those times are used. Plain captions get their words spread evenly over the cue."""
    cues, cur = [], None
    for line in text.replace("\r", "").split("\n"):
        m = re.match(r"\s*([\d:.]+)\s*-->\s*([\d:.]+)", line)
        if m:
            cur = (secs(m.group(1)), secs(m.group(2)), [])
            cues.append(cur)
        elif line == "":
            cur = None  # only an empty line ends a cue; automatic captions hold lines of one space
        elif cur is not None and line.strip():
            cur[2].append(line)
    rolling = any(re.search(r"<\d\d:\d\d:\d\d\.\d+>", l) for _, _, body in cues for l in body)
    words = []
    for start, end, body in cues:
        if not body:
            continue
        if rolling:
            if end - start < 0.05:
                continue  # the still copy of a line that has already been said
            parts = re.split(r"<(\d\d:\d\d:\d\d\.\d+)>", body[-1])
            t = start
            for i, part in enumerate(parts):
                if i % 2:
                    t = secs(part)
                else:
                    words += [(t, w) for w in re.sub(r"<[^>]+>", "", part).split()]
        else:
            said = re.sub(r"<[^>]+>", "", " ".join(body)).split()
            words += [(start + (end - start) * i / max(len(said), 1), w) for i, w in enumerate(said)]
    return words


def caption_lines(words, gap=2.5, most=14):
    lines, cur = [], []
    for t, w in words:
        if cur and (t - cur[-1][0] > gap or len(cur) >= most):
            lines.append(cur)
            cur = []
        cur.append((t, w))
    if cur:
        lines.append(cur)
    return lines


def look(a):
    if a.vtt:
        words = parse_vtt(open(a.vtt, encoding="utf-8").read())
    else:
        if not a.url:
            clipkit.fail("look needs an address, or --vtt FILE")
        if not web(a.url):
            clipkit.fail(f"{a.url!r} is not an http(s) address")
        yt = ytdlp()
        p = subprocess.run([yt, "--skip-download", "--no-playlist", "--print", FIELDS, "--", a.url], capture_output=True, text=True, encoding="utf-8")
        if p.returncode:
            clipkit.fail("NOT FOUND  " + ((p.stderr.strip().splitlines() or ["no answer"])[-1])[:300])
        m = json.loads([l for l in p.stdout.splitlines() if l.startswith("{")][-1])
        print(f"title     {m.get('title')}")
        print(f"channel   {m.get('channel') or m.get('uploader')}")
        print(f"uploaded  {m.get('upload_date')}   length {mmss(float(m.get('duration') or 0))}   "
              f"size {m.get('width')}x{m.get('height')}   licence {m.get('license') or 'none stated'}")
        print(f"address   {m.get('webpage_url')}")
        if not (a.captions or a.find or a.around is not None):
            return 0
        with tempfile.TemporaryDirectory() as tmp:
            subprocess.run([yt, "--skip-download", "--no-playlist", "--write-subs", "--write-auto-subs", "--sub-langs",
                            f"{a.lang}.*,{a.lang}", "--sub-format", "vtt", "-o", os.path.join(tmp, "cap"), "--", a.url],
                           capture_output=True, text=True, encoding="utf-8")
            files = sorted(f for f in os.listdir(tmp) if f.endswith(".vtt"))
            if not files:
                print(f"captions  none could be read in '{a.lang}': the listing is confirmed, the words are not")
                return 1
            words = parse_vtt(open(os.path.join(tmp, files[0]), encoding="utf-8").read())
    if a.around is not None:
        words = [(t, w) for t, w in words if abs(t - a.around) <= 20]
    if a.find:
        want = clipkit.tokens(a.find)
        flat = [(t, tok) for t, w in words for tok in clipkit.tokens(w)]
        hits = [i for i in range(len(flat) - len(want) + 1) if [x[1] for x in flat[i:i + len(want)]] == want]
        for i in hits:
            t0, t1 = flat[i][0], flat[i + len(want) - 1][0]
            near = " ".join(w for t, w in words if t0 - 3 <= t <= t1 + 3)
            print(f"found     {t0:.1f} to about {t1 + 0.4:.1f} s ({mmss(t0)})   ... {near} ...")
        if not hits:
            print(f"found     nowhere: \"{a.find}\" is not in these captions as written")
        return 0 if hits else 1
    for line in caption_lines(words):
        print(f"[{line[0][0]:7.1f}] " + " ".join(w for _, w in line))
    return 0


# ---------- fetch -----------------------------------------------------------------------------------------------

def fetch_video(item, media, pad, alt):
    i = item["id"]
    src = item["alt"] if alt else item
    url = src.get("source")
    if not web(url):
        return dict(status="failed", error=f"source {url!r} is not an http(s) address")
    if item.get("window") and not alt:
        s, e = (float(v) for v in item["window"])
    else:
        a, b = src.get("in", item.get("in")), src.get("out", item.get("out"))
        if a is None or b is None:
            return dict(status="failed", error="no in/out and no window in the plan")
        s, e = max(0.0, float(a) - pad[0]), float(b) + pad[1]
    p = subprocess.run([ytdlp(), "-S", "res:1080", "--download-sections", f"*{s:.2f}-{e:.2f}", "--force-keyframes-at-cuts",
                        "--no-playlist", "--merge-output-format", "mp4", "--no-simulate", "--print", FIELDS,
                        "-o", os.path.join(media, f".new-{i}.%(ext)s"), "--", url], capture_output=True, text=True, encoding="utf-8")
    new = os.path.join(media, f".new-{i}.mp4")
    got = clipkit.probe(new) if os.path.exists(new) and os.path.getsize(new) > 10000 else None
    dest = os.path.join(media, f"{i}.mp4")
    if got and got["seconds"] and got["width"]:
        os.replace(new, dest)
    for left in os.listdir(media):
        if left.startswith(f".new-{i}."):
            os.remove(os.path.join(media, left))  # what a failed download leaves behind
    if not got or not got["seconds"] or not got["width"]:
        err = [l for l in p.stderr.strip().splitlines() if l.strip()]
        return dict(status="failed", source_url=url, used_alt=alt, error=(err[-1] if err else "no video came back")[:300])
    meta = {}
    for line in p.stdout.splitlines():
        if line.startswith("{"):
            try:
                meta = json.loads(line)
            except ValueError:
                pass
    up = str(meta.get("upload_date") or "")
    return dict(status="ok", error=None, source_url=meta.get("webpage_url") or url, used_alt=alt, file=dest,
                file_covers=[round(s, 2), round(s + got["seconds"], 2)], size=[got["width"], got["height"]],
                title=meta.get("title"), channel=meta.get("channel") or meta.get("uploader"),
                uploaded=f"{up[:4]}-{up[4:6]}-{up[6:]}" if len(up) == 8 else None, licence=meta.get("license"))


def take_file(item, base):
    path = os.path.normpath(os.path.join(base, item["file"]))
    got = clipkit.probe(path) if os.path.exists(path) else None
    if not got:
        return dict(status="failed", error=f"file not found or not a picture or a video: {item['file']}")
    out = dict(status="ok", error=None, source_url=item.get("source") or "a file on disk", used_alt=False, file=path,
               size=[got["width"], got["height"]], title=item.get("what"), channel=None, uploaded=None, licence=None)
    if item["kind"] == "video":
        out["file_covers"] = [0.0, round(got["seconds"], 2)]
    return out


def find_browser(given):
    if given:
        return given.strip().strip('"')
    return kit.find_browser()


def fetch_stills(items, media, a):
    """Screenshots, one page after another in one browser with a fresh, empty profile."""
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        why = "playwright is not here: run this command as  uv run --with playwright clips_fetch.py fetch ..."
        return {it["id"]: dict(status="failed", error=why) for it in items}
    out = {}
    with sync_playwright() as p:
        exe = find_browser(a.browser)
        try:
            browser = p.chromium.launch(executable_path=exe) if exe else p.chromium.launch()
        except Exception as err:
            why = f"no browser could be started ({str(err).splitlines()[0][:160]}): give --browser PATH (Edge: \"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe\")"
            return {it["id"]: dict(status="failed", error=why) for it in items}
        for it in items:
            out[it["id"]] = shoot(browser, it, media, a.locale)
        browser.close()
    return out


def shoot(browser, it, media, locale):
    i = it["id"]
    if not web(it.get("source")):
        return dict(status="failed", error=f"source {it.get('source')!r} is not an http(s) address")
    ctx = browser.new_context(viewport={"width": 1280, "height": 720}, device_scale_factor=2, locale=locale)
    page = ctx.new_page()
    res = dict(status="failed", source_url=it["source"], used_alt=False)
    try:
        r = page.goto(it["source"], wait_until="domcontentloaded", timeout=45000)
        if r is not None and r.status >= 400:
            raise RuntimeError(f"the page answered {r.status}")
        page.wait_for_timeout(int(float(it.get("wait", 4)) * 1000))
        for frame in page.frames:
            for name in REFUSE:
                try:
                    button = frame.get_by_role("button", name=name, exact=False).first
                    if button.is_visible(timeout=200):
                        button.click(timeout=1500)
                        page.wait_for_timeout(800)
                        break
                except Exception:
                    pass
        page.add_style_tag(content=f"{BANNERS}{{display:none !important}} html,body{{overflow:auto !important}}")
        page.wait_for_timeout(600)
        res["title"] = page.title()
        top = os.path.join(media, f"{i}-page.png")
        page.screenshot(path=top)
        res["file"], res["size"] = top, [2560, 1440]
        selector = it.get("selector", "h1")
        if selector:
            el = page.locator(selector).first
            el.scroll_into_view_if_needed(timeout=4000)
            box = el.evaluate("""e => { const picture = e.tagName == 'IMG' || e.querySelector('img');
                const range = document.createRange(); range.selectNodeContents(e);
                const b = picture ? e.getBoundingClientRect() : range.getBoundingClientRect();
                return {x: b.x + scrollX, y: b.y + scrollY, w: b.width, h: b.height}; }""")
            fx0, fy0, fx1, fy1 = it.get("part") or (0, 0, 1, 1)
            x0, x1 = box["x"] + box["w"] * fx0 - 28, box["x"] + box["w"] * fx1 + 28
            y0, y1 = box["y"] + box["h"] * fy0 - 2, box["y"] + box["h"] * fy1 + 2
            x0, y0, x1 = max(0, x0), max(0, y0), min(1280, x1)
            if x1 - x0 < 8 or y1 - y0 < 8:
                raise RuntimeError(f"'{selector}' has no size on this page")
            tight = os.path.join(media, f"{i}.png")
            page.screenshot(path=tight, clip=dict(x=x0, y=y0, width=x1 - x0, height=y1 - y0), full_page=True)
            res["file"], res["size"] = tight, [round((x1 - x0) * 2), round((y1 - y0) * 2)]
            if not el.evaluate("e => e.tagName == 'IMG' || !!e.querySelector('img')"):
                res["title"] = " ".join(el.inner_text().split())[:300] or res["title"]
        res.update(status="ok", error=None, channel=None, uploaded=None, licence=None)
    except Exception as err:
        res["error"] = str(err).splitlines()[0][:300]
    ctx.close()
    return res


def fetch(a):
    plan, base, media = clipkit.load_plan(a.plan, clipkit.default_media(a.plan))
    mpath = clipkit.manifest_path(a.plan, a.manifest)
    manifest = clipkit.load_manifest(mpath)
    try:
        pad = tuple(float(v) for v in a.pad.split(":"))
        assert len(pad) == 2
    except (ValueError, AssertionError):
        clipkit.fail("--pad is BEFORE:AFTER in seconds, such as 2.5:4")
    known = {it["id"] for it in plan["items"]}
    for i in a.ids:
        if i not in known:
            clipkit.fail(f"{i} is not an id in {a.plan}")
    os.makedirs(media, exist_ok=True)
    todo, results = [], {}
    for it in plan["items"]:
        i = it["id"]
        if a.ids and i not in a.ids:
            continue
        if it.get("held"):
            results[i] = dict(status="held", error=None, note=f"held: {it['held']}")
            continue
        old = manifest.get(i) or {}
        f = clipkit.entry_file(old, base)
        if not (a.ids or a.again) and old.get("status") == "ok" and f and os.path.exists(f):
            continue
        if a.alt and not (isinstance(it.get("alt"), dict) and it["alt"].get("source")):
            results[i] = dict(status="failed", error="--alt was asked for and the plan gives no alt with a source")
            continue
        todo.append(it)
    for it in [t for t in todo if t.get("file") and not a.alt]:
        results[it["id"]] = take_file(it, base)
    videos = [t for t in todo if t["kind"] == "video" and t["id"] not in results]
    stills = [t for t in todo if t["kind"] == "still" and t["id"] not in results]
    if videos:
        ytdlp()
        with ThreadPoolExecutor(max_workers=max(1, a.jobs)) as ex:
            for it, res in zip(videos, ex.map(lambda t: fetch_video(t, media, pad, a.alt), videos)):
                results[it["id"]] = res
    if stills:
        if a.alt:
            for it in stills:
                it["source"] = it["alt"]["source"]
        results.update(fetch_stills(stills, media, a))
    by_id = {it["id"]: it for it in plan["items"]}
    counts = dict(ok=0, failed=0, held=0)
    for i, res in results.items():
        it, entry = by_id[i], manifest.get(i) or {}
        counts[res["status"]] += 1
        if res["status"] == "ok":
            if entry.get("file_covers") != res.get("file_covers") and not entry.get("pinned"):
                for k in ("in_used", "out_used", "heard"):
                    entry.pop(k, None)  # another window: the words must be read again
            res["file"] = os.path.relpath(res["file"], base)
            entry.update(res, id=i, kind=it["kind"], plan=os.path.basename(a.plan), fetched=datetime.date.today().isoformat(),
                         publication=it.get("by") or ", ".join(x for x in (res.get("channel"), res.get("uploaded")) if x) or None,
                         licence=it.get("licence") or res.get("licence"))
            covers = entry.get("file_covers") if it["kind"] == "video" else None
            span = f"{covers[0]:.2f}-{covers[1]:.2f} s" if covers else "still"
            print(f"{i:8} ok       {span:18} {entry['size'][0]}x{entry['size'][1]}   {(entry.get('title') or '')[:90]}")
        elif res["status"] == "failed" and entry.get("status") == "ok":
            print(f"{i:8} FAILED   {res.get('error')}   (the file fetched earlier is kept)")
            continue
        else:
            entry.update(id=i, kind=it["kind"], plan=os.path.basename(a.plan), status=res["status"], error=res.get("error"))
            if res.get("note") and not entry.get("note"):
                entry["note"] = res["note"]
            entry.setdefault("source_url", res.get("source_url") or it.get("source"))
            print(f"{i:8} {res['status'].upper():8} {res.get('error') or res.get('note') or ''}")
        manifest[i] = entry
    clipkit.save_manifest(mpath, manifest)
    asked = sum(1 for it in plan["items"] if not a.ids or it["id"] in a.ids)
    print(f"RESULT   {counts['ok']} fetched, {counts['failed']} failed, {counts['held']} held, "
          f"{asked - len(results)} already there   ({os.path.relpath(mpath)})")
    return 1 if counts["failed"] else 0


# ---------- credits ---------------------------------------------------------------------------------------------

def credits(a):
    manifest = clipkit.load_manifest(a.manifest)
    if not manifest:
        clipkit.fail(f"{a.manifest}: nothing in it")
    used = None
    if a.plans:
        used = set()
        for p in a.plans:
            used |= {it["id"] for it in json.load(open(p, encoding="utf-8"))["items"] if not it.get("held")}
    lines, seen, flags = [], set(), 0
    for i, e in manifest.items():
        url = e.get("source_url") or ""
        if e.get("status") != "ok" or (used is not None and i not in used) or not url.startswith("http") or url in seen:
            continue
        seen.add(url)
        who = e.get("publication") or e.get("channel") or re.sub(r"^https?://(www\.)?([^/]+).*", r"\2", url)
        title = f', "{e["title"]}"' if e.get("title") else ""
        lines.append(f"{who}{title}: {url}")
        if e.get("licence") and LIMITS.search(e["licence"]):
            flags += 1
            lines.append(f"    FLAG  licence: {e['licence']} (it limits use; the owner decides)")
        elif e.get("licence"):
            lines.append(f"    licence: {e['licence']}")
    text = "\n".join(lines) + "\n"
    if a.out:
        open(a.out, "w", encoding="utf-8").write(text)
        print(f"{a.out}: {len(seen)} sources, {flags} with a licence that limits use")
    else:
        sys.stdout.write(text)
    return 0


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("look"); p.add_argument("url", nargs="?"); p.add_argument("--captions", action="store_true")
    p.add_argument("--find"); p.add_argument("--around", type=float); p.add_argument("--lang", default="en")
    p.add_argument("--vtt", help="read a caption file already on disk instead of an address"); p.set_defaults(fn=look)
    p = sub.add_parser("fetch"); p.add_argument("plan"); p.add_argument("ids", nargs="*"); p.add_argument("--manifest")
    p.add_argument("--pad", default="2.5:4", help="seconds fetched before 'in' and after 'out'")
    p.add_argument("--alt", action="store_true", help="use the alt source of the items named")
    p.add_argument("--again", action="store_true", help="fetch items that are already there too")
    p.add_argument("--jobs", type=int, default=3); p.add_argument("--browser"); p.add_argument("--locale", default="en-US")
    p.set_defaults(fn=fetch)
    p = sub.add_parser("credits"); p.add_argument("manifest"); p.add_argument("plans", nargs="*"); p.add_argument("--out")
    p.set_defaults(fn=credits)
    a = ap.parse_args()
    if a.cmd == "fetch" and a.alt and not a.ids:
        clipkit.fail("--alt needs the ids to use the alt source for")
    sys.exit(a.fn(a))


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes default to a narrower code page
    main()
