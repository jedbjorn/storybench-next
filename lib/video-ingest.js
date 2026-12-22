import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { z } from 'zod'
import { runInBackground } from './device-load.js'
import { runtimeEnv, windowsEnvValue } from './platform.js'
import { pluginRoot } from './plugin-updates.js'
import { whisperArgs } from './production-tools.js'
import { check, checkedPath, directory, locked, writeJSON } from './storage-files.js'
import {
  assertVideoInput,
  captureVideoInput,
  openVideoInput,
  readVideoJSON,
  videoFormat,
  videoInputRef,
  videoPath
} from './video-input.js'
import { videoMetadata, videoTime } from './video-timeline.js'
import { workerProgress } from './worker-tools.js'

const model = 'large-v3-turbo'
const script = () => path.join(pluginRoot(), 'storybench-video', 'tools', 'transcribe.py')
const transcriptDirectory = 'Work/Video/Transcripts'
const maxTranscriptBytes = 16 * 1024 * 1024
const maxTranscriptionSeconds = 2 * 60 * 60
const sampleRate = 16000
const videoCodecs = 'h264,hevc,vp8,vp9,av1,libdav1d,mpeg4,mjpeg,prores'
const audioCodecs =
  'aac,opus,vorbis,mp3,mp3float,flac,alac,ac3,eac3,pcm_s16le,pcm_s24le,pcm_s32le,pcm_f32le,pcm_s16be,pcm_s24be'
const optionsShape = {
  source: videoPath,
  transcribe: z.boolean().optional(),
  language: z
    .string()
    .regex(/^[a-z]{2,3}$/)
    .optional(),
  glossary: z
    .string()
    .max(2000)
    .refine((value) => !value.includes('\0'))
    .optional()
}
const ingestOptions = z.strictObject(optionsShape)
const word = z
  .object({
    start: videoTime,
    end: videoTime,
    word: z.string().max(512),
    p: z.number().min(0).max(1)
  })
  .refine(({ start, end }) => end >= start)
const segment = z
  .object({
    start: videoTime,
    end: videoTime,
    text: z.string().max(6000),
    words: z.array(word).max(2000)
  })
  .refine(({ start, end }) => end >= start)
const transcriptShape = z.object({
  model: z.literal(model),
  duration: videoTime,
  segments: z.array(segment).max(40000)
})
const receiptShape = z.strictObject({
  transcript: videoInputRef,
  segments: z.number().int().min(0).max(40000),
  words: z.number().int().min(0).max(80000000)
})

// Keep desktop tool and cache locations while excluding project, Python and
// package configuration from the process environment.
function localEnv(environment) {
  const toolEnv = runtimeEnv(environment)
  const env = {}
  for (const name of [
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'SYSTEMROOT',
    'WINDIR',
    'TMPDIR',
    'TMP',
    'TEMP',
    'XDG_CACHE_HOME',
    'XDG_DATA_HOME',
    'UV_CACHE_DIR',
    'UV_PYTHON_INSTALL_DIR',
    'HF_HOME',
    'HF_HUB_CACHE',
    'HUGGINGFACE_HUB_CACHE'
  ]) {
    const value = process.platform === 'win32' ? windowsEnvValue(toolEnv, name) : toolEnv[name]
    if (value && path.isAbsolute(value)) env[name] = value
  }
  env.PATH = (toolEnv.PATH ?? '')
    .split(path.delimiter)
    .filter((entry) => path.isAbsolute(entry))
    .join(path.delimiter)
  return env
}

function runLocal(command, args, { env, cwd, fd = 'ignore', signal, timeout, failure, observeStderr }) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const detached = process.platform !== 'win32'
    const child = spawn(command, args, {
      env,
      cwd,
      detached,
      windowsHide: true,
      stdio: [fd, 'pipe', observeStderr ? 'pipe' : 'ignore']
    })
    runInBackground(child)
    let problem
    let bytes = 0
    const chunks = []
    function stop(error) {
      problem ??= error
      if (!child.pid) return
      try {
        if (detached) process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }
    const cancel = () => stop(signal.reason)
    signal?.addEventListener('abort', cancel, { once: true })
    const timer = setTimeout(
      () => stop(new Error(command + ' timed out during video ingestion.')),
      timeout
    )
    child.stdout.on('data', (data) => {
      if (problem) return
      bytes += data.length
      if (bytes > 128 * 1024) stop(new Error('Video ingestion command returned too much data.'))
      else chunks.push(data)
    })
    child.stdout.once('error', stop)
    if (observeStderr) {
      let tail = ''
      child.stderr.setEncoding('utf8').on('data', (data) => {
        if (problem) return
        const lines = (tail + data).split(/[\r\n]/)
        const trailing = lines.pop()
        tail = trailing.length <= 64 ? trailing : ''
        for (const line of lines) observeStderr(line)
        // Whisper starts each update with CR but leaves it unterminated.
        if (tail) observeStderr(tail)
      })
      child.stderr.once('error', stop)
    }
    child.once('error', (error) => {
      problem ??=
        error.code === 'ENOENT'
          ? new Error(command + ' is unavailable. Install Storybench production tools.')
          : new Error(failure)
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      if (problem) reject(problem)
      else if (code !== 0) reject(new Error(failure))
      else resolve(Buffer.concat(chunks).toString('utf8'))
    })
  })
}

async function mediaCommand(folder, input, command, suffix, options) {
  const format = videoFormat(input.path, 'source')
  const { fd } = openVideoInput(folder, input)
  try {
    const output = await runLocal(
      command,
      [
        '-v',
        'error',
        '-max_alloc',
        '268435456',
        '-max_pixels',
        '67108864',
        ...(command === 'ffmpeg'
          ? [
              '-nostdin',
              '-xerror',
              '-filter_threads',
              '2',
              '-threads',
              '2',
              '-codec_whitelist',
              videoCodecs + ',' + audioCodecs
            ]
          : []),
        '-protocol_whitelist',
        'fd',
        '-f',
        format,
        ...(format === 'mov' ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
        '-i',
        'fd:',
        ...suffix
      ],
      { ...options, fd, failure: command + ' could not read local media: ' + input.path }
    )
    assertVideoInput(folder, input)
    return output
  } finally {
    fs.closeSync(fd)
  }
}

async function probe(folder, input, options) {
  const output = await mediaCommand(
    folder,
    input,
    'ffprobe',
    [
      '-show_entries',
      'stream=codec_type,width,height,start_time,duration:stream_disposition=attached_pic:stream_side_data=rotation:format=start_time,duration',
      '-of',
      'json'
    ],
    { ...options, timeout: 30000 }
  )
  let info
  try {
    info = JSON.parse(output)
  } catch {
    throw new Error('Invalid metadata from ffprobe.')
  }
  const video = info.streams?.find(
    (stream) => stream.codec_type === 'video' && !stream.disposition?.attached_pic
  )
  check(video, 'Source contains no video stream.')
  const { width, height } = video
  check(
    Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0,
    'Source video has no supported dimensions.'
  )
  const offset = Number(video.start_time) - Number(info.format?.start_time)
  const streamEnd = Number(video.duration) + (Number.isFinite(offset) ? Math.max(0, offset) : 0)
  const duration = streamEnd > 0 ? streamEnd : Number(info.format?.duration)
  check(
    Number.isFinite(duration) && duration > 0 && duration <= 86400,
    'Source video has no supported duration.'
  )
  const rotation = video.side_data_list?.find((entry) => Number.isFinite(entry.rotation))?.rotation
  const sideways = Math.abs(rotation % 180) === 90
  return {
    source: input.path,
    duration,
    width: sideways ? height : width,
    height: sideways ? width : height,
    hasAudio: info.streams.some((stream) => stream.codec_type === 'audio')
  }
}

// FFmpeg writes PCM WAV with optional metadata chunks. Inspect only the sample
// data so digital silence can be handled without loading the speech model.
async function hasNonzeroSamples(file, signal) {
  const wav = await fs.promises.open(file, 'r')
  try {
    const header = Buffer.alloc(12)
    const { size } = await wav.stat()
    const { bytesRead } = await wav.read(header, 0, 12, 0)
    check(
      bytesRead === 12 &&
        header.toString('ascii', 0, 4) === 'RIFF' &&
        header.toString('ascii', 8) === 'WAVE',
      'Invalid decoded audio.'
    )
    for (let offset = 12; offset + 8 <= size;) {
      const { bytesRead } = await wav.read(header, 0, 8, offset)
      check(bytesRead === 8, 'Invalid decoded audio.')
      const length = header.readUInt32LE(4)
      const start = offset + 8
      const end = start + length
      check(end <= size, 'Invalid decoded audio.')
      if (header.toString('ascii', 0, 4) === 'data') {
        const samples = Buffer.allocUnsafe(256 * 1024)
        for (let position = start; position < end;) {
          signal?.throwIfAborted()
          const { bytesRead } = await wav.read(
            samples,
            0,
            Math.min(end - position, samples.length),
            position
          )
          check(bytesRead > 0, 'Invalid decoded audio.')
          if (samples.subarray(0, bytesRead).some((value) => value !== 0)) return true
          position += bytesRead
        }
        return false
      }
      offset = end + (length % 2)
    }
    throw new Error('Decoded audio has no PCM data.')
  } finally {
    await wav.close()
  }
}

function cachedReceipt(cache, key, folder) {
  try {
    const entry = captureVideoInput(cache, key + '.json', 'json')
    const receipt = receiptShape.parse(readVideoJSON(cache, entry, 4096))
    const { transcript } = receipt
    const prefix = transcriptDirectory + '/' + key.slice(0, 16) + '-'
    if (
      !transcript.path.startsWith(prefix) ||
      !/^[a-f0-9-]{36}\.json$/.test(transcript.path.slice(prefix.length))
    )
      return null
    assertVideoInput(folder, transcript)
    return receipt
  } catch {
    return null
  }
}

function publish(folder, cache, key, input, transcript, signal) {
  return locked(path.join(cache, 'lock.db'), () => {
    signal?.throwIfAborted()
    assertVideoInput(folder, input)
    const existing = cachedReceipt(cache, key, folder)
    if (existing) return { receipt: existing, reused: true }
    const cacheFile = checkedPath(cache, key + '.json')
    const directoryPath = transcriptDirectory.split('/').reduce(directory, folder)
    const name = key.slice(0, 16) + '-' + randomUUID() + '.json'
    writeJSON(path.join(directoryPath, name), transcript)
    const receipt = {
      transcript: captureVideoInput(folder, transcriptDirectory + '/' + name, 'json'),
      segments: transcript.segments.length,
      words: transcript.segments.reduce(
        (count, row) => count + row.words.filter(({ word }) => word.trim()).length,
        0
      )
    }
    writeJSON(cacheFile, receipt)
    return { receipt, reused: false }
  })
}

async function transcribeSource(folder, input, duration, language, glossary, options) {
  const wav = path.join(options.cwd, 'input.wav')
  await mediaCommand(
    folder,
    input,
    'ffmpeg',
    [
      '-map',
      '0:a:0',
      '-vn',
      '-sn',
      '-dn',
      '-map_metadata',
      '-1',
      '-af',
      'aresample=16000:async=1:first_pts=0',
      '-t',
      String(duration),
      '-ar',
      String(sampleRate),
      '-ac',
      '1',
      '-c:a',
      'pcm_s16le',
      '-f',
      'wav',
      '-n',
      wav
    ],
    { ...options, timeout: 600000 }
  )
  if (!(await hasNonzeroSamples(wav, options.signal))) return { model, duration, segments: [] }
  let latest = 0
  await runLocal(
    'uv',
    [
      ...whisperArgs,
      '--no-config',
      '--no-project',
      '--no-env-file',
      '--offline',
      '--no-python-downloads',
      '--no-build',
      'python',
      '-I',
      '-B',
      script(),
      wav,
      options.cwd,
      '--model',
      model,
      '--language',
      language,
      '--threads',
      '4',
      ...(glossary ? ['--prompt=' + glossary] : [])
    ],
    {
      ...options,
      env: {
        ...options.env,
        HF_HUB_OFFLINE: '1',
        TRANSFORMERS_OFFLINE: '1',
        HF_HUB_DISABLE_TELEMETRY: '1'
      },
      timeout: 1800000,
      observeStderr:
        options.onActivity &&
        ((line) => {
          const update = /^(\d{2,3}):([0-5]\d|60)\.(\d) \/ \d{2,3}:(?:[0-5]\d|60)\.\d$/.exec(line)
          if (!update) return
          const elapsed = Number(update[1]) * 60 + Number(update[2]) + Number(update[3]) / 10
          if (elapsed <= latest || elapsed > duration + 0.1) return
          latest = elapsed
          options.onActivity()
        }),
      failure:
        'Offline transcription failed. Check the installed Storybench Python, speech dependencies and model, and the language code.'
    }
  )
  assertVideoInput(folder, input)
  try {
    const generated = captureVideoInput(options.cwd, 'transcript.json', 'json')
    const transcript = transcriptShape.parse(readVideoJSON(options.cwd, generated, maxTranscriptBytes))
    check(
      transcript.duration <= duration + 0.02 &&
        transcript.segments.every(
          ({ end, words }) =>
            end <= duration + 0.02 && words.every((word) => word.end <= duration + 0.02)
        ),
      'Invalid transcript timing.'
    )
    return transcript
  } catch {
    throw new Error('Offline transcription did not produce valid timed JSON.')
  }
}

export async function ingestVideo(
  folder,
  args,
  { signal, env = process.env, onActivity = workerProgress } = {}
) {
  const { source, transcribe, language = 'en', glossary = '' } = ingestOptions.parse(args)
  const input = captureVideoInput(folder, source, 'source')
  const options = { env: localEnv(env), cwd: path.dirname(script()), signal, onActivity }
  const metadata = await probe(folder, input, options)
  if (!transcribe) return metadata
  const status = (receipt, reused) => ({
    ...metadata,
    status: receipt.segments ? 'ready' : 'no-speech',
    transcript: receipt.transcript.path,
    language,
    segments: receipt.segments,
    words: receipt.words,
    reused
  })
  if (!metadata.hasAudio) {
    return {
      ...metadata,
      status: 'no-audio',
      transcript: null,
      language,
      segments: 0,
      words: 0,
      reused: false
    }
  }
  check(
    metadata.duration <= maxTranscriptionSeconds,
    'Local transcription supports sources up to two hours.'
  )
  const prompt = glossary.trim()
  const key = createHash('sha256')
    .update(JSON.stringify([1, model, whisperArgs, input, language, prompt]))
    .update(fs.readFileSync(script()))
    .digest('hex')
  const cache = videoMetadata(folder, 'ingest', true)
  const cached = cachedReceipt(cache, key, folder)
  if (cached) {
    signal?.throwIfAborted()
    assertVideoInput(folder, input)
    return status(cached, true)
  }
  const cwd = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), 'storybench-ingest-'))
  try {
    const transcript = await transcribeSource(folder, input, metadata.duration, language, prompt, {
      ...options,
      cwd
    })
    const { receipt, reused } = publish(folder, cache, key, input, transcript, signal)
    return status(receipt, reused)
  } finally {
    fs.rmSync(cwd, { force: true, recursive: true })
  }
}

export function videoIngestTool(tool, store) {
  tool(
    'video_ingest',
    'Inspect a local project video for duration, dimensions and audio. Set transcribe=true for a timed speech transcript with the installed offline CPU model. Returns a project-relative transcript JSON path and counts.',
    { projectId: z.string().min(1).max(128), ...optionsShape },
    ({ projectId, ...args }, extra) =>
      ingestVideo(store.projectFolder(projectId), args, { signal: extra?.signal })
  )
}
