"""Records a built deck as a video: the real page, drawn by a real browser, over time. Embedded clips play
at their own speed; diagrams build as they do for an audience. Not a slideshow of screenshots.

    python record.py plan   <dist> [--seconds N] --out export/plan.json  a timeline covering every slide and place
    python record.py run    <dist> <plan.json> <out.mp4>                 capture, encode, and check the result
    python record.py verify <out.mp4> <plan.json> [--out <folder>]       the checks alone, on a file made earlier

Write the plan with --out rather than `>`: in Windows PowerShell 5.1, `>` saves the file as UTF-16.

The plan is the edit, as data. `plan` writes a full one (every slide, every diagram stage, every gallery
clip and tab); the design tier then trims and re-times it. Each segment:

    {"slide": "interface", "seconds": 12}                       arrive, let the slide build, stay
    {"slide": "gallery", "sub": 1, "seconds": 10, "from": 14}   a place within the slide; its clip starts at 14 s
    {"slide": "closing", "seconds": 3, "hold": true}            stay where we are, clips paused
    "note": "..."                                               why this segment is in the edit (for the record)

Top level: "size": [1920, 1080], "fps": 30, "sound": "silent". A segment's dwell is not derived for you:
`plan` proposes reading time plus build time plus as much of each clip as fits, and says what it left out.
--seconds N scales the proposal to a total length.

`run` records in real time (a 90-second plan takes 90 seconds), encodes H.264 yuv420p with fast start,
and then checks: length against the plan, size, a frame from the middle of every segment on one sheet,
and that no stretch of the picture is frozen where a clip or a build should be moving. Beside the video
it writes <out>.capture.json: what was shown when, and how far each clip actually played.
Clips play at 1x. The recording is silent; narration and music are added afterwards, by the owner.
Needs a Chromium-family browser and ffmpeg; the frame sheet needs Pillow.
"""
import base64
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

import browser

WORDS_PER_SECOND = 3.2


def load(path):
    """A plan, whatever wrote it: PowerShell 5.1's `>` saves UTF-16 with a byte-order mark, Notepad may add one to UTF-8."""
    with open(path, "rb") as handle:
        data = handle.read()
    text = data.decode("utf-16") if data[:2] in (b"\xff\xfe", b"\xfe\xff") else data.decode("utf-8-sig")
    return json.loads(text)


def clip_lengths(page):
    return page.eval("""(async () => {
      const out = {};
      for (const video of document.querySelectorAll('video')) {
        if (video.readyState < 1) await new Promise(done => {
          video.addEventListener('loadedmetadata', done, {once: true}); video.addEventListener('error', done, {once: true});
          video.preload = 'metadata'; video.load(); setTimeout(done, 5000);
        });
        const slide = video.closest('.slide');
        const panel = video.closest('[role=tabpanel]');
        const tabs = panel ? [...slide.querySelectorAll('[role=tabpanel]')] : [];
        out[slide.id + '/' + (panel ? tabs.indexOf(panel) : 0)] = Number.isFinite(video.duration) ? video.duration : 0;
      }
      return out;
    })()""")


def plan(dist, total=None):
    url = browser.file_url(os.path.join(dist, "index.html"))
    with browser.Browser() as b:
        page = b.page((1920, 1080))
        page.goto(url)
        inventory = page.eval("Deck.inventory()")
        timing = page.eval("Deck.timing")
        words = page.eval("""[...document.querySelectorAll('.slide')].map(slide => {
          const copy = slide.cloneNode(true);
          copy.querySelectorAll('.speaker-notes,[hidden],svg,.sr-only,.story-controls,.gallery-nav').forEach(node => node.remove());
          return copy.textContent.trim().split(/\\s+/).filter(Boolean).length;
        })""")
        lengths = clip_lengths(page)
    beat = (timing["draw"] + timing["gap"]) / 1000
    segments, left_out = [], []
    for slide in inventory:
        read = words[slide["index"]] / WORDS_PER_SECOND + 2.5
        sub = slide["sub"]
        if sub and sub["kind"] == "stages":
            build = timing["delay"] / 1000 + sub["count"] * beat
            segments.append(dict(slide=slide["id"], seconds=round(max(read, build + 2.5), 1), least=round(build + 1.5, 1),
                                 note=f"the diagram builds its {sub['count']} stages by itself"))
            continue
        for place in range(sub["count"] if sub else 1):
            length = lengths.get(f"{slide['id']}/{place}", 0)
            dwell = max(4.0, read if place == 0 else 3.0)
            segment = dict(slide=slide["id"], seconds=round(dwell, 1))
            if sub:
                segment["sub"] = place
                segment["note"] = sub["labels"][place]
            if length:
                shown = min(length, 15.0)
                segment["seconds"] = round(max(dwell, shown + timing["video"] / 1000), 1)
                segment["from"] = 0
                if length > shown + 0.5:
                    left_out.append(f"{slide['id']}" + (f" clip {place + 1}" if sub else "") + f": {shown:.0f} of {length:.0f} s of the clip")
            segments.append(segment)
    if inventory:
        segments.append(dict(slide=inventory[-1]["id"], seconds=2.5, hold=True, note="closing hold"))
    if total:
        scale = total / sum(s["seconds"] for s in segments)
        for segment in segments:                 # a build is never cut short to make the length
            segment["seconds"] = round(max(2.0, segment.get("least", 0), segment["seconds"] * scale), 1)
    for segment in segments:
        segment.pop("least", None)
    return dict(size=[1920, 1080], fps=30, sound="silent", segments=segments,
                proposed=dict(seconds=round(sum(s["seconds"] for s in segments), 1),
                              left_out=left_out or ["nothing: every slide, stage, clip and tab has a segment"]))


def run(dist, plan_path, out):
    spec = load(plan_path)
    width, height = spec.get("size", [1920, 1080])
    fps = int(spec.get("fps", 30))
    segments = spec["segments"]
    if not shutil.which("ffmpeg"):
        raise SystemExit("ffmpeg is not installed; it encodes the recording")
    url = browser.file_url(os.path.join(dist, "index.html"))
    work = tempfile.mkdtemp(prefix="deck-record-")
    frames, receipts, state = [], [], dict(on=False)
    try:
        with browser.Browser((width, height)) as b:
            page = b.page((width, height), block_web=True)
            page.goto(url)
            ids = {slide["id"]: slide for slide in page.eval("Deck.inventory()")}
            for segment in segments:
                if segment["slide"] not in ids:
                    raise SystemExit(f"the plan names slide {segment['slide']!r}, which is not in the deck: {', '.join(ids)}")
                sub = ids[segment["slide"]]["sub"]
                if "sub" in segment and not (sub and 0 <= segment["sub"] < sub["count"]):
                    raise SystemExit(f"the plan names place {segment['sub']} of {segment['slide']!r}, which has {sub['count'] if sub else 1}")
            page.eval("""(async () => {
              document.documentElement.dataset.capture = '';
              await document.fonts.ready;
              const videos = [...document.querySelectorAll('video')];
              videos.forEach(video => { video.controls = false; video.preload = 'auto'; video.load(); });
              await Promise.all(videos.map(video => video.readyState >= 2 ? 0 : new Promise((done, fail) => {
                video.addEventListener('loadeddata', done, {once: true});
                video.addEventListener('error', () => fail(Error('a clip cannot be decoded: ' + video.currentSrc)), {once: true});
              })));
              return true;
            })()""", timeout=90)

            def frame(params):
                page.b.notify("Page.screencastFrameAck", {"sessionId": params["sessionId"]}, page.session)
                if state["on"]:
                    path = os.path.join(work, f"f{len(frames):06d}.jpg")
                    with open(path, "wb") as handle:
                        handle.write(base64.b64decode(params["data"]))
                    frames.append((time.monotonic(), path))
            b.on("Page.screencastFrame", lambda params, session: frame(params) if session == page.session else None)
            # Park on a different slide than the first segment's, so the recording opens with a real arrival.
            first = segments[0]["slide"]
            other = next((name for name in ids if name != first), first)
            page.eval(f"Deck.go({json.dumps(other)}); 1")
            page.call("Page.startScreencast", {"format": "jpeg", "quality": 92, "maxWidth": width, "maxHeight": height, "everyNthFrame": 1})
            page.wait(0.4)
            state["on"] = True
            started = deadline = time.monotonic()
            active = None
            for segment in segments:
                began = time.monotonic()
                clip = "[...document.querySelectorAll('.slide.is-active video')].find(v => !v.closest('[hidden]'))"
                if segment.get("hold"):
                    page.eval("document.querySelectorAll('video').forEach(v => v.pause()); 1")
                else:
                    if segment["slide"] != active:
                        page.eval(f"Deck.go({json.dumps(segment['slide'])}); 1")
                        active = segment["slide"]
                    if "sub" in segment:
                        page.eval(f"Deck.select({int(segment['sub'])}); 1")
                    if "from" in segment:
                        page.eval(f"(() => {{ const v = {clip}; if (v) {{ v.currentTime = {float(segment['from'])}; v.playbackRate = 1; "
                                  "v.muted = true; v.play().catch(() => 0); } })(); 1")
                receipt = dict(segment, at=round(began - started, 3))
                deadline += float(segment["seconds"])
                page.wait(max(0, deadline - time.monotonic()))
                if "from" in segment:
                    ended = page.eval(f"(() => {{ const v = {clip}; return v ? [v.currentTime, v.paused, v.duration] : null; }})()")
                    if ended:
                        receipt.update(played_to=round(ended[0], 2), paused=ended[1], clip_seconds=round(ended[2] or 0, 2))
                receipts.append(receipt)
            finished = time.monotonic()
            state["on"] = False
            page.call("Page.stopScreencast")
            errors = [e for e in dict.fromkeys(page.errors) if "ERR_BLOCKED_BY_CLIENT" not in e]
        if len(frames) < 2:
            raise SystemExit("the browser sent no frames; nothing was recorded")
        # Constant frame rate by construction: output frame k shows whatever the browser had drawn by k / fps.
        os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
        encode = subprocess.Popen(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-f", "image2pipe", "-framerate", str(fps),
                                   "-c:v", "mjpeg", "-i", "-", "-vf",
                                   f"scale={width}:{height}:flags=lanczos:in_range=pc:out_range=tv,format=yuv420p",
                                   "-c:v", "libx264", "-crf", "18", "-preset", "medium", "-color_range", "tv",
                                   "-movflags", "+faststart", "-an", out], stdin=subprocess.PIPE, stderr=subprocess.PIPE)
        total, index, data, loaded = round((finished - started) * fps), 0, b"", -1
        try:
            for k in range(total):
                moment = started + k / fps
                while index + 1 < len(frames) and frames[index + 1][0] <= moment:
                    index += 1
                if index != loaded:
                    with open(frames[index][1], "rb") as handle:
                        data, loaded = handle.read(), index
                encode.stdin.write(data)
            encode.stdin.close()
        except BrokenPipeError:
            pass
        problem = encode.stderr.read().decode("utf-8", "replace")
        if encode.wait():
            raise SystemExit("ffmpeg could not encode the recording:\n" + problem[-800:])
    finally:
        shutil.rmtree(work, ignore_errors=True)
    capture = dict(video=os.path.basename(out), recorded_seconds=round(finished - started, 2),
                   planned_seconds=round(sum(float(s["seconds"]) for s in segments), 2), frames=len(frames),
                   captured_fps=round(len(frames) / (finished - started), 1), size=[width, height], fps=fps, sound="none (silent)",
                   clip_speed=1, errors=errors, segments=receipts)
    with open(os.path.splitext(out)[0] + ".capture.json", "w", encoding="utf-8") as handle:
        json.dump(capture, handle, indent=1)
    print(f"recorded {capture['recorded_seconds']} s ({len(frames)} frames, {capture['captured_fps']} a second from the browser) -> {out}")
    for error in errors:
        print(f"PROBLEM the page reported: {error[:200]}")
    for receipt in receipts:
        if receipt.get("paused") and receipt.get("played_to", 0) + 0.3 < receipt.get("clip_seconds", 0):
            print(f"PROBLEM {receipt['slide']}: its clip was paused at {receipt['played_to']} s when the segment ended")
        elif "clip_seconds" in receipt and receipt["clip_seconds"] and receipt["played_to"] + 0.3 >= receipt["clip_seconds"] \
                and receipt["seconds"] > receipt["clip_seconds"] - receipt.get("from", 0) + 3:
            print(f"NOTE {receipt['slide']}: the clip ended {receipt['seconds'] - (receipt['clip_seconds'] - receipt.get('from', 0)):.0f} s "
                  "before its segment did; the picture stands still there")
    if capture["captured_fps"] < 12:
        print(f"NOTE the browser delivered {capture['captured_fps']} frames a second; motion will look coarse. Close other programs, or record at a smaller size.")
    return (1 if errors else 0) | verify(out, plan_path, os.path.dirname(os.path.abspath(out)))


def verify(video, plan_path, out_dir=None):
    spec = load(plan_path)
    width, height = spec.get("size", [1920, 1080])
    segments = spec["segments"]
    planned = sum(float(s["seconds"]) for s in segments)
    out_dir = out_dir or os.path.dirname(os.path.abspath(video))
    problems = []
    probe = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                            "stream=codec_name,width,height,pix_fmt,r_frame_rate:format=duration,size", "-of", "json", video],
                           capture_output=True, text=True, encoding="utf-8", errors="replace")
    if probe.returncode:
        print(f"PROBLEM {video} cannot be read as a video")
        return 1
    info = json.loads(probe.stdout)
    stream, duration = info["streams"][0], float(info["format"]["duration"])
    audio = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", video],
                           capture_output=True, text=True, encoding="utf-8", errors="replace").stdout.strip()
    print(f"{video}: {duration:.1f} s, {stream['width']}x{stream['height']}, {stream['codec_name']} {stream['pix_fmt']}, "
          f"{stream['r_frame_rate']} fps, {int(info['format']['size']) / 1e6:.1f} MB, {'with sound' if audio else 'silent'}")
    if abs(duration - planned) > max(0.6, planned * 0.01):
        problems.append(f"the video is {duration:.1f} s and the plan is {planned:.1f} s")
    if (stream["width"], stream["height"]) != (width, height):
        problems.append(f"the picture is {stream['width']}x{stream['height']}, the plan says {width}x{height}")
    if stream["codec_name"] != "h264" or stream["pix_fmt"] != "yuv420p":
        problems.append(f"the encoding is {stream['codec_name']} {stream['pix_fmt']}; h264 yuv420p plays everywhere")
    decode = subprocess.run(["ffmpeg", "-v", "error", "-i", video, "-f", "null", "-"], capture_output=True, text=True, encoding="utf-8", errors="replace")
    if decode.returncode or decode.stderr.strip():
        problems.append("the file does not decode cleanly from start to end")
    # a frozen picture, where the plan says something should be moving
    freeze = subprocess.run(["ffmpeg", "-hide_banner", "-i", video, "-vf", "freezedetect=n=0.001:d=4", "-map", "0:v:0", "-f", "null", "-"],
                            capture_output=True, text=True, encoding="utf-8", errors="replace").stderr
    starts = [float(x) for x in __import__("re").findall(r"freeze_start: ([\d.]+)", freeze)]
    ends = [float(x) for x in __import__("re").findall(r"freeze_end: ([\d.]+)", freeze)] + [duration]
    at = 0.0
    for segment in segments:
        begin, at = at, at + float(segment["seconds"])
        if "from" not in segment:
            continue
        for start, end in zip(starts, ends):
            still = min(end, at) - max(start, begin)
            if still > 4:
                problems.append(f"{segment['slide']} ({begin:.0f}-{at:.0f} s): the picture stands still for {still:.0f} s where a clip should be playing")
    # one frame from the middle of every segment, on a sheet
    with tempfile.TemporaryDirectory() as tmp:
        shots, at = [], 0.0
        for i, segment in enumerate(segments):
            middle = at + float(segment["seconds"]) / 2
            at += float(segment["seconds"])
            file = os.path.join(tmp, f"{i:03d}.jpg")
            subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-ss", f"{middle:.2f}", "-i", video, "-frames:v", "1",
                            "-vf", "scale=640:-2", file], capture_output=True)
            if os.path.exists(file):
                label = f"{middle:.0f}s {segment['slide']}" + (f" · {segment['sub'] + 1}" if "sub" in segment else "") + (" hold" if segment.get("hold") else "")
                shots.append((file, label))
            else:
                problems.append(f"no frame could be read at {middle:.1f} s")
        import check
        sheets = []
        for n in range(0, len(shots), 15):
            file = os.path.join(out_dir, os.path.splitext(os.path.basename(video))[0] + f"-frames-{n // 15 + 1}.jpg")
            if check.sheet(shots[n:n + 15], file, 3, 640):
                sheets.append(file)
    for line in problems:
        print(f"PROBLEM {line}")
    for file in sheets:
        print(f"  frames: {file}")
    print("the video matches its plan" if not problems else f"PROBLEMS: {len(problems)}")
    return 1 if problems else 0


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes and files default to a narrower code page
    args = sys.argv[1:]
    if len(args) >= 2 and args[0] == "plan":
        total = float(args[args.index("--seconds") + 1]) if "--seconds" in args else None
        text = json.dumps(plan(os.path.abspath(args[1]), total), indent=1, ensure_ascii=False)
        if "--out" in args:                      # written as UTF-8 whatever shell runs this
            target = args[args.index("--out") + 1]
            os.makedirs(os.path.dirname(os.path.abspath(target)), exist_ok=True)
            with open(target, "w", encoding="utf-8") as handle:
                handle.write(text + "\n")
            print(f"wrote {target}")
        else:
            print(text)
    elif len(args) >= 4 and args[0] == "run":
        raise SystemExit(run(os.path.abspath(args[1]), args[2], args[3]))
    elif len(args) >= 3 and args[0] == "verify":
        raise SystemExit(verify(args[1], args[2], args[args.index("--out") + 1] if "--out" in args else None))
    else:
        raise SystemExit(__doc__)
