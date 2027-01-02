import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import {
  fixtureEnv,
  frozenBenchmark,
  nativeBinary,
  nativeIdentity,
  scratch,
  withMcp,
  withServer
} from './benchmark-runtime.mjs'

const width = 192
const height = 108
const fps = 25
const rate = 48000
const channels = 2
const sampleBytes = 2 * channels
const samplesPerFrame = rate / fps
const slotFrames = 30
const takes = 46
const insertCount = 39
const source = 'Source/calibration.mov'
const transcript = 'Source/transcript.json'
const timeline = 'edit'
const proofTimes = [0.08, 3.8, 12.4, 25.9]
const seconds = (frame) => frame / fps
const frequency = (take) => 350 + 30 * take
const toneStart = (take) => take * slotFrames + 10
const toneEnd = (take) => take * slotFrames + 18
const digest = (data) => createHash('sha256').update(data).digest('hex')

function command(program, args, cwd) {
  return execFileSync(program, args, {
    cwd,
    maxBuffer: 16 * 1024 * 1024,
    timeout: 120000,
    windowsHide: true
  })
}

const ffmpeg = (args, cwd) =>
  command('ffmpeg', ['-nostdin', '-v', 'error', '-xerror', '-filter_threads', '2', ...args], cwd)

function createMedia(folder) {
  mkdirSync(join(folder, 'Source'), { recursive: true })
  mkdirSync(join(folder, 'Assets'), { recursive: true })
  const duration = seconds(takes * slotFrames)
  const pcm = Buffer.alloc(takes * slotFrames * samplesPerFrame * 2)
  const words = []
  for (let take = 0; take < takes; take++) {
    const first = toneStart(take) * samplesPerFrame
    const stop = toneEnd(take) * samplesPerFrame
    for (let sample = first; sample < stop; sample++) {
      const phase = (2 * Math.PI * frequency(take) * (sample - first)) / rate
      pcm.writeInt16LE(Math.round(10000 * Math.sin(phase)), sample * 2)
    }
    const start = seconds(toneStart(take))
    const end = seconds(toneEnd(take))
    const text = 'Take ' + (take + 1)
    words.push({ start, end, text, words: [{ start, end, word: text }] })
  }
  const audio = 'Source/calibration.pcm'
  writeFileSync(join(folder, audio), pcm)
  ffmpeg(
    [
      '-f',
      'lavfi',
      '-i',
      `testsrc2=s=${width}x${height}:r=${fps}:d=${duration}`,
      '-f',
      's16le',
      '-ar',
      String(rate),
      '-ac',
      '1',
      '-i',
      audio,
      '-c:v',
      'libx264',
      '-threads',
      '2',
      '-preset',
      'ultrafast',
      '-g',
      String(fps),
      '-bf',
      '0',
      '-c:a',
      'pcm_s16le',
      source
    ],
    folder
  )
  rmSync(join(folder, audio))
  ffmpeg(
    [
      '-f',
      'lavfi',
      '-i',
      `testsrc=s=${width}x${height}:r=${fps}`,
      '-vf',
      'hflip',
      '-frames:v',
      String(insertCount),
      '-threads',
      '1',
      'Assets/card-%02d.png'
    ],
    folder
  )
  writeFileSync(join(folder, transcript), JSON.stringify({ duration, segments: words }))
}

function take(index) {
  const start = index * slotFrames
  return {
    id: 'take-' + index,
    src: [seconds(start + 6), seconds(start + 24)],
    visual: 'Original framing ' + (index + 1)
  }
}

function initialPlan() {
  const layouts = []
  const segments = Array.from({ length: 44 }, (_, index) => {
    const row = take(index)
    if (index >= insertCount) return [row]
    const id = 'card-' + index
    layouts.push({ segment: id, picture: 'Assets/card-' + String(index + 1).padStart(2, '0') + '.png' })
    return [row, { id, duration: seconds(4), visual: 'Original card ' + (index + 1) }]
  }).flat()
  return { segments, layouts }
}

function nextEdits(segments) {
  // Four changed intervals, one of which reuses a neighboring old endpoint.
  const changes = new Map([
    ['take-0', [seconds(7), take(0).src[1]]],
    ['take-5', [take(5).src[0], seconds(5 * slotFrames + 17)]],
    ['take-17', [take(17).src[0], take(18).src[0]]],
    ['take-18', [seconds(18 * slotFrames + 7), take(18).src[1]]]
  ])
  return [
    ...segments.map(({ id, src }, index) =>
      src
        ? {
            op: 'update',
            id,
            patch: { src: changes.get(id) ?? src, visual: 'Revised framing ' + (index + 1) }
          }
        : { op: 'remove', id }
    ),
    ...[44, 45].map((index) => ({
      op: 'insert',
      segment: { src: take(index).src, visual: 'New framing ' + (index + 1) }
    }))
  ]
}

function overlap(previous, current) {
  const occurrences = new Map()
  for (const value of previous) {
    const key = JSON.stringify(value)
    occurrences.set(key, (occurrences.get(key) ?? 0) + 1)
  }
  let shared = 0
  for (const value of current) {
    const key = JSON.stringify(value)
    const count = occurrences.get(key) ?? 0
    if (!count) continue
    occurrences.set(key, count - 1)
    shared++
  }
  return shared
}

function planOverlap(before, after) {
  const ranges = (segments) => segments.flatMap(({ src }) => (src ? [src] : []))
  const from = ranges(before)
  const to = ranges(after)
  return {
    previous: { source: from.length, inserts: before.length - from.length },
    target: { source: to.length, inserts: after.length - to.length, sourceBoundaries: to.length * 2 },
    sharedRanges: overlap(from, to),
    sharedBoundaries: overlap(from.flat(), to.flat())
  }
}

function readPlan(file) {
  const stat = statSync(file)
  assert.ok(stat.isFile() && stat.size <= 16 * 1024 * 1024, 'Expected a plan JSON file at most 16 MiB.')
  const time = z.number().min(0).max(86400)
  const planTimings = z
    .array(
      z
        .object({
          src: z
            .tuple([time, time])
            .refine(([start, end]) => end > start, 'End must be after start')
            .optional(),
          duration: time.positive().optional()
        })
        .refine(
          ({ src, duration }) => Boolean(src) !== Boolean(duration),
          'Provide either a source range or an insert duration.'
        )
    )
    .max(2000)
  return planTimings.parse(JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')))
}

async function timed(work) {
  const start = performance.now()
  const result = await work()
  return { seconds: Number(((performance.now() - start) / 1000).toFixed(3)), result }
}

async function timelineState(call, change) {
  const { revision, segmentCount } = await call('video_timeline', { timeline, change })
  assert.equal(revision, (change.baseRevision ?? 0) + 1)
  const segments = []
  while (segments.length < segmentCount) {
    const page = await call('video_timeline', { timeline, revision, limit: 50, offset: segments.length })
    assert.equal(page.revision, revision)
    assert.equal(page.total, segmentCount)
    assert(page.items.length > 0)
    segments.push(...page.items)
  }
  assert.equal(segments.length, segmentCount)
  return { revision, segments }
}

async function evidence(call, { revision }) {
  const { seconds, result } = await timed(() =>
    call('video_validate_timeline', { timeline, revision, limit: 50 })
  )
  const { boundaries, items, transcriptWords, audioAnalysis, boundsValid, sourceDuration, total } =
    result
  assert.ok(boundsValid && audioAnalysis && transcriptWords === takes)
  assert.equal(items.length, total, 'Fixture should return all evidence on one page.')
  return {
    seconds,
    reused: audioAnalysis.reused,
    detail: { boundaries, items, transcriptWords, sourceDuration, duration: audioAnalysis.duration }
  }
}

function expectedAudio(segments) {
  const spans = []
  let outputSeconds = 0
  let outputFrames = 0
  for (const { src, duration } of segments) {
    outputSeconds += src ? src[1] - src[0] : duration
    const endFrame = Math.round(outputSeconds * fps)
    if (src) {
      const sourceStart = Math.round(src[0] * rate)
      const sourceStop = Math.round(src[1] * rate)
      const take = Math.floor(sourceStart / (slotFrames * samplesPerFrame))
      const start = toneStart(take) * samplesPerFrame
      const end = Math.min(toneEnd(take) * samplesPerFrame, sourceStop)
      assert.ok(start >= sourceStart && end > start)
      const placement = outputFrames * samplesPerFrame - sourceStart
      spans.push({ take, start: placement + start, end: placement + end })
    }
    outputFrames = endFrame
  }
  return { spans, frames: outputFrames, samples: outputFrames * samplesPerFrame }
}

function audioSpans(pcm, samples) {
  const spans = []
  const window = rate / 200
  let active
  for (let start = 0; start < samples; start += window) {
    const end = Math.min(start + window, samples)
    let sum = 0
    for (let sample = start; sample < end; sample++) sum += pcm.readInt16LE(sample * sampleBytes) ** 2
    if (Math.sqrt(sum / (end - start)) >= 1200) {
      active ??= { start }
      active.end = end
    } else if (active) {
      spans.push(active)
      active = undefined
    }
  }
  if (active) spans.push(active)
  return spans
}

function verifyAudio(pcm, expected) {
  const decoded = pcm.length / sampleBytes
  assert.ok(decoded >= expected.samples && decoded - expected.samples < 1024, 'Unexpected AAC length.')
  const actual = audioSpans(pcm, expected.samples)
  assert.equal(actual.length, expected.spans.length, 'Unexpected number of audible intervals.')
  let offset = 0
  let frequencyError = 0
  for (const [index, desired] of expected.spans.entries()) {
    const observed = actual[index]
    offset = Math.max(
      offset,
      Math.abs(observed.start - desired.start),
      Math.abs(observed.end - desired.end)
    )
    // Keep AAC transients out of the frequency check.
    const first = observed.start + rate / 50
    const stop = observed.end - rate / 50
    let crossings = 0
    for (let sample = first + 1; sample < stop; sample++) {
      const offset = sample * sampleBytes
      if (pcm.readInt16LE(offset) > 0 && pcm.readInt16LE(offset - sampleBytes) <= 0) crossings++
    }
    frequencyError = Math.max(
      frequencyError,
      Math.abs((crossings * rate) / (stop - first) - frequency(desired.take))
    )
  }
  assert.ok(offset <= rate / 50, 'An audible boundary is more than 20 ms from the intended cut.')
  assert.ok(frequencyError < 15, 'An audible interval has the wrong calibration tone.')
  return {
    spans: actual.length,
    decodedSamples: decoded,
    maxBoundaryErrorMs: Number(((1000 * offset) / rate).toFixed(2)),
    maxToneErrorHz: Number(frequencyError.toFixed(2))
  }
}

function decode(folder, render, version) {
  const movie = join(folder, render.path)
  const expected = expectedAudio(version.segments)
  const video = ffmpeg(['-i', movie, '-map', '0:v:0', '-f', 'framehash', '-hash', 'sha256', 'pipe:1'])
    .toString()
    .split('\n')
    .filter((line) => /^\d/.test(line))
  const pcm = ffmpeg([
    '-i',
    movie,
    '-map',
    '0:a:0',
    '-ac',
    String(channels),
    '-ar',
    String(rate),
    '-f',
    's16le',
    'pipe:1'
  ])
  const metadata = JSON.parse(
    command('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'stream=codec_type,channels,duration_ts',
      '-of',
      'json',
      movie
    ])
  )
  const audio = metadata.streams.find((signal) => signal.codec_type === 'audio')
  assert.equal(audio?.channels, channels)
  assert.equal(Number(audio.duration_ts), expected.samples)
  assert.equal(render.media.frames, expected.frames)
  assert.equal(video.length, expected.frames)
  assert.deepEqual(
    render.proofs.map(({ time }) => time),
    proofTimes.map((time) => Math.floor(time * fps) / fps)
  )
  return {
    video,
    audioHash: digest(pcm),
    timing: verifyAudio(pcm, expected),
    proofs: render.proofs.map(({ time, path }) => [time, digest(readFileSync(join(folder, path)))])
  }
}

function renderSettings(version, name, extra = {}) {
  return { timeline, revision: version.revision, name, width, height, fps, proofTimes, ...extra }
}

async function measuredRender(call, settings) {
  const measured = await timed(() => call('render_video', settings))
  const result = measured.result
  assert.equal(result.timeline, timeline)
  assert.equal(result.revision, settings.revision)
  assert.equal(
    result.reuse?.total,
    result.segments,
    'This benchmark requires renderVideo segment reuse metrics.'
  )
  assert.equal(result.reuse.encoded + result.reuse.reused, result.reuse.total)
  return { ...measured, reuse: result.reuse }
}

async function compare(
  call,
  coldCall,
  folder,
  coldFolder,
  version,
  name,
  layouts,
  expectReused,
  inheritFrom
) {
  process.stderr.write('Checking ' + name + '\n')
  // Different production roots prevent both the render and audio cache from
  // supplying evidence to the cold run. Only the original inputs are copied.
  cpSync(join(folder, 'Source'), join(coldFolder, 'Source'), { recursive: true })
  const coldVersion = await timelineState(coldCall, {
    op: 'create',
    source,
    transcript,
    segments: version.segments
  })
  const warmEvidence = await evidence(call, version)
  const coldEvidence = await evidence(coldCall, coldVersion)
  assert.equal(warmEvidence.reused, true)
  assert.equal(coldEvidence.reused, false)
  assert.deepEqual(warmEvidence.detail, coldEvidence.detail)

  const warm = await measuredRender(call, {
    timeline,
    revision: version.revision,
    name,
    inheritFrom,
    layouts,
    proofTimes
  })
  const cold = await measuredRender(coldCall, renderSettings(coldVersion, name, { layouts }))
  assert.equal(warm.reuse.reused, expectReused)
  assert.equal(cold.reuse.reused, 0)
  assert.deepEqual(warm.result.media, cold.result.media)
  const warmDecoded = decode(folder, warm.result, version)
  const coldDecoded = decode(coldFolder, cold.result, coldVersion)
  assert.equal(
    digest(warmDecoded.video.join('\n')),
    digest(coldDecoded.video.join('\n')),
    'Decoded frames differ.'
  )
  assert.equal(warmDecoded.audioHash, coldDecoded.audioHash, 'Decoded stereo samples differ.')
  assert.deepEqual(warmDecoded.timing, coldDecoded.timing)
  assert.deepEqual(warmDecoded.proofs, coldDecoded.proofs, 'Review images differ.')
  return {
    decoded: warmDecoded,
    evidence: warmEvidence.detail,
    report: {
      warm: { seconds: warm.seconds, ...warm.reuse },
      cold: { seconds: cold.seconds, ...cold.reuse },
      evidence: {
        warmSeconds: warmEvidence.seconds,
        coldSeconds: coldEvidence.seconds,
        warmReused: warmEvidence.reused,
        coldReused: coldEvidence.reused,
        ...warmEvidence.detail
      },
      decoded: {
        frames: warm.result.media.frames,
        proofs: warmDecoded.proofs.length,
        ...warmDecoded.timing,
        matchesCold: true
      }
    }
  }
}

async function revisions(binary, trial, keep) {
  const root = join(trial, 'Library')
  const env = fixtureEnv(join(trial, 'Home'), true)
  const projects = await withServer(binary, root, env, async (_url, post) => {
    const fixtures = new Map()
    for (const name of ['incremental', 'v3', 'corrected', 'redesign']) {
      const { id, folder } = await post('create', { name, template: 'walkthrough' })
      fixtures.set(name, { id, folder: join(root, folder) })
    }
    return fixtures
  })
  const { id, folder } = projects.get('incremental')
  return withMcp(binary, root, id, env, async (call) => {
    const measure = (version, name, layouts, expectReused, inheritFrom) => {
      const cold = projects.get(name)
      return withMcp(binary, root, cold.id, env, (coldCall) =>
        compare(call, coldCall, folder, cold.folder, version, name, layouts, expectReused, inheritFrom)
      )
    }
    createMedia(folder)
    const initial = initialPlan()
    const original = await timelineState(call, {
      op: 'create',
      source,
      transcript,
      segments: initial.segments
    })
    process.stderr.write('Rendering the 83-segment starting revision\n')
    const baselineEvidence = await evidence(call, original)
    assert.equal(baselineEvidence.reused, false)
    const baseline = await measuredRender(
      call,
      renderSettings(original, 'v2', { layouts: initial.layouts })
    )
    assert.equal(baseline.reuse.encoded, 83)
    const baselineDecoded = decode(folder, baseline.result, original)

    const revised = await timelineState(call, {
      op: 'edit',
      baseRevision: original.revision,
      edits: nextEdits(original.segments)
    })
    const shape = planOverlap(original.segments, revised.segments)
    assert.equal(shape.sharedRanges, 40)
    assert.equal(shape.sharedBoundaries, 85)
    const v3 = await measure(revised, 'v3', [], shape.sharedRanges, 'v2')
    const issue = v3.evidence.items.find(({ id, code }) => id === 'take-5' && code === 'insideWord')
    assert.ok(
      issue?.suggested,
      'Expected a quiet suggestion for the intentionally clipped calibration word.'
    )
    // Keep this test to one changed encoded part. A half-frame boundary can
    // also affect the rounded lengths of downstream cuts.
    const correctedEnd = seconds(Math.round(issue.suggested.time * fps))
    const correction = await timelineState(call, {
      op: 'edit',
      baseRevision: revised.revision,
      edits: [{ op: 'update', id: issue.id, patch: { src: [take(5).src[0], correctedEnd] } }]
    })
    const fixed = await measure(correction, 'corrected', [], correction.segments.length - 1, 'v3')
    assert.equal(
      fixed.evidence.items.length,
      0,
      'Calibrated correction should clear the boundary warning.'
    )

    const layouts = correction.segments.map(({ id }) => ({
      segment: id,
      crop: { x: 24, y: 12, width: 144, height: 84 }
    }))
    const redesign = await measure(correction, 'redesign', layouts, 0, 'corrected')
    assert.equal(
      redesign.decoded.audioHash,
      fixed.decoded.audioHash,
      'A visual-only redesign changed the audio.'
    )
    const changedFrames = redesign.decoded.video.filter(
      (line, index) => line !== fixed.decoded.video[index]
    ).length
    assert.ok(changedFrames > 0, 'The redesign should visibly change the decoded picture.')
    const toolchain = command('ffmpeg', ['-version']).toString().split('\n')[0]
    return {
      ...nativeIdentity(binary),
      toolchain,
      node: process.version,
      canvas: { width, height, fps },
      shape,
      baseline: { seconds: baseline.seconds, ...baseline.reuse, decoded: baselineDecoded.timing },
      revision: v3.report,
      correction: {
        ...fixed.report,
        boundary: { from: issue.time, suggested: issue.suggested.time, to: correctedEnd }
      },
      redesign: { ...redesign.report, changedFrames, audioMatchesCorrection: true },
      ...(keep && { artifacts: trial })
    }
  })
}

async function runBenchmark(keep) {
  const binary = nativeBinary()
  const trial = scratch('benchmark-revisions')
  try {
    return await revisions(binary, trial, keep)
  } finally {
    if (keep) process.stderr.write('Artifacts: ' + trial + '\n')
    else rmSync(trial, { force: true, recursive: true, maxRetries: 5 })
  }
}

const args = process.argv.slice(2)
let report
if (args.length === 3 && args[0] === '--plans') {
  report = planOverlap(readPlan(args[1]), readPlan(args[2]))
} else if (args[0] === '--legacy') {
  await frozenBenchmark(
    'benchmark-revisions.js',
    args.slice(1).map((arg, index) => (args[1] === '--plans' && index > 0 ? resolve(arg) : arg))
  )
} else if (!args.length || (args.length === 1 && args[0] === '--keep')) {
  report = await runBenchmark(args[0] === '--keep')
} else {
  throw Error('Usage: benchmark-revisions.js [--legacy] [--keep | --plans PRIOR.json TARGET.json]')
}
if (report) console.log(JSON.stringify(report, null, 2))
