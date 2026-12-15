# Modified by Storybench for cross-platform production. See ../NOTICE.
"""The workspace commands: what is installed, the profile, new decks, builds, specimens and packages.

    python deck.py check [--deep]                 the programs the pipeline uses; --deep also drives the browser once
    python deck.py init <workspace>               writes presentations.json and brand/ from the starters; never overwrites
    python deck.py show [--dir <folder>] [--json] the profile and brand as resolved, with PROBLEM lines
    python deck.py directions <folder>            three starter brands that differ in kind, each with its specimen
    python deck.py adopt <direction folder> <brand folder>   takes one direction (file and fonts) as the brand's start
    python deck.py fonts [<brand folder> <file>...]          lists the bundled open-licence fonts, or copies some in
    python deck.py specimen <brand.json> [<out>]  one slide of every layout in this brand, checked, on one sheet
    python deck.py new <slug> [--title "..."] [--dir <workspace>]   a deck folder with brief, outline and deck.json
    python deck.py build <deck folder>            deck.json -> dist/ (the same as build.py)
    python deck.py pdf <deck folder>              dist/ -> export/<slug>.pdf, one slide per page
    python deck.py package <deck folder> [--without-notes]   dist/ -> export/<slug>.zip, then proves the unzipped copy offline

The workspace is the folder that holds presentations.json; commands find it from any folder below it.
Standard library only. The browser steps need Chrome, Edge, Chromium or Brave; sheets need Pillow.
"""
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile

import brandkit
import build as builder

HERE = os.path.dirname(os.path.abspath(__file__))
PACKAGE = os.path.dirname(HERE)
TEMPLATES = os.path.join(PACKAGE, "templates")
PROFILE = builder.PROFILE


def option(args, flag, default=None):
    return args[args.index(flag) + 1] if flag in args and args.index(flag) + 1 < len(args) else default


def positional(args, flags_with_values=("--dir", "--title", "--out", "--brand")):
    out, skip = [], False
    for arg in args:
        if skip:
            skip = False
        elif arg in flags_with_values:
            skip = True
        elif not arg.startswith("--"):
            out.append(arg)
    return out


def workspace_of(start):
    profile = builder.find_up(start, PROFILE)
    return os.path.dirname(profile) if profile else None


# ---- check -------------------------------------------------------------------------------------------
def check(args):
    import browser
    missing = 0
    rows = []
    version = sys.version_info
    rows.append(("python", "ok" if version >= (3, 10) else "MISSING", f"{version.major}.{version.minor}; 3.10 or newer is needed"))
    program = browser.find()
    rows.append(("browser", "ok" if program else "MISSING",
                 program or "Chromium, Edge, Chrome or Brave: draws the specimen, checks every slide, records the video; or set DECK_BROWSER to its .exe"))
    try:
        import PIL
        rows.append(("Pillow", "ok", f"{PIL.__version__}: contact sheets and colours read from pictures"))
    except ImportError:
        rows.append(("Pillow", "MISSING", "python -m pip install pillow: contact sheets and colours read from pictures"))
    ffmpeg = "winget install Gyan.FFmpeg, then open a new terminal"
    poppler = "MSYS2: pacman -S mingw-w64-ucrt-x86_64-poppler, with C:\\msys64\\ucrt64\\bin on the PATH"
    if os.name != "nt":
        ffmpeg, poppler = "install ffmpeg", "install poppler"
    for name, need, why, get in (("ffmpeg", True, "posters for clips, the video export", ffmpeg),
                                 ("ffprobe", True, "the shape of clips and pictures", ffmpeg),
                                 ("pdftoppm", False, "pages of a brand guide in PDF as pictures", poppler),
                                 ("pdftotext", False, "the text of a brand guide in PDF", poppler),
                                 ("pdffonts", False, "the typefaces a PDF uses", poppler)):
        found = shutil.which(name)
        rows.append((name, "ok" if found else ("MISSING" if need else "absent"), why if found else f"{why} ({get})"))
    for name, state, why in rows:
        missing += state == "MISSING"
        print(f"{state:<8}{name:<11}{why}")
    if "--deep" in args and program:
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            page_file = os.path.join(tmp, "page.html")
            with open(page_file, "w", encoding="utf-8") as handle:
                handle.write("<!doctype html><title>t</title><body style='margin:0;background:#123456'><p id=p>ok</p>")
            try:
                with browser.Browser() as b:
                    page = b.page((640, 360))
                    page.goto(browser.file_url(page_file))
                    good = page.eval("document.getElementById('p').textContent") == "ok"
                    page.shot(os.path.join(tmp, "shot.png"))
                    good = good and os.path.getsize(os.path.join(tmp, "shot.png")) > 200
                    print(f"{'ok' if good else 'MISSING':<8}{'drive':<11}{b.version()} opened a page headless and photographed it")
                    missing += not good
            except (SystemExit, Exception) as err:
                print(f"{'MISSING':<8}{'drive':<11}the browser could not be driven: {err}")
                missing += 1
    print("optional programs marked absent are only for reading a brand guide in PDF; the brand skill works without them."
          if any(state == "absent" for _, state, _ in rows) else "", end="\n" if any(s == "absent" for _, s, _ in rows) else "")
    return 1 if missing else 0


# ---- init, show, new ---------------------------------------------------------------------------------
def init(args):
    places = positional(args)
    workspace = os.path.abspath(places[0] if places else ".")
    os.makedirs(os.path.join(workspace, "brand", "fonts"), exist_ok=True)
    os.makedirs(os.path.join(workspace, "brand", "logo"), exist_ok=True)
    os.makedirs(os.path.join(workspace, "brand", "sources"), exist_ok=True)
    for source, target in ((os.path.join(TEMPLATES, PROFILE), os.path.join(workspace, PROFILE)),
                           (os.path.join(TEMPLATES, "brand", "brand.json"), os.path.join(workspace, "brand", "brand.json"))):
        if os.path.exists(target):
            print(f"kept    {target}")
        else:
            shutil.copyfile(source, target)
            print(f"wrote   {target}")
    if os.path.exists(os.path.join(workspace, "channel.json")):
        print("found   channel.json: this is also a video-pipeline workspace. Its brand/brand.json is the same format;\n"
              "        the brand skill keeps what is there and adds the parts a deck needs.")
    print("Nothing in the starter files is a decision. The setup skill fills them in with the owner.")
    return 0


def show(args):
    start = option(args, "--dir", ".")
    profile_path = builder.find_up(start, PROFILE)
    if not profile_path:
        print(f"There is no {PROFILE} in {os.path.abspath(start)} or above it. Run the setup skill (deck.py init).")
        return 1
    profile = builder.read_json(profile_path)
    workspace = os.path.dirname(profile_path)
    if "--json" in args:
        print(json.dumps(profile, indent=1))
        return 0
    problems = []
    who = profile.get("presenter") or {}
    agents = (profile.get("working") or {}).get("agents") or {}
    speaking, delivery = profile.get("speaking") or {}, profile.get("delivery") or {}
    print(f"workspace  {workspace}")
    print(f"presenter  {who.get('name') or '(not set)'}" + (f", {who['role']}" if who.get("role") else "")
          + (f", {who['organisation']}" if who.get("organisation") else "") + (f" · {who['contact']}" if who.get("contact") else ""))
    print(f"speaking   about {speaking.get('usual_minutes', '?')} min; notes {'yes' if speaking.get('notes', True) else 'no'}; "
          f"second screen {'yes' if speaking.get('second_screen') else 'no'}; clicker {'yes' if speaking.get('clicker') else 'no'}"
          + (f"; rooms: {speaking['rooms']}" if speaking.get("rooms") else ""))
    print(f"delivery   {', '.join(delivery.get('outputs') or ['folder'])}; offline {'required' if delivery.get('offline', True) else 'not required'}; "
          f"publishing {delivery.get('publish', 'by hand')}")
    privacy = profile.get("privacy") or {}
    print(f"privacy    never show: {len(privacy.get('never_show') or [])} item(s); ask first: {len(privacy.get('ask') or [])} item(s)")
    print(f"agents     delegate {'yes' if agents.get('delegate', True) else 'no'}; design {', '.join(agents.get('design') or []) or '(not set)'}; "
          f"bulk {', '.join(agents.get('bulk') or []) or '(not set)'}; effort {agents.get('effort', 'high')}")
    brand_path = os.path.join(workspace, profile.get("brand", "brand/brand.json"))
    if not os.path.exists(brand_path):
        problems.append(f"PROBLEM brand: {brand_path} does not exist")
    else:
        try:
            brand = brandkit.Brand(brand_path)
            c = brand.c
            started = "starter values, not yet the owner's" if brand.name == "Your Name" else brand.raw.get("taken_from") or "developed with the owner"
            print(f"brand      {brand.name} ({started}) · {'dark' if brand.dark else 'light'} · background {c['background']} text {c['text']} "
                  f"accent {c['accent']} highlight {c['highlight']} second {c['secondary']}")
            print(f"           fonts: {brand.f['display']} / {brand.f['body']} / {brand.f['label']} ({len(brand.faces)} file(s)); "
                  f"mark: {'yes' if brand.mark else 'none'}; chrome {brand.deck['chrome']}; keys {brand.deck['keys']}; "
                  f"beat {brand.motion['delay_ms']}/{brand.motion['draw_ms']}/{brand.motion['gap_ms']} ms")
            for line in brand.raw.get("style") or []:
                print(f"           · {line}")
            problems += brand.problems()
        except SystemExit as err:
            problems.append(f"PROBLEM brand: {err}")
    if not who.get("name"):
        problems.append("NOTE presenter.name is not set")
    decks = sorted(name for name in os.listdir(workspace) if os.path.exists(os.path.join(workspace, name, "deck.json")))
    print(f"decks      {', '.join(decks) if decks else '(none yet)'}")
    for line in problems:
        print(line)
    return 1 if any(line.startswith("PROBLEM") for line in problems) else 0


def new(args):
    places = positional(args)
    if not places:
        raise SystemExit('usage: deck.py new <slug> [--title "..."] [--dir <workspace>]')
    workspace = workspace_of(option(args, "--dir", "."))
    if not workspace:
        raise SystemExit(f"There is no {PROFILE} here or above. Run the setup skill first (deck.py init).")
    name = re.sub(r"[^a-z0-9]+", "-", places[0].lower()).strip("-")
    folder = os.path.join(workspace, name)
    if os.path.exists(os.path.join(folder, "deck.json")):
        raise SystemExit(f"{folder} already holds a deck")
    title = option(args, "--title") or places[0].replace("-", " ").strip().capitalize()
    os.makedirs(os.path.join(folder, "assets"), exist_ok=True)
    for file in sorted(os.listdir(os.path.join(TEMPLATES, "deck"))):
        with open(os.path.join(TEMPLATES, "deck", file), encoding="utf-8") as handle:
            text = handle.read().replace("{{title}}", title.replace('"', "'"))
        with open(os.path.join(folder, file), "w", encoding="utf-8") as handle:
            handle.write(text)
    print(f"made {folder}: brief.md, outline.md, deck.json, README.md, assets/")
    return 0


# ---- brands ------------------------------------------------------------------------------------------
def write_direction(name, folder):
    """One starter direction as a brand folder (brand.json and its fonts). Returns the brand file."""
    spec = builder.read_json(os.path.join(TEMPLATES, "directions", name + ".json"))
    os.makedirs(os.path.join(folder, "fonts"), exist_ok=True)
    for file in spec.pop("use_fonts", []):
        shutil.copyfile(os.path.join(TEMPLATES, "fonts", file), os.path.join(folder, "fonts", file))
    path = os.path.join(folder, "brand.json")
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(spec, handle, indent=1, ensure_ascii=False)
    return path


def directions(args):
    places = positional(args)
    if not places:
        raise SystemExit("usage: deck.py directions <folder>")
    out = os.path.abspath(places[0])
    code = 0
    for file in sorted(os.listdir(os.path.join(TEMPLATES, "directions"))):
        name = file[:-5]
        brand_path = write_direction(name, os.path.join(out, name))
        about = builder.read_json(brand_path).get("about", "")
        print(f"\n{name}: {about}")
        code |= specimen([brand_path, os.path.join(out, name, "specimen")])
    print(f"\nThree directions are in {out}. Show the owner each specimen.jpg (or the index.html beside it);\n"
          "they choose one, or name the parts of each they want. Then: deck.py adopt <direction folder> <brand folder>.")
    return code


def adopt(args):
    places = positional(args)
    if len(places) != 2:
        raise SystemExit("usage: deck.py adopt <direction folder> <brand folder>")
    source, target = (os.path.abspath(place) for place in places)
    spec = builder.read_json(os.path.join(source, "brand.json"))
    target_file = os.path.join(target, "brand.json")
    current = builder.read_json(target_file) if os.path.exists(target_file) else {}
    if current.get("name") not in (None, "Your Name") and "--force" not in args:
        raise SystemExit(f"{target_file} already holds the brand {current['name']!r}. Edit it by hand, or pass --force to replace its look.")
    keep = {key: current[key] for key in ("name", "site", "voice", "graphics", "notes", "mark") if current.get(key)}
    spec.pop("about", None)
    merged = {**builder.read_json(os.path.join(TEMPLATES, "brand", "brand.json")), **spec, **keep}
    merged["taken_from"] = f"the starter direction {os.path.basename(source)!r}, to be made the owner's"
    os.makedirs(os.path.join(target, "fonts"), exist_ok=True)
    for file in sorted(os.listdir(os.path.join(source, "fonts"))):
        shutil.copyfile(os.path.join(source, "fonts", file), os.path.join(target, "fonts", file))
    with open(target_file, "w", encoding="utf-8") as handle:
        json.dump(merged, handle, indent=1, ensure_ascii=False)
    print(f"wrote {target_file} from {os.path.basename(source)}; its fonts are in {os.path.join(target, 'fonts')}")
    return 0


def fonts(args):
    places = positional(args)
    bundled = os.path.join(TEMPLATES, "fonts")
    if not places:
        for file in sorted(os.listdir(bundled)):
            if file.lower().endswith((".ttf", ".otf")):
                info = brandkit.font_info(os.path.join(bundled, file)) or {}
                print(f"{file:<34}{info.get('family', '?'):<20}weight {info.get('weight', '?'):<9}{info.get('style', '')}")
        print("All under the SIL Open Font License; the licence file of each family is copied with it.")
        return 0
    folder = os.path.join(os.path.abspath(places[0]), "fonts")
    os.makedirs(folder, exist_ok=True)
    for file in places[1:]:
        if not os.path.exists(os.path.join(bundled, file)):
            raise SystemExit(f"{file} is not a bundled font; run deck.py fonts for the list")
        shutil.copyfile(os.path.join(bundled, file), os.path.join(folder, file))
        family = re.split(r"[-.]", file)[0]
        licence = family + "-OFL.txt"
        if os.path.exists(os.path.join(bundled, licence)):
            shutil.copyfile(os.path.join(bundled, licence), os.path.join(folder, licence))
        print(f"copied {file} to {folder}")
    return 0


def specimen(args):
    import check as checker
    places = positional(args)
    if not places:
        raise SystemExit("usage: deck.py specimen <brand.json> [<out folder>]")
    brand_path = os.path.abspath(places[0])
    out = os.path.abspath(places[1]) if len(places) > 1 else os.path.join(os.path.dirname(brand_path), "specimen")
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
        shutil.copyfile(os.path.join(TEMPLATES, "specimen", "deck.json"), os.path.join(tmp, "deck.json"))
        spec = builder.read_json(os.path.join(tmp, "deck.json"))
        spec.pop("presenter", None) if workspace_of(os.path.dirname(brand_path)) else None
        with open(os.path.join(tmp, "deck.json"), "w", encoding="utf-8") as handle:
            json.dump(spec, handle)
        made = builder.Builder(tmp, brand_path, out)
        done = made.write()
    problems = made.problems + made.brand.problems()
    for line in problems:
        print(line)
    if not done:
        return 1
    review = os.path.join(out, "review")
    os.makedirs(review, exist_ok=True)
    findings, sheets, _ = checker.visit(out, review, [(1920, 1080)])
    lines, count = checker.report_layout(findings)
    for line in lines:
        print(line)
    sheet = os.path.join(out, "specimen.jpg")
    if sheets:
        pictures = sorted(os.path.join(review, "shots", name) for name in os.listdir(os.path.join(review, "shots")))
        firsts = [p for p in pictures if not re.search(r"-[2-9]\.jpg$", p)]
        checker.sheet([(p, os.path.basename(p)[8:-4]) for p in firsts], sheet, 3, 800)
    shutil.rmtree(review, ignore_errors=True)
    print(f"specimen: {os.path.join(out, 'index.html')}" + (f"\n   sheet: {sheet}" if sheets else "  (no sheet: Pillow is not installed)"))
    return 1 if count or any(line.startswith("PROBLEM") for line in problems) else 0


# ---- outputs -----------------------------------------------------------------------------------------
def deck_paths(args):
    places = positional(args)
    folder = os.path.abspath(places[0] if places else ".")
    dist = os.path.join(folder, "dist")
    if not os.path.exists(os.path.join(dist, "index.html")):
        raise SystemExit(f"{dist} holds no built deck. Run deck.py build {folder} first.")
    export = os.path.join(folder, "export")
    os.makedirs(export, exist_ok=True)
    return folder, dist, export, os.path.basename(folder)


def pdf(args):
    import browser
    _, dist, export, name = deck_paths(args)
    out = os.path.join(export, name + ".pdf")
    with browser.Browser() as b:
        page = b.page((1280, 720))
        page.media(reduced_motion=True, kind="print")
        page.goto(browser.file_url(os.path.join(dist, "index.html")))
        page.eval("document.fonts.ready.then(() => Promise.all([...document.images].map(img => img.decode().catch(() => 0)))).then(() => 1)")
        count = page.eval("document.querySelectorAll('.slide').length")
        page.pdf(out)
    with open(out, "rb") as handle:
        pages = len(re.findall(rb"/Type\s*/Page[^s]", handle.read()))
    print(f"{out}: {pages} page(s) for {count} slide(s), {os.path.getsize(out) / 1e6:.1f} MB")
    if pages != count:
        print(f"PROBLEM the PDF has {pages} pages for {count} slides; a slide's content is taller than its page")
        return 1
    return 0


def package(args):
    import check as checker
    folder, dist, export, name = deck_paths(args)
    staging = None
    carries_notes = 'class="speaker-notes"' in open(os.path.join(dist, "index.html"), encoding="utf-8").read()
    if "--without-notes" in args:                  # a copy for someone who should not read the presenter's notes
        import build as builder_module
        staging = tempfile.mkdtemp(prefix="deck-package-")
        builder = builder_module.Builder(folder, None, os.path.join(staging, "dist"))
        for slide in builder.spec.get("slides") or []:
            if isinstance(slide, dict):
                slide.pop("notes", None)
        if not builder.write():
            print("\n".join(builder.problems))
            shutil.rmtree(staging, ignore_errors=True)
            return 1
        dist, name, carries_notes = builder.out, name + "-without-notes", False
    try:
        problems = []
        for file, refs in checker.local_references(dist).items():
            problems += [f"PROBLEM {file} names {ref}, which is not in dist/" for ref in refs
                         if not os.path.exists(os.path.join(dist, os.path.dirname(file), ref))]
        if problems:
            print("\n".join(problems))
            return 1
        out = os.path.join(export, name + ".zip")
        with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as archive:
            for root, _, files in os.walk(dist):
                for file in sorted(files):
                    if file.startswith(".") or (staging and root == dist and file.startswith("presenter.")):
                        continue
                    path = os.path.join(root, file)
                    stored = zipfile.ZIP_STORED if file.lower().endswith((".mp4", ".webm", ".jpg", ".jpeg", ".png", ".woff2")) else zipfile.ZIP_DEFLATED
                    archive.write(path, os.path.join(name, os.path.relpath(path, dist)), stored)
    finally:
        if staging:
            shutil.rmtree(staging, ignore_errors=True)
    with zipfile.ZipFile(out) as archive:
        bad = archive.testzip()
        if bad:
            print(f"PROBLEM the archive is damaged at {bad}")
            return 1
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            archive.extractall(tmp)                 # the copy a recipient gets is the one that is proved
            lines, summary = checker.offline(os.path.join(tmp, name))
    digest = hashlib.sha256(open(out, "rb").read()).hexdigest()
    print(f"{out}: {os.path.getsize(out) / 1e6:.1f} MB, sha256 {digest[:16]}…")
    print("unzipped copy, " + summary)
    for line in lines:
        print("  " + line)
    if carries_notes:
        print("NOTE this package carries the speaker notes: whoever opens it can read them. --without-notes makes a copy that has none.")
    elif staging:
        print("this copy has no speaker notes and no presenter window.")
    if not lines:
        print("A file was made; nothing was uploaded or sent.")
    return 1 if lines else 0


COMMANDS = dict(check=check, init=init, show=show, new=new, directions=directions, adopt=adopt, fonts=fonts, specimen=specimen,
                pdf=pdf, package=package)

if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes and files default to a narrower code page
    arguments = sys.argv[1:]
    if not arguments or arguments[0] in ("-h", "--help"):
        raise SystemExit(__doc__)
    if arguments[0] == "build":
        places = positional(arguments[1:])
        raise SystemExit(1 if builder.build(places[0] if places else ".", option(arguments, "--brand"), option(arguments, "--out")).problems else 0)
    if arguments[0] not in COMMANDS:
        raise SystemExit(__doc__)
    raise SystemExit(COMMANDS[arguments[0]](arguments[1:]))
