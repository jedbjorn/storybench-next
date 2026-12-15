#!/usr/bin/env python3
"""Transcribe a 16 kHz mono WAV with word-level timestamps (faster-whisper, CPU).

    ffmpeg -i video.mp4 -map 0:a:0 -ac 1 -ar 16000 audio.wav
    uv run --python 3.12 --with faster-whisper transcribe.py audio.wav OUT_DIR [--model large-v3-turbo]

The WAV is read here with the standard library and handed to Whisper as samples, so the result
does not depend on which PyAV version gets installed alongside faster-whisper.

Writes into OUT_DIR:
    transcript.json   segments, each with start/end/text and its words (start/end/word/probability)
    transcript.txt    one line per segment: [mm:ss.s-mm:ss.s] text   (the thing to read)
"""
import argparse
import json
import os
import sys
import time


def ts(t):
    return f"{int(t // 60):02d}:{t % 60:04.1f}"


def load_wav(path):
    import wave
    import numpy as np
    with wave.open(path, "rb") as w:
        if (w.getframerate(), w.getnchannels(), w.getsampwidth()) != (16000, 1, 2):
            sys.exit(f"{path}: need 16 kHz mono 16-bit WAV (ffmpeg -ac 1 -ar 16000)")
        return np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32) / 32768.0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("audio")
    ap.add_argument("out_dir")
    ap.add_argument("--model", default="large-v3-turbo")
    ap.add_argument("--language", default="en")
    ap.add_argument("--threads", type=int, default=max(1, (os.cpu_count() or 4) // 2))
    ap.add_argument("--prompt", default=None, help="names/jargon to bias spelling")
    a = ap.parse_args()

    from faster_whisper import WhisperModel

    os.makedirs(a.out_dir, exist_ok=True)
    t0 = time.time()
    model = WhisperModel(a.model, device="cpu", compute_type="int8", cpu_threads=a.threads)
    segments, info = model.transcribe(
        load_wav(a.audio),
        language=a.language,
        word_timestamps=True,
        vad_filter=True,
        vad_parameters={"min_silence_duration_ms": 400},
        initial_prompt=a.prompt,
        condition_on_previous_text=False,
    )
    out = []
    with open(os.path.join(a.out_dir, "transcript.txt"), "w", encoding="utf-8") as txt:
        for s in segments:
            seg = {
                "id": len(out),
                "start": round(s.start, 2),
                "end": round(s.end, 2),
                "text": s.text.strip(),
                "words": [
                    {"start": round(w.start, 2), "end": round(w.end, 2), "word": w.word.strip(),
                     "p": round(w.probability, 3)}
                    for w in (s.words or [])
                ],
            }
            out.append(seg)
            txt.write(f"[{ts(seg['start'])}-{ts(seg['end'])}] {seg['text']}\n")
            txt.flush()
            print(f"\r{ts(seg['end'])} / {ts(info.duration)}", end="", file=sys.stderr)
    with open(os.path.join(a.out_dir, "transcript.json"), "w", encoding="utf-8") as f:
        json.dump({"audio": os.path.abspath(a.audio), "model": a.model, "duration": info.duration,
                   "segments": out}, f, indent=1)
    print(f"\n{len(out)} segments, {sum(len(s['words']) for s in out)} words, "
          f"{time.time() - t0:.0f}s", file=sys.stderr)


if __name__ == "__main__":
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding="utf-8")   # Windows pipes default to a narrower code page
    main()
