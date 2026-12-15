"""Proves a built deck in a real browser, and answers in a few lines.

    python check.py all      <dist> [--out review]     everything below, one summary; exit 1 if any PROBLEM
    python check.py shots    <dist> [--out review] [--sizes 1920x1080,1366x768,390x844] [--only <slide id>]
    python check.py layout   <dist> [--out review]     measurements only, no pictures
    python check.py offline  <dist>                    the web blocked: nothing asked for, nothing missing, clips play
    python check.py runtime  <dist>                    keys, places within slides, build timing, clips, presenter window
    python check.py inventory <dist>                   the slides and the places within each

`shots` visits every slide and every place within it (each diagram stage, gallery clip and tab) in its
finished state at each size, measures it, and joins the pictures into contact sheets that are cheap to
read: <out>/sheet-<size>-<n>.jpg. Look at the sheets; open a single picture in <out>/shots/ only to look
closer at something. The full report is <out>/check.json.

What is measured per state: content taller or wider than the slide, text that leaves the slide or is cut
off, text blocks that overlap, text under a readable size, pictures and clips that did not load.
The first two sizes are the screens a deck is presented on and their findings are PROBLEMs; the phone
size reports small diagram text as a NOTE, since a phone is for reading the deck, not presenting it.
Needs a Chromium-family browser (browser.py finds it); the contact sheets also need Pillow.
"""
import json
import os
import re
import sys
import time

import browser

SIZES = [(1920, 1080), (1366, 768), (390, 844)]

MEASURE = r"""
(() => {
  const slide = document.querySelector('.slide.is-active');
  const out = [];
  const desktop = innerWidth > 700;
  const least = desktop ? (innerWidth >= 1800 ? 11 : 9) : 9;
  const leastDrawn = desktop ? (innerWidth >= 1800 ? 10 : 8) : 8;
  const frame = slide.getBoundingClientRect();
  const words = el => (el.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 38);
  const add = (kind, el, text) => out.push({kind, what: el ? words(el) : '', text});
  if (desktop) {
    if (slide.scrollHeight > slide.clientHeight + 2) add('overflow', null, `the content is ${slide.scrollHeight - slide.clientHeight}px taller than the slide`);
    if (slide.scrollWidth > slide.clientWidth + 2) add('overflow', null, `the content is ${slide.scrollWidth - slide.clientWidth}px wider than the slide`);
    const index = document.querySelector('.slide-index');
    if (index && getComputedStyle(index.closest('.rail')).display !== 'none' && index.scrollHeight > index.clientHeight + 2)
      add('overflow', null, 'the index beside the slides is cut off: too many slides for it');
  } else if (document.documentElement.scrollWidth > innerWidth + 2) {
    add('overflow', null, `the page scrolls sideways by ${document.documentElement.scrollWidth - innerWidth}px`);
  }
  const boxes = [];
  slide.querySelectorAll('h1,h2,h3,p,span,button,a,strong,blockquote,li,small,text,em').forEach(el => {
    if (el.closest('.speaker-notes,[hidden],.sr-only,.placeholder')) return;
    if (![...el.childNodes].some(node => node.nodeType === 3 && node.textContent.trim()) && el.tagName !== 'text') return;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return;
    const style = getComputedStyle(el);
    if (style.visibility === 'hidden' || Number(style.opacity) === 0) return;
    const inSvg = el instanceof SVGElement;
    const size = parseFloat(style.fontSize) * (inSvg ? Math.abs(el.getScreenCTM()?.a || 1) : 1);
    const floor = inSvg ? leastDrawn : least;
    if (size < floor - 0.05) add(inSvg ? 'small-diagram' : 'small', el, `text is ${size.toFixed(1)}px; under ${floor}px it cannot be read from a seat`);
    if (desktop && (r.right > frame.right + 2 || r.bottom > frame.bottom + 2 || r.left < frame.left - 2 || r.top < frame.top - 2))
      add('outside', el, 'runs outside the slide');
    if (!inSvg && el.scrollWidth > el.clientWidth + 2 && style.overflowX !== 'visible') add('cut', el, 'is cut off at its edge');
    if (el.tagName !== 'EM' && el.tagName !== 'STRONG' && el.tagName !== 'SPAN' || inSvg) boxes.push({el, r});
  });
  for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
    const a = boxes[i], b = boxes[j];
    if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
    const w = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
    const h = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
    if (w > 3 && h > 3 && w * h > 0.12 * Math.min(a.r.width * a.r.height, b.r.width * b.r.height))
      add('overlap', a.el, `overlaps "${words(b.el)}"`);
  }
  slide.querySelectorAll('img').forEach(img => {
    if (img.closest('[hidden]') && !img.classList.contains('print-poster')) return;
    if (!img.complete || !img.naturalWidth) out.push({kind: 'broken', what: img.getAttribute('src') || '', text: 'the picture did not load'});
  });
  slide.querySelectorAll('video').forEach(video => {
    if (video.error || video.networkState === 3) out.push({kind: 'broken', what: video.currentSrc || video.querySelector('source')?.getAttribute('src') || '', text: 'the clip did not load'});
  });
  return out;
})()
"""

SETTLE = """
(async () => {
  await document.fonts.ready;
  const slide = document.querySelector('.slide.is-active');
  await Promise.all([...slide.querySelectorAll('img')].filter(img => !img.complete).map(img => new Promise(done => {
    img.addEventListener('load', done, {once: true}); img.addEventListener('error', done, {once: true}); setTimeout(done, 4000);
  })));
  await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
  return true;
})()
"""


def index_of(dist):
    index = os.path.join(dist, "index.html")
    if not os.path.exists(index):
        raise SystemExit(f"{index} does not exist. Build the deck first (deck.py build).")
    return browser.file_url(index)


def states(inventory, only=None):
    """Every (slide, place within it) pair, with a label."""
    for slide in inventory:
        if only and slide["id"] != only:
            continue
        count = slide["sub"]["count"] if slide["sub"] else 1
        for sub in range(count):
            label = f"{slide['index'] + 1:02d} {slide['id']}" + (f" · {sub + 1}/{count}" if count > 1 else "")
            yield slide, (sub if slide["sub"] else None), label


def sheet(pictures, path, columns, tile_width):
    """Joins (file, label) pictures into one image. Returns False when Pillow is missing."""
    try:
        from PIL import Image, ImageDraw, ImageFont
    except ImportError:
        return False
    tiles = []
    for file, label in pictures:
        image = Image.open(file).convert("RGB")
        height = min(round(image.height * tile_width / image.width), tile_width * 3)
        tiles.append((image.resize((tile_width, round(image.height * tile_width / image.width)), Image.LANCZOS).crop(
            (0, 0, tile_width, height)), label))
    try:
        font = ImageFont.load_default(size=17)
    except TypeError:
        font = ImageFont.load_default()
    rows = [tiles[i:i + columns] for i in range(0, len(tiles), columns)]
    heights = [max(tile.height for tile, _ in row) + 30 for row in rows]
    out = Image.new("RGB", (columns * tile_width + (columns + 1) * 8, sum(heights) + 8), "#1b1b1f")
    draw = ImageDraw.Draw(out)
    y = 8
    for row, height in zip(rows, heights):
        for i, (tile, label) in enumerate(row):
            x = 8 + i * (tile_width + 8)
            draw.text((x + 2, y), label, fill="#e8e8e8", font=font)
            out.paste(tile, (x, y + 24))
        y += height
    out.save(path, quality=80)
    return True


def visit(dist, out, sizes, only=None, pictures=True):
    """Walks every state at every size. Returns (findings, sheets, inventory)."""
    url = index_of(dist)
    findings, sheets = [], []
    if pictures:
        os.makedirs(os.path.join(out, "shots"), exist_ok=True)
    with browser.Browser() as b:
        page = b.page(sizes[0])
        page.media(reduced_motion=True)
        page.goto(url)
        inventory = page.eval("Deck.inventory()")
        for width, height in sizes:
            page.size(width, height)
            page.goto(url)                       # a fresh load at this size, as a viewer would open it
            page.eval("document.documentElement.dataset.settled = ''; 1")
            shots = []
            for slide, sub, label in states(inventory, only):
                page.eval(f"Deck.go({slide['index']}{'' if sub is None else ', ' + str(sub)}); Deck.finish(); 1")
                page.eval(SETTLE)
                for item in page.eval(MEASURE):
                    findings.append(dict(item, size=f"{width}x{height}", slide=label))
                if pictures:
                    file = os.path.join(out, "shots", f"{width}-{slide['index'] + 1:02d}-{slide['id']}"
                                        + ("" if sub is None else f"-{sub + 1}") + ".jpg")
                    page.shot(file, full=width <= 700)
                    shots.append((file, label))
            per = 12 if width > 700 else 10
            for n in range(0, len(shots), per):
                file = os.path.join(out, f"sheet-{width}-{n // per + 1}.jpg")
                if sheet(shots[n:n + per], file, 3 if width > 700 else 5, 640 if width > 700 else 300):
                    sheets.append(file)
        for error in dict.fromkeys(page.errors):
            findings.append(dict(kind="error", size="", slide="", what="", text=f"the page reported: {error[:200]}"))
    return findings, sheets, inventory


def grade(finding):
    if finding["kind"] == "small-diagram" and finding["size"].startswith("390"):
        return "NOTE"
    if finding["kind"] in ("small", "overlap") and finding["size"].startswith("390"):
        return "NOTE"
    return "PROBLEM"


def report_layout(findings, limit=24):
    """Findings as lines, the same finding at several sizes folded into one."""
    merged = {}
    for f in findings:
        slide = f["slide"].split(" · ")[0]          # the same finding in every stage of a slide is one finding
        key = (grade(f), slide, f["what"], re.sub(r"[\d.]+px", "Npx", f["text"]))
        merged.setdefault(key, dict(f, sizes=[]))["sizes"].append(f["size"])
    lines = []
    drawn = {}                                      # small diagram labels on a phone: one line per slide
    for key in [k for k, f in merged.items() if k[0] == "NOTE" and f["kind"] == "small-diagram"]:
        size = float(re.search(r"[\d.]+", merged.pop(key)["text"]).group())
        drawn[key[1]] = min(size, drawn.get(key[1], 99))
    for slide, size in sorted(drawn.items()):
        lines.append(f"NOTE slide {slide} on a phone: the diagram's labels are down to {size:.1f}px; there it reads as a picture, not as text")
    for (level, slide, what, _), f in sorted(merged.items(), key=lambda kv: (kv[0][0] != "PROBLEM", kv[0][1])):
        sizes = ", ".join(dict.fromkeys(s for s in f["sizes"] if s))
        where = f"slide {slide}" + (f" at {sizes}" if sizes else "") if slide else "deck"
        lines.append(f"{level} {where}: " + (f'"{what}" ' if what else "") + f["text"])
    lines.sort(key=lambda line: not line.startswith("PROBLEM"))
    problems = sum(line.startswith("PROBLEM") for line in lines)
    shown = lines[:limit] + ([f"... and {len(lines) - limit} more in check.json"] if len(lines) > limit else [])
    return shown, problems


# ---- offline -----------------------------------------------------------------------------------------
def static_audit(dist):
    """Web addresses the deck would need to draw or run, found by reading its files."""
    found = []
    for folder, _, names in os.walk(dist):
        for name in names:
            if not name.lower().endswith((".html", ".css", ".js", ".svg")):
                continue
            path = os.path.join(folder, name)
            with open(path, encoding="utf-8", errors="replace") as handle:
                text = handle.read()
            hits = re.findall(r"""<(?:link|script|img|video|audio|source|iframe|embed|object|image|use)\b[^>]*?(?:src|href|data|poster)\s*=\s*["']((?:https?:)?//[^"']+)""", text, re.I)
            hits += re.findall(r"""url\(\s*["']?((?:https?:)?//[^"')]+)""", text, re.I)
            hits += re.findall(r"""@import\s+["']((?:https?:)?//[^"']+)""", text, re.I)
            hits += re.findall(r"""(?:fetch|import)\(\s*["']((?:https?:)?//[^"']+)""", text)
            found += [(os.path.relpath(path, dist), hit) for hit in hits if "www.w3.org" not in hit]
    return found


def offline(dist):
    url = index_of(dist)
    lines = [f"PROBLEM {file} needs {address} from the web" for file, address in static_audit(dist)]
    missing = []
    for file, refs in local_references(dist).items():
        missing += [f"PROBLEM {file} names {ref}, which is not in the folder" for ref in refs
                    if not os.path.exists(os.path.join(dist, os.path.dirname(file), ref))]
    lines += missing
    played = total = 0
    with browser.Browser() as b:
        page = b.page((1366, 768), block_web=True)
        page.goto(url)
        inventory = page.eval("Deck.inventory()")
        for slide, sub, label in states(inventory):
            page.eval(f"Deck.go({slide['index']}{'' if sub is None else ', ' + str(sub)}); 1")
            state = page.eval("""(async () => {
              const video = [...document.querySelectorAll('.slide.is-active video')].find(v => !v.closest('[hidden]'));
              if (!video) return null;
              video.muted = true;
              try { await video.play(); } catch (error) { return {ok: false, why: String(error)}; }
              await new Promise(done => setTimeout(done, 450));
              const ok = video.currentTime > 0 && video.videoWidth > 0 && !video.error;
              video.pause();
              return {ok, why: video.error ? 'the file cannot be decoded' : 'it did not advance'};
            })()""")
            if state:
                total += 1
                played += bool(state["ok"])
                if not state["ok"]:
                    lines.append(f"PROBLEM slide {label}: the clip does not play ({state['why']})")
        if page.eval("!!document.getElementById('notes-toggle')"):
            page.eval("Deck.openPresenter(); 1")
            page.wait(0.8)
        for address in dict.fromkeys(page.blocked):
            lines.append(f"PROBLEM the deck asked the web for {address}")
        for address, why in dict.fromkeys(page.failed):
            if not address.startswith(("http:", "https:")):
                lines.append(f"PROBLEM {address.rsplit('/', 1)[-1]} could not be loaded ({why})")
        for error in dict.fromkeys(page.errors):
            if "ERR_BLOCKED_BY_CLIENT" not in error:
                lines.append(f"PROBLEM the page reported: {error[:200]}")
    lines = list(dict.fromkeys(lines))
    summary = (f"offline: {len(inventory)} slides opened from disk with the web blocked; {played} of {total} clips played; "
               f"{sum(l.startswith('PROBLEM') for l in lines)} problems")
    return lines, summary


def local_references(dist):
    """file -> the local files it names, for every HTML and CSS file in the deck."""
    refs = {}
    for folder, _, names in os.walk(dist):
        for name in names:
            path = os.path.join(folder, name)
            if name.lower().endswith(".html"):
                pattern = r"""(?:src|href|poster)\s*=\s*["']([^"'#?]+)"""
            elif name.lower().endswith(".css"):
                pattern = r"""url\(\s*["']?([^"')#?]+)"""
            else:
                continue
            with open(path, encoding="utf-8", errors="replace") as handle:
                found = re.findall(pattern, handle.read())
            refs[os.path.relpath(path, dist)] = sorted({ref for ref in found if not re.match(r"[a-z]+:|//|data:", ref, re.I) and ref.strip()})
    return refs


# ---- runtime -----------------------------------------------------------------------------------------
def runtime(dist):
    url = index_of(dist)
    lines, passed = [], []

    def expect(ok, name, detail=""):
        (passed if ok else lines).append(name if ok else f"PROBLEM {name}" + (f": {detail}" if detail else ""))

    with browser.Browser() as b:
        page = b.page((1366, 768))
        page.goto(url)
        at = lambda: page.eval("Deck.state()")
        inventory = page.eval("Deck.inventory()")
        timing = page.eval("Deck.timing")
        keys = page.eval("document.documentElement.dataset.keys")
        n = len(inventory)
        forward, back = ("ArrowRight", "ArrowLeft") if keys == "linear" else ("ArrowDown", "ArrowUp")

        # slides by key, and the ends
        page.eval("Deck.go(0); 1")
        if keys != "linear":
            for _ in range(n + 1):
                page.key(forward)
            expect(at()["index"] == n - 1, "Down reaches the last slide and stops there", f"at slide {at()['index'] + 1} of {n}")
            page.key(back)
            expect(at()["index"] == max(0, n - 2), "Up goes back one slide")
        page.key("Home")
        expect(at()["index"] == 0, "Home goes to the first slide")
        page.key("End")
        expect(at()["index"] == n - 1, "End goes to the last slide")

        # places within a slide
        if keys != "linear":
            for slide in [s for s in inventory if s["sub"]]:
                count = slide["sub"]["count"]
                page.eval(f"Deck.go({slide['index']}, 0); 1")
                for _ in range(count + 1):
                    page.key("ArrowRight")
                state = at()
                expect(state["index"] == slide["index"] and state["sub"]["index"] == count - 1,
                       f"Right walks the {count} places of slide {slide['index'] + 1} and stops", json.dumps(state["sub"]))
                page.key("ArrowLeft")
                expect(at()["sub"]["index"] == max(0, count - 2), f"Left steps back within slide {slide['index'] + 1}")
        # one forward key through everything, as a clicker sends it
        page.eval("Deck.go(0, 0); 1") if inventory[0]["sub"] else page.eval("Deck.go(0); 1")
        total = sum(s["sub"]["count"] if s["sub"] else 1 for s in inventory)
        seen = {(0, 0)}
        for _ in range(total + 2):
            page.key("PageDown")
            state = at()
            seen.add((state["index"], state["sub"]["index"] if state["sub"] else 0))
        expect(len(seen) == total and at()["index"] == n - 1, f"Page Down visits all {total} states in order", f"saw {len(seen)}")
        # a modified key is left alone
        page.eval("Deck.go(0); 1")
        page.call("Input.dispatchKeyEvent", {"type": "rawKeyDown", "key": "ArrowDown", "code": "ArrowDown",
                                             "windowsVirtualKeyCode": 40, "modifiers": 8})
        expect(at()["index"] == 0, "Shift+Down is left to the browser")
        # arriving by address
        sub_slide = next((s for s in inventory if s["sub"] and s["sub"]["count"] > 1), None)
        if sub_slide:
            page.goto("about:blank")
            page.goto(url + f"#{sub_slide['id']}/2")
            state = at()
            expect(state["id"] == sub_slide["id"] and state["sub"]["index"] == 1, "an address with #slide/2 opens that place")
            page.goto(url)

        # build timing: stage k (from 0) begins at delay + k * (draw + gap)
        story = next((s for s in inventory if s["sub"] and s["sub"]["kind"] == "stages"), None)
        if story and timing["delay"] + timing["draw"] + timing["gap"] >= 600:
            page.eval("Deck.go(0); 1")
            page.eval(f"Deck.go({story['index']}); 1")
            start = time.monotonic()
            stage = lambda: page.eval("document.querySelector('.slide.is-active [data-story]').dataset.stage")
            step = (timing["draw"] + timing["gap"]) / 1000
            delay = timing["delay"] / 1000
            checks = []
            if delay >= 0.5:
                page.wait(max(0, delay * 0.5 - (time.monotonic() - start)))
                checks.append((stage(), "0", "nothing is drawn during the opening pause"))
            for k in range(min(story["sub"]["count"], 3)):
                page.wait(max(0, delay + k * step + step * 0.5 - (time.monotonic() - start)))
                checks.append((stage(), str(k + 1), f"stage {k + 1} is showing {delay + k * step + step * 0.5:.1f} s after arriving"))
            for got, want, name in checks:
                expect(got == want, name, f"the diagram was at stage {got}")
            page.key("ArrowRight" if keys != "linear" else "PageDown")
            taken = stage()
            page.wait(step + 0.3)
            expect(stage() == taken, "a key during the build takes over and the build stops")

        # clips: one at a time, started after the arrival delay, never restarted against a pause
        clip = next((s for s in inventory if s["videos"]), None)
        if clip:
            playing = "[...document.querySelectorAll('video')].filter(v => !v.paused).length"
            page.eval("Deck.go(0); 1")
            page.eval(f"Deck.go({clip['index']}); 1")
            page.wait(timing["video"] / 1000 + 0.9)
            expect(page.eval(playing) == 1, "the visible clip starts by itself after the arrival delay", f"{page.eval(playing)} playing")
            other = next((s for s in inventory if s["index"] != clip["index"]), None)
            page.eval(f"Deck.go({other['index']}); 1")
            page.wait(0.2)
            expect(page.eval(playing) == 0, "leaving the slide pauses its clip")
            page.eval(f"Deck.go({clip['index']}); 1")
            page.wait(0.15)
            page.eval(f"Deck.go({other['index']}); 1")
            page.wait(timing["video"] / 1000 + 0.6)
            expect(page.eval(playing) == 0, "a clip left before its delay never starts in the background")
            if clip["sub"] and clip["sub"]["kind"] == "tabs" and clip["videos"] > 1:
                page.eval(f"Deck.go({clip['index']}, 0); 1")
                page.wait(timing["video"] / 1000 + 0.7)
                page.eval("Deck.select(1); 1")
                page.wait(timing["video"] / 1000 + 0.9)
                expect(page.eval(playing) == 1, "changing clip pauses the old one and starts the new one", f"{page.eval(playing)} playing")

        # presenter window
        if page.eval("!!document.getElementById('notes-toggle')"):
            page.eval("Deck.go(0); 1")
            expect(page.eval("[...document.querySelectorAll('.speaker-notes')].every(notes => notes.hidden)"),
                   "speaker notes are hidden in the audience window")
            page.eval("Deck.openPresenter(); 1")
            target = b.until(lambda: next((t for t in b.targets() if "presenter.html" in t.get("url", "")), None), 8, 0.2)
            if not target:
                expect(False, "the presenter window opens", "no window appeared")
            else:
                notes = b.page(None, target["targetId"])
                connected = b.until(lambda: "Connected" in (notes.eval("document.getElementById('connection').textContent") or ""), 8, 0.2)
                expect(bool(connected), "the presenter window connects to the deck")
                expect(notes.eval("document.getElementById('slide-title').textContent") == inventory[0]["title"],
                       "the presenter window shows the current slide")
                if n > 1:
                    notes.key("ArrowDown")
                    moved = b.until(lambda: at()["index"] == 1, 4, 0.1)
                    expect(bool(moved), "a key in the presenter window moves the audience window")
                    shown = b.until(lambda: notes.eval("document.getElementById('slide-title').textContent") == inventory[1]["title"], 4, 0.1)
                    expect(bool(shown), "and the presenter window follows")
                before = at()["index"]
                page.eval("window.postMessage({type: 'deck-presenter-command', channel: 'forged', command: 'first'}, '*'); 1")
                page.wait(0.3)
                expect(at()["index"] == before, "a command from any other window is ignored")
                for error in dict.fromkeys(notes.errors):
                    lines.append(f"PROBLEM the presenter window reported: {error[:200]}")
        for error in dict.fromkeys(page.errors):
            lines.append(f"PROBLEM the page reported: {error[:200]}")
    summary = f"runtime: {len(passed)} checks passed, {len(lines)} failed"
    return lines, summary, passed


# ---- commands ----------------------------------------------------------------------------------------
def parse_sizes(text):
    try:
        return [tuple(int(part) for part in size.lower().split("x")) for size in text.split(",")]
    except ValueError:
        raise SystemExit(f"--sizes is {text!r}, expected a form like 1920x1080,1366x768")


def main(args):
    if len(args) < 2 or args[0] not in ("all", "shots", "layout", "offline", "runtime", "inventory"):
        raise SystemExit(__doc__)
    command, dist = args[0], os.path.abspath(args[1])
    option = lambda flag, default=None: args[args.index(flag) + 1] if flag in args else default
    out = os.path.abspath(option("--out", os.path.join(os.path.dirname(dist), "review")))
    sizes = parse_sizes(option("--sizes")) if option("--sizes") else SIZES
    if command == "inventory":
        with browser.Browser() as b:
            page = b.page()
            page.goto(index_of(dist))
            for slide in page.eval("Deck.inventory()"):
                sub = slide["sub"]
                print(f"{slide['index'] + 1:02d} {slide['id']:<20} {slide['layout']:<9}"
                      + (f" {sub['count']} {sub['kind']}: {' | '.join(sub['labels'])}" if sub else "")
                      + (f"  [{slide['videos']} clip(s)]" if slide["videos"] else "") + ("" if slide["notes"] else "  [no notes]"))
        return 0
    report, problems = {}, 0
    if command in ("all", "shots", "layout"):
        os.makedirs(out, exist_ok=True)
        findings, sheets, inventory = visit(dist, out, sizes, option("--only"), pictures=command != "layout")
        lines, count = report_layout(findings)
        problems += count
        total = sum(1 for _ in states(inventory, option("--only")))
        print(f"layout: {total} states at {', '.join(f'{w}x{h}' for w, h in sizes)}; {count} problems")
        print("\n".join(lines) if lines else "  nothing leaves its slide, overlaps, is cut off or is too small")
        for file in sheets:
            print(f"  sheet: {file}")
        if command != "layout" and not sheets:
            print(f"  no contact sheets (Pillow is not installed); the single pictures are in {os.path.join(out, 'shots')}")
        report["layout"] = findings
    if command in ("all", "offline"):
        lines, summary = offline(dist)
        problems += sum(line.startswith("PROBLEM") for line in lines)
        print(summary)
        print("\n".join("  " + line for line in lines[:15]) if lines else "  nothing asked of the web, nothing missing")
        report["offline"] = lines
    if command in ("all", "runtime"):
        lines, summary, passed = runtime(dist)
        problems += len(lines)
        print(summary)
        for line in lines:
            print("  " + line)
        report["runtime"] = dict(failed=lines, passed=passed)
    if command in ("all", "shots", "layout"):
        with open(os.path.join(out, "check.json"), "w", encoding="utf-8") as handle:
            json.dump(report, handle, indent=1)
    print(f"{'PROBLEMS: ' + str(problems) if problems else 'all checks passed'}")
    return 1 if problems else 0


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes and files default to a narrower code page
    raise SystemExit(main(sys.argv[1:]))
