import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { runtimeEnv } from './platform.js'
import { check, readJSON, writeText } from './storage-files.js'
import { assertVideoInput, openVideoInput, videoFormat, videoPage } from './video-input.js'
import { videoMetadata } from './video-timeline.js'

const sampleRate = 16000
const windowSamples = 320
const step = windowSamples / sampleRate
const floor = -960
const maxSamples = 86400 * sampleRate
const algorithm = 2
const cachedSignals = new Map()
const runningSignals = new Map()
const cachedProbes = new Map()
const roundTime = (time) => Math.round(time * 1000) / 1000
const tenthDb = (amplitude) => Math.max(floor, Math.round(200 * Math.log10(amplitude)))

function remember(cache, key, value, max) {
  cache.delete(key)
  if (cache.size >= max) cache.delete(cache.keys().next().value)
  cache.set(key, value)
  return value
}

// Every invocation reads one regular file through an inherited descriptor.
// Fixed demuxers and protocols keep playlists and container references isolated.
async function mediaCommand(folder, input, command, suffix, stdout, timeout) {
  const format = videoFormat(input.path)
  const { fd } = openVideoInput(folder, input)
  try {
    const args = [
      '-v',
      'error',
      '-max_alloc',
      '268435456',
      '-protocol_whitelist',
      'fd',
      '-f',
      format,
      ...(format === 'mov' ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
      '-i',
      'fd:',
      ...suffix
    ]
    await new Promise((resolve, reject) => {
      let outputError
      const child = spawn(command, args, {
        env: runtimeEnv(),
        stdio: [fd, 'pipe', 'ignore'],
        timeout,
        killSignal: 'SIGKILL',
        windowsHide: true
      })
      function stop(error) {
        outputError ??= error
        child.kill('SIGKILL')
      }
      child.once('error', (error) => {
        outputError ??=
          error.code === 'ENOENT'
            ? new Error(`${command} is unavailable. Install Storybench media tools.`)
            : error
      })
      child.stdout.once('error', stop)
      child.stdout.on('data', (data) => {
        if (outputError) return
        try {
          stdout(data)
        } catch (error) {
          stop(error)
        }
      })
      child.once('close', (code) => {
        if (outputError) reject(outputError)
        else if (code !== 0) reject(new Error(`${command} could not read local media: ${input.path}`))
        else resolve()
      })
    })
    assertVideoInput(folder, input)
  } finally {
    fs.closeSync(fd)
  }
}

async function probeMedia(folder, input) {
  const target = assertVideoInput(folder, input)
  const cached = cachedProbes.get(target)
  if (cached?.fingerprint === input.fingerprint) return cached.media
  const chunks = []
  let bytes = 0
  await mediaCommand(
    folder,
    input,
    'ffprobe',
    [
      '-show_entries',
      'stream=codec_type,channels,start_time,duration:format=start_time,duration',
      '-of',
      'json'
    ],
    (chunk) => {
      bytes += chunk.length
      check(bytes <= 128 * 1024, 'Source has too many streams.')
      chunks.push(chunk)
    },
    30000
  )
  const media = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  return remember(cachedProbes, target, { fingerprint: input.fingerprint, media }, 16).media
}

export async function probeVideoSource(folder, input) {
  videoFormat(input.path, 'source')
  const media = await probeMedia(folder, input)
  const video = media.streams?.find((stream) => stream.codec_type === 'video')
  check(video, 'Source contains no video stream.')
  const offset = Number(video.start_time) - Number(media.format?.start_time)
  const streamEnd = Number(video.duration) + (Number.isFinite(offset) ? Math.max(0, offset) : 0)
  const duration = streamEnd > 0 ? streamEnd : Number(media.format?.duration)
  check(
    Number.isFinite(duration) && duration > 0 && duration <= 86400,
    'Source video has no supported duration.'
  )
  return { duration, hasAudio: media.streams.some((stream) => stream.codec_type === 'audio') }
}

async function decodeSignal(folder, input) {
  const media = await probeMedia(folder, input)
  const audio = media.streams?.find((stream) => stream.codec_type === 'audio')
  check(audio, 'Input contains no audio stream.')
  const { channels } = audio
  check(
    Number.isInteger(channels) && channels > 0 && channels <= 32,
    'Audio channel count is unsupported.'
  )
  const frameBytes = 2 * channels
  const levels = []
  const sums = new Float64Array(channels)
  let bytesLeft
  let count = 0
  let samples = 0
  let peak = 0
  function flush() {
    // Measure channels before mixing so out-of-phase signals cannot hide activity.
    levels.push(tenthDb(Math.sqrt(Math.max(...sums) / count) / 32768), tenthDb(peak / 32768))
    count = 0
    sums.fill(0)
    peak = 0
  }
  await mediaCommand(
    folder,
    input,
    'ffmpeg',
    [
      '-map',
      '0:a:0',
      '-filter_threads',
      '2',
      '-af',
      'aresample=16000:async=1:first_pts=0',
      '-ac',
      String(channels),
      '-ar',
      String(sampleRate),
      '-c:a',
      'pcm_s16le',
      '-f',
      's16le',
      'pipe:1'
    ],
    (chunk) => {
      const data = bytesLeft ? Buffer.concat([bytesLeft, chunk]) : chunk
      const stop = data.length - (data.length % frameBytes)
      bytesLeft = stop === data.length ? undefined : data.subarray(stop)
      samples += stop / frameBytes
      check(samples <= maxSamples, 'Audio exceeds the 24-hour analysis limit.')
      for (let i = 0; i < stop; i += frameBytes) {
        for (let channel = 0; channel < channels; channel++) {
          const sample = data.readInt16LE(i + 2 * channel)
          sums[channel] += sample * sample
          peak = Math.max(peak, Math.abs(sample))
        }
        if (++count === windowSamples) flush()
      }
    },
    300000
  )
  check(samples && !bytesLeft, 'Audio could not be decoded.')
  if (count) flush()
  return { algorithm, step, duration: samples / sampleRate, levels }
}

function loadSignal(file) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!info) return null
  check(info.isFile() && info.nlink === 1, 'Invalid video audio cache file')
  if (info.size > 64 * 1024 * 1024) return null
  try {
    const value = readJSON(file)
    if (
      value.algorithm !== algorithm ||
      value.step !== step ||
      !Number.isFinite(value.duration) ||
      value.duration <= 0 ||
      value.duration > 86400 ||
      !Array.isArray(value.levels) ||
      value.levels.length !== Math.ceil(Math.round(value.duration * sampleRate) / windowSamples) * 2 ||
      !value.levels.every((db) => Number.isInteger(db) && db >= floor && db <= 0)
    )
      return null
    return value
  } catch {
    return null
  }
}

export async function loadVideoSignal(folder, input) {
  const target = assertVideoInput(folder, input)
  const key = createHash('sha256')
    .update(JSON.stringify([algorithm, input]))
    .digest('hex')
  const file = path.join(videoMetadata(folder, 'audio', true), key + '.json')
  const fromDisk = () => loadSignal(file)
  const memory = cachedSignals.get(target)
  if (memory?.key === key) return { signal: memory.signal, reused: true }
  const disk = fromDisk()
  if (disk) {
    remember(cachedSignals, target, { key, signal: disk }, 4)
    return { signal: disk, reused: true }
  }
  if (runningSignals.has(file)) return { signal: await runningSignals.get(file), reused: true }
  const work = (async () => {
    const signal = await decodeSignal(folder, input)
    // Another process may have analyzed this input while FFmpeg was running.
    if (!fromDisk()) writeText(file, JSON.stringify(signal) + '\n')
    remember(cachedSignals, target, { key, signal }, 4)
    return signal
  })()
  runningSignals.set(file, work)
  try {
    return { signal: await work, reused: false }
  } finally {
    runningSignals.delete(file)
  }
}

function windowBounds(signal, start, end) {
  return [
    Math.max(0, Math.floor(start / step)),
    Math.min(signal.levels.length / 2, Math.ceil(end / step))
  ]
}

function quietWindow({ levels }, index, threshold) {
  return levels[index * 2] <= threshold * 10 && levels[index * 2 + 1] <= (threshold + 9) * 10
}

function quietRuns(signal, start, end, threshold, minimum) {
  const [first, stop] = windowBounds(signal, start, end)
  const runs = []
  let runStart = first
  for (let i = first; i <= stop; i++) {
    if (i < stop && quietWindow(signal, i, threshold)) continue
    const from = Math.max(runStart * step, start)
    const to = Math.min(i * step, end, signal.duration)
    if (to - from + 1e-8 >= minimum) runs.push([roundTime(from), roundTime(to)])
    runStart = i + 1
  }
  return runs
}

export function measureLevel(signal, start, end) {
  const [first, stop] = windowBounds(signal, start, end)
  let peak = floor
  let weightedPower = 0
  let seconds = 0
  for (let i = first; i < stop; i++) {
    const duration = Math.min(end, signal.duration, (i + 1) * step) - Math.max(start, i * step)
    if (duration <= 0) continue
    const rms = signal.levels[i * 2]
    if (rms > floor) weightedPower += duration * 10 ** (rms / 100)
    peak = Math.max(peak, signal.levels[i * 2 + 1])
    seconds += duration
  }
  if (!seconds) return null
  return { rmsDb: tenthDb(Math.sqrt(weightedPower / seconds)) / 10, peakDb: peak / 10 }
}

export function wordAtCut(transcript, time) {
  if (!transcript) return null
  return transcript.wordRange(time, time).find(({ start, end }) => start < time && time < end) ?? null
}

export function measureCut(signal, time) {
  if (!signal || time > signal.duration) return null
  return measureLevel(signal, time - step, time + step)
}

export function suggestVideoCut(
  signal,
  transcript,
  time,
  { radius = 0.6, thresholdDb = -42, minSilence = 0.12 } = {}
) {
  if (!signal) return null
  const start = Math.max(0, time - radius)
  const stop = Math.min(signal.duration, time + radius)
  const candidates = []
  for (const [from, to] of quietRuns(signal, start, stop, thresholdDb, minSilence)) {
    // Leave one full energy window between the cut and either onset.
    const first = from + step
    const last = to - step
    if (first > last) continue
    const closest = Math.min(last, Math.max(first, time))
    const protectedWords = transcript?.wordRange(first, last) ?? []
    const points = [
      closest,
      first,
      last,
      ...protectedWords.flatMap((word) => [word.start - 0.01, word.end + 0.01])
    ]
    for (const point of points) {
      const cut = roundTime(point)
      if (cut < first - 1e-8 || cut > last + 1e-8 || wordAtCut(transcript, cut)) continue
      candidates.push({ time: cut, shift: roundTime(cut - time), silence: [from, to] })
    }
  }
  return candidates.sort((a, b) => Math.abs(a.shift) - Math.abs(b.shift) || a.time - b.time)[0] ?? null
}

export function queryVideoAudio(
  signal,
  transcript,
  { start = 0, end, thresholdDb = -42, minSilence = 0.12, radius = 0.6, targets = [], ...page } = {}
) {
  const stop = Math.min(signal.duration, end ?? signal.duration)
  check(stop > start, 'The audio query has no duration inside the input.')
  const rows = quietRuns(signal, start, stop, thresholdDb, minSilence).map(([from, to]) => ({
    start: from,
    end: to
  }))
  return {
    duration: roundTime(signal.duration),
    step,
    range: [start, roundTime(stop)],
    ...measureLevel(signal, start, stop),
    thresholdDb,
    minSilence,
    ...videoPage(rows, page),
    ...(targets.length && {
      cuts: targets.map((time) => ({
        time,
        energy: measureCut(signal, time),
        ...(transcript && { word: wordAtCut(transcript, time) }),
        suggested: suggestVideoCut(signal, transcript, time, { radius, thresholdDb, minSilence })
      }))
    })
  }
}
