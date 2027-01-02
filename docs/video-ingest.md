# Local video ingestion

Use the `video_ingest` Storybench MCP tool to inspect a source before starting a video production. Pass the production’s `projectId` and a project-relative `source` such as `Source/interview.mp4`. Supported containers are MP4, MOV, M4V, MKV, and WebM.

The default call returns the source path, duration in seconds, display width and height in pixels, and whether the file contains an audio stream. It runs only local FFprobe and writes no production files.

## Optional transcription

Set `transcribe` to `true` for word-timed speech recognition on the first audio stream. The default `language` is `en`. Supply a lowercase Whisper language code when the recording is in another language. The optional `glossary` is limited to 2,000 characters and can give the model the spelling of names and specialist terms. Local transcription supports videos up to two hours. Longer sources can still be probed.

The tool returns the project-relative `transcript` path and counts, along with one of these statuses.

- `ready` means the file contains timed speech. Pass the returned path as `transcript` to `video_transcript`, `video_brief`, or a timeline.
- `no-speech` means the audio is silent or the model’s voice activity detector found no speech. The cached transcript has zero segments.
- `no-audio` means the container has no audio stream. The transcript path is `null`.

The result includes `reused` when transcription was requested. A cache hit reuses the saved local JSON for the same source fingerprint, language, glossary, and bundled transcription implementation. When a source changes or a saved transcript is missing or edited, the tool can generate a new file under `Work/Video/Transcripts`. Saved transcripts are ordinary production files and can be read by the transcript tools. The ingestion response contains counts and paths only. Concurrent calls may start duplicate analysis, but they share the first valid result when publishing.

## Runtime

Transcription uses the bundled `transcribe.py` with faster-whisper `large-v3-turbo` on CPU. Digital silence is handled before loading the model. Install the Storybench production tools to prepare Python 3.12, uv’s dependency cache, FFmpeg and FFprobe, and the local speech model. Ingestion itself runs uv offline with project/config loading, source builds, and Python downloads disabled. Hugging Face model access is offline. If a required runtime or model file is missing, ingestion fails and the production tools installer can prepare it. [uv command-line reference](https://docs.astral.sh/uv/reference/cli/)

FFmpeg reads a pinned descriptor for the project file using a fixed demuxer. The extracted mono WAV and the bundled script’s temporary output stay in a private temporary directory and are removed after the call. The saved JSON omits the temporary file path and glossary.

## Local checks

Run `cargo test --locked -p storybench-video ingest` from the source checkout. The tests use FFmpeg and FFprobe on generated footage and simulate Whisper for transcription and error handling. They do not download a model.

To check the installed model, use `video_ingest` with `transcribe` set to `true` on a short recording with speech. A successful transcription returns `ready`. Repeat the request to check that `reused` is `true`.

For comparison, `node test/rust-launch-baseline.js unit test/video-ingest.test.js` runs the 3.19.0 fixtures from Git history in a disposable profile. The optional 3.19.0 test with a generated tone needs access to a prepared model and uv cache. In a separate 3.19.0 checkout with those tools installed, set `STORYBENCH_TEST_OFFLINE_WHISPER=1` and run `node --test test/video-ingest.test.js` to verify the `no-speech` result.
