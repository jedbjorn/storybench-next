#!/usr/bin/env python3
# Modified by Storybench for cross-platform production. See ../NOTICE.
"""The channel profile: who the videos are for and how their owner likes them made.

    channel.py check [--deep]              are the programs the tools need installed? --deep also reads a test clip
                                           with the screen reader and checks the speech model. Programs only the
                                           optional clips skill uses are listed as ok or absent and fail nothing
    channel.py init DIR                    put a starter channel.json and brand/ in DIR (never overwrites)
    channel.py show [--dir DIR] [--json]   find channel.json in DIR or above it, check it, print what it resolves to
    channel.py project NAME                make a project folder (source/ assets/ content/ published/ README.md)
    channel.py video PROJECT SLUG          make content/YYYY-MM-SLUG/ in a project, with its edit/ and work/ folders
    channel.py specimen BRAND.json OUTDIR  draw one of each graphic in the brand's look, and a sheet of them all

channel.json sits at the top of the folder that holds the video projects. It names the brand file (the look) and
holds what the skills otherwise have to ask every time: where the facecam is, which words the transcriber gets
wrong, what must never be on screen, how many thumbnails to offer, how the descriptions should sound.
The tools themselves only ever take BRAND.json; the profile is read by the skills (and by a person).
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
TEMPLATES = os.path.join(os.path.dirname(HERE), "templates")

if os.name == "nt":
    MSYS2 = "MSYS2 UCRT64 shell: pacman -S mingw-w64-ucrt-x86_64-{}, then C:\\msys64\\ucrt64\\bin on the PATH"
    NEEDS = [  # program, what stops working without it, how to install it on Windows (open a new terminal afterwards)
        ("ffmpeg", "everything", "winget install Gyan.FFmpeg"),
        ("ffprobe", "everything", "comes with ffmpeg"),
        ("rsvg-convert", "all graphics", MSYS2.format("librsvg")),
        ("magick", "thumbnails, the specimen sheet", "winget install ImageMagick.ImageMagick"),
        ("fc-match", "fonts for graphics", MSYS2.format("fontconfig")),
        ("tesseract", "reading on-screen text (redaction checks)", "winget install UB-Mannheim.TesseractOCR"),
        ("uv", "transcription (runs faster-whisper without installing it)", "winget install astral-sh.uv"),
    ]
else:
    NEEDS = [  # program, what stops working without it, package names (Arch / Debian / Homebrew)
        ("ffmpeg", "everything", "ffmpeg / ffmpeg / ffmpeg"),
        ("ffprobe", "everything", "comes with ffmpeg"),
        ("rsvg-convert", "all graphics", "librsvg / librsvg2-bin / librsvg"),
        ("magick", "thumbnails, the specimen sheet", "imagemagick / imagemagick / imagemagick"),
        ("fc-match", "fonts for graphics", "fontconfig / fontconfig / fontconfig"),
        ("tesseract", "reading on-screen text (redaction checks)", "tesseract tesseract-data-eng / tesseract-ocr / tesseract"),
        ("uv", "transcription (runs faster-whisper without installing it)", "uv / pipx install uv / uv"),
    ]
OPTIONAL = [  # program, what it is for, how to install it; a missing one is reported and fails nothing
    ("yt-dlp", "the clips skill: downloading a clip's seconds from a video site", "install yt-dlp separately"),
    ("browser", "the clips skill: screenshots of pages", "Chrome, Chromium, Edge or Brave, or pass --browser PATH"),
]


def check(a):
    missing = 0
    for prog, why, pkg in NEEDS:
        path = shutil.which(prog)
        missing += not path
        print(f"{'ok     ' if path else 'MISSING'} {prog:13} {path or 'needed for: ' + why + '   (' + pkg + ')'}")
    # The native reader uses a pinned descriptor. The renderer also needs square-pixel scaling.
    for command, args, feature in (
        ("ffmpeg", ["-protocols"], "fd"),
        ("ffprobe", ["-protocols"], "fd"),
        ("ffmpeg", ["-h", "filter=scale"], "reset_sar"),
    ):
        if shutil.which(command):
            result = subprocess.run([command, "-hide_banner", *args], stdout=subprocess.PIPE,
                                    stderr=subprocess.STDOUT, timeout=15)
            if result.returncode or feature.encode() not in result.stdout.split():
                print(f"MISSING {command} {feature} support. Install a recent full FFmpeg build for video editing.")
                missing += 1
    try:
        import PIL
        print(f"ok      Pillow        {PIL.__version__}")
    except ImportError:
        missing += 1
        print("MISSING Pillow        needed for: callouts   (python -m pip install pillow)")
    print(f"ok      python        {sys.version.split()[0]}" if sys.version_info >= (3, 10)
          else f"OLD     python        {sys.version.split()[0]}: 3.10 or newer is needed")
    import kit
    for prog, why, pkg in OPTIONAL:
        path = kit.find_browser() if prog == "browser" else shutil.which(prog)
        print(f"{'ok     ' if path else 'absent '} {prog:13} {path or 'optional, only for ' + why + '   (' + pkg + ')'}")
    if a.deep:
        missing += deep(a)
    sys.exit(1 if missing or sys.version_info < (3, 10) else 0)


def deep(a):
    """Do the two readers work here? Screen text: a clip with one line of small light-on-dark text goes through
    screen_text.py and must be found. Speech: faster-whisper must load; say whether its model is downloaded."""
    path = find(a.dir)
    ch = json.load(open(path, encoding="utf-8")) if path else {}
    rec = ch.get("recording") or {}
    lang, model = rec.get("screen_language") or "eng", (rec.get("transcribe") or {}).get("model") or "large-v3-turbo"
    bad = 0
    langs = subprocess.run(["tesseract", "--list-langs"], capture_output=True, text=True, encoding="utf-8")
    have = (langs.stdout + langs.stderr).split()
    if lang not in have:
        bad += 1
        print(f"MISSING tesseract data for '{lang}' (installed: {', '.join(w for w in have if len(w) == 3)}): "
              f"install the language pack for that language, or put {lang}.traineddata (from "
              f"github.com/tesseract-ocr/tessdata) in its tessdata folder")
    else:
        with tempfile.TemporaryDirectory() as tmp:
            svg, png, clip, dump = (os.path.join(tmp, n) for n in ("t.svg", "t.png", "t.mp4", "t.json"))
            open(svg, "w", encoding="utf-8").write('<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720"><rect width="1280" height="720" '
                                 'fill="#1e1e1e"/><text x="90" y="300" font-family="sans-serif" font-size="15" fill="#c8c8c8">'
                                 'Signed in as sphinx4821 on the test account</text></svg>')
            quiet = dict(stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            subprocess.run(["rsvg-convert", svg, "-o", png], check=True)
            subprocess.run(["ffmpeg", "-v", "error", "-y", "-loop", "1", "-t", "2", "-i", png, "-r", "30", "-pix_fmt", "yuv420p", clip], check=True)
            subprocess.run([sys.executable, os.path.join(HERE, "screen_text.py"), "read", clip, dump, "--fps", "2", "--lang", lang], **quiet)
            ok = os.path.exists(dump) and subprocess.run([sys.executable, os.path.join(HERE, "screen_text.py"), "find", dump, "--pattern",
                                                          r"sphinx\s*4821", "--expect-hits"], **quiet).returncode == 0
            bad += not ok
            print(f"{'ok     ' if ok else 'FAILED '} screen text    a line of 15 px light-on-dark text in a test clip was "
                  f"{'read back' if ok else 'NOT read back'} (tesseract, language {lang})")
    if shutil.which("uv"):
        run = subprocess.run(["uv", "run", "--python", "3.12", "--with", "faster-whisper", "python", "-c",
                              "import faster_whisper; print(faster_whisper.__version__)"], capture_output=True, text=True, encoding="utf-8")
        if run.returncode:
            bad += 1
            print(f"FAILED  speech        faster-whisper does not load through uv: {run.stderr.strip().splitlines()[-1][:160] if run.stderr.strip() else ''}")
        else:
            hub = os.path.join(os.environ.get("HF_HOME") or os.path.join(os.path.expanduser("~"), ".cache", "huggingface"), "hub")
            cached = [d for d in (os.listdir(hub) if os.path.isdir(hub) else []) if d.startswith("models--") and d.endswith(f"faster-whisper-{model}")]
            where = (f"model {model} is downloaded ({os.path.join(hub, cached[0])})" if cached else
                     f"model {model} is not downloaded yet: the first transcription fetches it into {hub} (large-v3-turbo is about 1.6 GB)")
            print(f"ok      speech        faster-whisper {run.stdout.strip()} loads; {where}")
    return bad


def init(a):
    os.makedirs(a.dir, exist_ok=True)
    made = []
    for name in ("channel.json", "brand"):
        src, dst = os.path.join(TEMPLATES, name), os.path.join(a.dir, name)
        if os.path.exists(dst):
            print(f"kept    {dst} (already there)")
            continue
        (shutil.copytree if os.path.isdir(src) else shutil.copy)(src, dst)
        made.append(dst)
        print(f"wrote   {dst}")
    for sub in ("fonts", "logo"):
        os.makedirs(os.path.join(a.dir, "brand", sub), exist_ok=True)
    if not made:
        print("nothing written: this folder is already set up")


def workspace(start):
    path = find(start)
    if not path:
        sys.exit(f"no channel.json in {os.path.abspath(start)} or above it: run the setup skill first")
    return os.path.dirname(path)


def project(a):
    """source/ (raw footage, never edited) -> content/ (drafts) -> published/ (what goes online)."""
    root = workspace(a.dir)
    p = os.path.join(root, a.name)
    for sub in ("source", "assets/graphics", "content", "published"):
        os.makedirs(os.path.join(p, sub), exist_ok=True)
    readme = os.path.join(p, "README.md")
    if os.path.exists(readme):
        print(f"kept    {readme} (already there)")
    else:
        text = open(os.path.join(TEMPLATES, "project-README.md"), encoding="utf-8").read()
        open(readme, "w", encoding="utf-8").write(text.replace("{{project}}", a.name))
        print(f"wrote   {readme}")
    print(f"project {p}\nraw footage goes in {os.path.join(p, 'source')}")


def video(a):
    root = workspace(a.dir)
    p = a.project if os.path.isdir(a.project) else os.path.join(root, a.project)
    if not os.path.isdir(os.path.join(p, "content")):
        sys.exit(f"{p} is not a project folder (no content/): channel.py project NAME makes one")
    import datetime
    stamp = a.month or datetime.date.today().strftime("%Y-%m")
    v = os.path.join(p, "content", f"{stamp}-{a.slug}")
    for sub in ("edit", "work"):
        os.makedirs(os.path.join(v, sub), exist_ok=True)
    print(f"video   {v}\nspecs and scripts go in edit/, anything that can be made again in work/; "
          f"the review page and the cuts stay at the top")


def find(start):
    d = os.path.abspath(start)
    while True:
        p = os.path.join(d, "channel.json")
        if os.path.isfile(p):
            return p
        if os.path.dirname(d) == d:
            return None
        d = os.path.dirname(d)


def luminance(hex_):
    h = hex_.lstrip("#")
    h = "".join(ch * 2 for ch in h) if len(h) == 3 else h
    rgb = [int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    r, g, b = [v / 12.92 if v <= 0.03928 else ((v + 0.055) / 1.055) ** 2.4 for v in rgb]
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def contrast(a, b):
    la, lb = sorted((luminance(a), luminance(b)), reverse=True)
    return (la + 0.05) / (lb + 0.05)


def brand_problems(brand):
    """Things a person would want to know before rendering with this brand. The brand has already loaded."""
    out = []
    for role, family in brand.f.items():
        if family in ("serif", "sans-serif", "monospace"):
            continue
        got = subprocess.run(["fc-match", "-f", "%{family}", family], env=brand.env, capture_output=True, text=True, encoding="utf-8").stdout
        if family.lower() not in got.lower():
            out.append(f"font for {role}: '{family}' is not installed or in the kit's fonts folder; '{got}' would be used")
    c = brand.c
    for fg, bg, floor in (("text", "background", 4.5), ("highlight", "background", 3.0), ("accent", "background", 3.0),
                          ("thumbnail_headline", "background", 4.5), ("caption", "caption_edge", 4.5),
                          ("caption_highlight", "caption_edge", 4.5)):
        r = contrast(c[fg], c[bg])
        if r < floor:
            out.append(f"contrast: {fg} {c[fg]} on {bg} {c[bg]} is {r:.1f}:1 (under {floor}:1, hard to read)")
    return out


def show(a):
    import kit
    path = find(a.dir)
    if not path:
        sys.exit(f"no channel.json in {os.path.abspath(a.dir)} or above it: run the setup skill first "
                 f"(or: channel.py init DIR)")
    root = os.path.dirname(path)
    ch = json.load(open(path, encoding="utf-8"))
    brand_path = os.path.normpath(os.path.join(root, ch.get("brand", "brand/brand.json")))
    problems = []
    brand = None
    if not os.path.isfile(brand_path):
        problems.append(f"brand file not found: {brand_path}")
    else:
        brand = kit.Brand(brand_path)
        problems += brand_problems(brand)
    if not (ch.get("channel") or {}).get("name") or ch["channel"]["name"] == "Your Channel":
        problems.append("channel.name is still the starter value: setup has not been finished")
    for group in ("hide", "ask"):
        for item in (ch.get("privacy") or {}).get(group, []):
            try:
                re.compile(item.get("pattern", ""))
            except re.error as err:
                problems.append(f"privacy.{group} '{item.get('what')}': pattern does not compile ({err})")
    res = {"channel_file": path, "root": root, "brand_file": brand_path, "tools": HERE, "problems": problems,
           "channel": ch}
    if brand:
        res["brand"] = {"name": brand.name, "roles": brand.c, "fonts": brand.f, "cards": brand.cards,
                        "thumbnail": brand.thumbnail, "mark": bool(brand.mark)}
    if a.json:
        print(json.dumps(res, indent=1, ensure_ascii=False))
        return
    rec, pub, priv = ch.get("recording") or {}, ch.get("publish") or {}, ch.get("privacy") or {}
    face = (rec.get("facecam") or {}).get("box")
    rows = [("channel", f"{ch['channel'].get('name')}   ({path})"), ("root", root), ("brand", brand_path), ("tools", HERE)]
    if brand:
        rows += [("look", ", ".join(f"{k} {v}" for k, v in brand.c.items() if k in ("background", "text", "accent", "highlight"))),
                 ("fonts", ", ".join(f"{k}: {v}" for k, v in brand.f.items())),
                 ("cards", f"title {brand.cards['title_seconds']} s, chapter {brand.cards['chapter_seconds']} s, sound {brand.cards['sound']}"),
                 ("thumbnail", f"layout {brand.thumbnail['layout']}, {(pub.get('thumbnails') or {}).get('options', 1)} options, "
                               + (f"headshot from {((pub.get('thumbnails') or {}).get('headshot') or {}).get('fps', 3)} frames a second for "
                                  f"{((pub.get('thumbnails') or {}).get('headshot') or {}).get('seconds', 15)} s"
                                  if (pub.get("thumbnails") or {}).get("face") else "no face"))]
    rows += [("language", f"{ch['channel'].get('language', 'en')} spoken, model {(rec.get('transcribe') or {}).get('model', 'large-v3-turbo')}; "
                          f"screen text {rec.get('screen_language', 'eng')}"),
             ("facecam", "W:H:X:Y " + ":".join(str(face[i]) for i in (2, 3, 0, 1)) + "   X:Y:W:H " + ":".join(map(str, face))
              if face else "none"),
             ("glossary", rec.get("glossary") or "(none)")]
    rows += [("hide", f"{i.get('what')}: {i.get('pattern')}") for i in priv.get("hide", [])] or [("hide", "(nothing listed)")]
    rows += [("ask", f"{i.get('what')}: {i.get('pattern')}") for i in priv.get("ask", [])]
    short = pub.get("short") or {}
    rows += [("platforms", ", ".join(pub.get("platforms", [])) + f"   upload {pub.get('upload', 'by hand')}, review {pub.get('review', '')}"),
             ("short", f"{short.get('seconds', ['', ''])[0]} to {short.get('seconds', ['', ''])[1]} s" if short.get("make") else "none")]
    cl = (ch.get("edit") or {}).get("clips") or {}
    mo, br = cl.get("montage") or {}, cl.get("broll") or {}
    span = mo.get("seconds") or [25, 40]
    rows += [("clips", "never: no footage or pages from other people" if cl.get("use") == "never" else
              f"{cl.get('use', 'when asked')}; montage {span[0]} to {span[1]} s, labels {'on' if mo.get('labels', True) else 'off'}, "
              f"ending card {'on' if mo.get('ending_card', True) else 'off'}; b-roll labels {'on' if br.get('labels', True) else 'off'}; "
              f"credits {cl.get('credits', 'in the upload text')}" + ("" if cl else "   (edit.clips is not set: these are the starter values)"))]
    ag = (ch.get("working") or {}).get("agents")
    rules = os.path.normpath(os.path.join(HERE, "..", "delegation.md"))
    if not ag:
        rows += [("agents", f"not set (working.agents): this session does every step; the tiers are explained in {rules}")]
    else:
        rows += [("agents", f"design: {', '.join(ag.get('design', [])) or '(none)'}   bulk: {', '.join(ag.get('bulk', [])) or '(none)'}   "
                            f"effort: {ag.get('effort', 'high')}   delegate {'on' if ag.get('delegate', True) else 'off'}   rules: {rules}")]
    for k, v in rows:
        print(f"{k:10} {v}")
    for p in problems:
        print(f"PROBLEM    {p}")
    sys.exit(1 if problems else 0)


def specimen(a):
    """One of each graphic, drawn with sample words, so the owner can see their look before any video exists."""
    import kit
    import vertical
    brand = kit.Brand(a.brand)
    os.makedirs(a.outdir, exist_ok=True)
    out = lambda n: os.path.join(a.outdir, n)
    run = lambda *cmd: subprocess.run(list(cmd), check=True, stdout=subprocess.DEVNULL)
    tool = lambda n: os.path.join(HERE, n)
    name = brand.name
    sep = f" {brand.separator} "
    with tempfile.TemporaryDirectory() as tmp:
        t = lambda n: os.path.join(tmp, n)
        # stand-ins for footage: a grey "screen", a tall "screenshot" and a "face"
        run("magick", "-size", "1920x1080", "gradient:#6f7682-#3c424d", "-fill", "#ffffff22", "-draw",
            "roundrectangle 140,110 1780,900 18,18", "-fill", "#ffffff18", "-draw", "rectangle 140,110 1780,170", t("screen.png"))
        run("magick", "-size", "800x1000", "gradient:#7d8794-#444b57", "-fill", "#ffffff30", "-draw",
            "roundrectangle 70,90 730,330 16,16", "-fill", "#ffffff20", "-draw", "roundrectangle 70,380 730,520 16,16",
            "-draw", "roundrectangle 70,570 730,910 16,16", t("shot.png"))
        run("magick", "-size", "600x600", "xc:#8a94a3", "-fill", "#5b6472", "-draw", "circle 300,235 300,345",
            "-draw", "ellipse 300,640 210,230 0,360", t("face.png"))
        run("magick", t("screen.png"), "-resize", "800x800^", "-gravity", "center", "-extent", "800x800", t("square.png"))

        # title card and chapter card (a frame from the hold, after the lines have faded in)
        run(sys.executable, tool("title_card.py"), a.brand, t("title.mp4"), "--eyebrow", name, "--line", "A title in two lines.",
            "--line", "i:The second one.", "--sub", sep.join(["one", "two", "three"]), "--no-swell")
        hold = max(0.5, brand.cards["title_seconds"] - 0.8)
        run("ffmpeg", "-v", "error", "-y", "-ss", f"{hold:.2f}", "-i", t("title.mp4"), "-frames:v", "1", out("1-title-card.png"))
        run(sys.executable, tool("title_card.py"), a.brand, t("chapter.mov"), "--overlay", "--eyebrow", "Part 01", "--line", "The chapter name")
        hold = max(0.5, brand.cards["chapter_seconds"] - 0.8)
        run("ffmpeg", "-v", "error", "-y", "-i", t("screen.png"), "-ss", f"{hold:.2f}", "-i", t("chapter.mov"), "-filter_complex",
            "[0:v][1:v]overlay=format=auto", "-frames:v", "1", out("2-chapter-card.png"))

        # lower third and callout over the "screen"
        run(sys.executable, tool("lower_third.py"), a.brand, t("lower.png"), "--eyebrow", "What this clip is", "--title", "A name or a subject",
            "--stat", "first fact", "--stat", "second fact")
        run(sys.executable, tool("callout.py"), a.brand, t("callout.mov"), "--eyebrow", "Correction", "--text", "a note with one *marked* word",
            "--pos=-60:120")
        run("ffmpeg", "-v", "error", "-y", "-i", t("screen.png"), "-i", t("lower.png"), "-ss", "2", "-i", t("callout.mov"), "-filter_complex",
            "[0:v][1:v]overlay=format=auto[a];[a][2:v]overlay=format=auto", "-frames:v", "1", out("3-lower-third-and-callout.png"))

        # thumbnail in the brand's own layout
        layout = brand.thumbnail["layout"] or "card"
        images = {"card": [t("shot.png"), t("face.png")], "hero": [t("screen.png")], "series": [t("square.png")] * 4,
                  "versus": [t("shot.png") + ":one", t("shot.png") + ":the other"]}[layout]
        cmd = [sys.executable, tool("thumbnail.py"), a.brand, out("4-thumbnail.jpg"), "--layout", layout, "--line", "Short headline",
               "--line", "b:second line."]
        for i in images:
            cmd += ["--image", i]
        if layout != "versus":
            cmd += ["--pill", "product · platform"]
        if layout == "card":
            cmd += ["--sub", "A short line under it"]
        if layout in ("card", "hero"):
            cmd += ["--chips", sep.join(["one", "two", "three"])]
        run(*cmd)

        # vertical short: a beat (label, picture, caption) and the closing card
        vb = vertical.Brand(a.brand)
        W, H = vertical.W, vertical.H
        label = vertical.label_svg(vb, {"eyebrow": "the subject", "title": "A beat's title", "tagline": "one line about it."}, "", None, False)
        vb.png(label, t("label.png"))
        vb.png(vertical.caption_svg(vb, [("words", False), ("as", False), ("they", False), ("are", False), ("said", True)]), t("cap.png"))
        run("magick", "-size", f"{W}x{H}", f"xc:{brand.c['background']}", "(", t("screen.png"), "-resize", f"x{vertical.PIC_H}", "-gravity", "center",
            "-extent", f"{W}x{vertical.PIC_H}", ")", "-gravity", "northwest", "-geometry", f"+0+{vertical.PIC_Y}", "-composite",
            t("label.png"), "-composite", t("cap.png"), "-composite", out("5-short-beat.png"))
        vb.png(vertical.card_svg(vb, {"eyebrow": name, "lines": ["Full video", "i:on the channel."], "sub": "link below"}, False), out("6-short-closing-card.png"))

        # the palette by role and the three typefaces
        c, f = brand.c, brand.f
        roles = ["background", "surface", "text", "accent", "highlight", "thumbnail_headline", "caption", "caption_highlight", "caption_edge"]
        sw = "".join(f'<rect x="{60 + i * 202}" y="150" width="186" height="150" rx="10" fill="{c[r]}" stroke="{c["text"]}" stroke-opacity="0.35"/>'
                     f'<text x="{60 + i * 202}" y="332" font-family="{f["label"]}" font-size="15" fill="{c["text"]}">{r}</text>'
                     f'<text x="{60 + i * 202}" y="358" font-family="{f["label"]}" font-size="15" fill="{c["text"]}" fill-opacity="0.7">{c[r]}</text>'
                     for i, r in enumerate(roles))
        body = (f'<rect width="1920" height="1080" fill="{c["background"]}"/>'
                f'<text x="60" y="100" font-family="{f["display"]}" font-size="64" fill="{c["text"]}">{vertical.esc(name)}</text>{sw}'
                f'<text x="60" y="520" font-family="{f["display"]}" font-size="120" fill="{c["text"]}">Display: {vertical.esc(f["display"])}</text>'
                f'<text x="60" y="690" font-family="{f["body"]}" font-weight="700" font-size="96" fill="{c["text"]}">Body: {vertical.esc(f["body"])}</text>'
                f'<text x="60" y="820" font-family="{f["label"]}" font-size="60" fill="{c["text"]}">{vertical.esc(brand.label("Label: " + f["label"]))}</text>'
                f'<text x="60" y="960" font-family="{f["display"]}" {"font-style=" + chr(34) + "italic" + chr(34) if brand.italic else ""} '
                f'font-size="80" fill="{c["highlight"]}">Emphasis looks like this.</text>')
        vb.png(body, out("0-palette-and-type.png"), 1920, 1080)

        wide = [out(n) for n in ("0-palette-and-type.png", "1-title-card.png", "2-chapter-card.png", "3-lower-third-and-callout.png")]
        run("magick", "montage", *wide, out("4-thumbnail.jpg"), "-tile", "3x2", "-geometry", "960x540+10+10", "-background", "#808080", t("wide.png"))
        run("magick", "montage", out("5-short-beat.png"), out("6-short-closing-card.png"), "-tile", "2x1", "-geometry", "630x1120+10+10",
            "-background", "#808080", t("tall.png"))
        run("magick", t("wide.png"), t("tall.png"), "-background", "#808080", "-gravity", "north", "+append", out("specimen.png"))
    for p in brand_problems(brand):
        print(f"PROBLEM  {p}")
    print(out("specimen.png"))


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("check"); c.add_argument("--deep", action="store_true"); c.add_argument("--dir", default="."); c.set_defaults(fn=check)
    i = sub.add_parser("init"); i.add_argument("dir"); i.set_defaults(fn=init)
    s = sub.add_parser("show"); s.add_argument("--dir", default="."); s.add_argument("--json", action="store_true"); s.set_defaults(fn=show)
    p = sub.add_parser("specimen"); p.add_argument("brand"); p.add_argument("outdir"); p.set_defaults(fn=specimen)
    p = sub.add_parser("project"); p.add_argument("name"); p.add_argument("--dir", default="."); p.set_defaults(fn=project)
    p = sub.add_parser("video"); p.add_argument("project"); p.add_argument("slug"); p.add_argument("--month", help="YYYY-MM, default this month")
    p.add_argument("--dir", default="."); p.set_defaults(fn=video)
    a = ap.parse_args()
    a.fn(a)


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes default to a narrower code page
    main()
