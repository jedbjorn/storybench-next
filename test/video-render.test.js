import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, open, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { runtimeEnv } from '../lib/platform.js'
import { createVideoTimeline, editVideoTimeline, videoMetadata } from '../lib/video-timeline.js'
import { captureVideoInput } from '../lib/video-input.js'
import { readVideoRenderManifest, renderVideo, verifyVideoRender } from '../lib/video-render.js'
import { directoryLink } from './test-platform.js'

const exec = promisify(execFile)
const run = (args, options) =>
  exec('ffmpeg', ['-v', 'error', '-filter_complex_threads', '2', ...args], {
    env: runtimeEnv(),
    ...options
  })
const render = (name, settings) => ({
  timeline: 'rough-cut',
  revision: 1,
  name,
  width: 320,
  height: 180,
  fps: 25,
  ...settings
})
const cache = (folder) => path.join(folder, '.storybench-video', 'render-parts')

async function fixture(t) {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'storybench-render-'))
  t.after(() => rm(folder, { force: true, recursive: true }))
  await mkdir(path.join(folder, 'Source'))
  const source = path.join(folder, 'Source', 'camera.mp4')
  const narration = path.join(folder, 'Source', 'narration.wav')
  await run([
    ...['red', 'lime', 'blue', 'yellow'].flatMap((color) => [
      '-f',
      'lavfi',
      '-i',
      `color=${color}:s=160x180:d=1:r=25`
    ]),
    '-f',
    'lavfi',
    '-i',
    'sine=frequency=400:duration=2:sample_rate=48000',
    '-filter_complex',
    '[0:v][1:v]hstack[a];[2:v][3:v]hstack[b];[a][b]concat=n=2:v=1:a=0[v]',
    '-map',
    '[v]',
    '-map',
    '4:a:0',
    '-c:v',
    'libx264',
    '-threads',
    '2',
    '-c:a',
    'aac',
    '-metadata',
    'comment=private source note',
    source
  ])
  await run(['-f', 'lavfi', '-i', 'sine=frequency=830:duration=2:sample_rate=48000', narration])
  createVideoTimeline(folder, 'rough-cut', {
    source: 'Source/camera.mp4',
    audio: 'Source/narration.wav',
    segments: [
      { id: 'later', src: [1.23, 1.92], visual: 'Review private corner' },
      { id: 'earlier', src: [0.2, 0.83] }
    ]
  })
  return { folder, source }
}

async function pixels(file, width) {
  const { stdout } = await run(
    ['-i', file, '-frames:v', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'],
    { encoding: 'buffer' }
  )
  return (x, y) => Array.from(stdout.subarray((y * width + x) * 3, (y * width + x) * 3 + 3))
}

async function audioStats(file, start) {
  const { stdout } = await run(
    ['-ss', String(start), '-i', file, '-t', '0.2', '-vn', '-ac', '1', '-f', 's16le', '-'],
    { encoding: 'buffer' }
  )
  let sum = 0
  let crossings = 0
  let previous = 0
  for (let offset = 0; offset < stdout.length; offset += 2) {
    const sample = stdout.readInt16LE(offset)
    sum += sample ** 2
    if (previous < 0 && sample >= 0) crossings++
    previous = sample
  }
  return { rms: Math.sqrt(sum / (stdout.length / 2)), frequency: crossings / 0.2 }
}

test('reorders actual trims, contains portrait, masks and crops explicitly, and syncs alternate audio', async (t) => {
  const { folder, source } = await fixture(t)
  const original = await readFile(source)
  const settings = render('portrait-v1', {
    width: 180,
    height: 320,
    audio: 'alternate',
    proofTimes: [0.32, 0.68],
    layouts: [
      { segment: 'later', masks: [{ x: 0, y: 0, width: 100, height: 90 }] },
      { segment: 'earlier', crop: { x: 0, y: 0, width: 160, height: 180 }, mute: true }
    ]
  })
  const activePhases = new Set()
  let phase
  const output = await renderVideo(folder, settings, {
    onProgress({ message }) {
      phase = message
    },
    onActivity() {
      activePhases.add(phase)
    }
  })
  assert.ok([...activePhases].some((value) => value.startsWith('Rendering segment ')))
  assert.ok(activePhases.has('Assembling the MP4'))
  assert.ok(activePhases.has('Verifying video and audio timing'))
  assert.equal(output.path, 'Drafts/Video/portrait-v1.mp4')
  assert.deepEqual(output.media, {
    width: 180,
    height: 320,
    fps: 25,
    frames: 33,
    duration: 1.32,
    videoCodec: 'h264',
    audioCodec: 'aac',
    audioSampleRate: 48000
  })
  assert.equal(output.audio, 'alternate')
  assert.deepEqual(output.visualGuidance, ['later'])
  const first = await pixels(path.join(folder, output.proofs[0].path), 180)
  assert.ok(
    first(25, 30).every((n) => n < 20),
    'letterbox padding'
  )
  assert.ok(
    first(25, 130).every((n) => n < 20),
    'black privacy mask'
  )
  assert.ok(first(25, 180)[2] > 220, 'unmasked blue source')
  assert.ok(first(155, 150)[0] > 220 && first(155, 150)[1] > 220, 'right edge of full landscape source')
  const second = await pixels(path.join(folder, output.proofs[1].path), 180)
  assert.ok(second(170, 150)[0] > 220 && second(170, 150)[1] < 30, 'selected red crop')
  const draft = path.join(folder, output.path)
  const warm = await audioStats(draft, 0.2)
  assert.ok(warm.rms > 100 && Math.abs(warm.frequency - 830) <= 10, 'first cut uses alternate audio')
  assert.ok((await audioStats(draft, 0.9)).rms < 5, 'second cut is silent')
  assert.deepEqual(await verifyVideoRender(folder, { name: settings.name }), output)
  assert.deepEqual(await readFile(source), original)
  await assert.rejects(renderVideo(folder, settings), /new render name/)
  await writeFile(path.join(folder, output.proofs[0].path), 'changed')
  await assert.rejects(verifyVideoRender(folder, { name: settings.name }), /proof changed/)
})

test('confines paths, detects stale inputs, and refuses duplicate names during publication', async (t) => {
  const { folder, source } = await fixture(t)
  await assert.rejects(renderVideo(folder, render('../escape')), /pattern/)
  await assert.rejects(
    renderVideo(
      folder,
      render('bad-layout', {
        layouts: [{ segment: 'later', crop: { x: 300, y: 0, width: 21, height: 100 } }]
      })
    ),
    /exceeds the oriented source/
  )
  const outside = await mkdtemp(path.join(os.tmpdir(), 'storybench-render-outside-'))
  t.after(() => rm(outside, { force: true, recursive: true }))
  await symlink(outside, path.join(folder, 'Work'), directoryLink)
  await assert.rejects(renderVideo(folder, render('escape')), /symbolic link/i)
  assert.deepEqual(await readdir(outside), [])
  await rm(path.join(folder, 'Work'))
  const settings = render('race', { width: 320, height: 180, proofTimes: [] })
  const results = await Promise.allSettled([
    renderVideo(folder, settings),
    renderVideo(folder, settings)
  ])
  assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1)
  assert.match(results.find((item) => item.status === 'rejected').reason.message, /new render name/)
  const result = await verifyVideoRender(folder, { name: settings.name })
  assert.equal(result.media.frames, 33)
  const warm = await renderVideo(folder, { ...settings, name: 'after-race' })
  assert.deepEqual(warm.reuse, { encoded: 0, reused: 2, total: 2 })
  assert.ok(Math.abs((await audioStats(path.join(folder, result.path), 0.2)).frequency - 400) <= 10)
  await writeFile(source, 'changed')
  await assert.rejects(verifyVideoRender(folder, { name: settings.name }), /input changed/)
  await assert.rejects(renderVideo(folder, render('stale')), /input changed/)
})

test('rejects a disguised playlist before FFmpeg can decode referenced media', async (t) => {
  const { folder } = await fixture(t)
  const playlist = path.join(folder, 'Source', 'playlist.mp4')
  await writeFile(playlist, "ffconcat version 1.0\nfile 'camera.mp4'\n")
  createVideoTimeline(folder, 'playlist', {
    source: 'Source/playlist.mp4',
    segments: [{ src: [0, 0.5] }]
  })
  await assert.rejects(
    renderVideo(folder, render('bad-input', { timeline: 'playlist' })),
    /ffprobe failed/
  )
})

test('cancellation stops a rendering process, cleans staging files and allows retry', async (t) => {
  const { folder } = await fixture(t)
  const controller = new AbortController()
  await assert.rejects(
    renderVideo(folder, render('cancelled', { width: 1920, height: 1080 }), {
      signal: controller.signal,
      onProgress({ progress }) {
        if (progress === 1) setTimeout(() => controller.abort(), 20)
      }
    }),
    { name: 'AbortError' }
  )
  assert.deepEqual(await readdir(path.join(folder, 'Work', 'Video', 'Renders')), [])
  assert.deepEqual(await readdir(path.join(folder, 'Drafts', 'Video')), [])
  const retry = await renderVideo(folder, render('cancelled', { fps: 30, proofTimes: [] }))
  assert.equal(retry.media.frames, 40)
  assert.equal(retry.media.duration, 40 / 30)
})

test('mixed plans require artwork for silent inserts and keep narration under replacement pictures', async (t) => {
  const { folder } = await fixture(t)
  const plan = [
    { id: 'intro', src: [0, 0.6] },
    { id: 'title', duration: 0.6, headline: 'Title', visual: 'Card' },
    { id: 'graph', src: [1, 1.6], visual: 'Chart' }
  ]
  await writeFile(path.join(folder, 'plan.json'), JSON.stringify(plan))
  createVideoTimeline(folder, 'cards', { source: 'Source/camera.mp4', plan: 'plan.json' })
  const options = render('with-cards', { timeline: 'cards' })
  await assert.rejects(renderVideo(folder, options), /PNG.*title/)
  const png = path.join(folder, 'card.png')
  await run(['-f', 'lavfi', '-i', 'color=magenta:s=320x180', '-frames:v', '1', '-threads', '1', png])
  options.layouts = ['title', 'graph'].map((segment) => ({ segment, picture: 'card.png' }))
  const result = await renderVideo(folder, options)
  assert.equal(result.media.frames, 45)
  for (const proof of result.proofs.slice(1)) {
    const [r, g, b] = (await pixels(path.join(folder, proof.path), 320))(50, 50)
    assert.ok(r > 220 && b > 220 && g < 20)
  }
  const file = path.join(folder, result.path)
  assert.ok((await audioStats(file, 0.8)).rms < 5)
  assert.ok(Math.abs((await audioStats(file, 1.4)).frequency - 400) <= 10)
  assert.deepEqual(await verifyVideoRender(folder, { name: options.name }), result)
  const revision = editVideoTimeline(folder, 'cards', {
    baseRevision: 1,
    edits: [{ op: 'update', id: 'graph', patch: { visual: 'Chart, revised label' } }]
  }).revision
  const warmOptions = {
    timeline: 'cards',
    revision,
    name: 'still-cards',
    inheritFrom: options.name,
    proofTimes: []
  }
  const warm = await renderVideo(folder, warmOptions)
  assert.deepEqual(warm.reuse, { encoded: 0, reused: 3, total: 3 })
  assert.equal(warm.sha256, result.sha256)
  await run(['-y', '-f', 'lavfi', '-i', 'color=cyan:s=320x180', '-frames:v', '1', '-threads', '1', png])
  await assert.rejects(verifyVideoRender(folder, { name: options.name }), /input changed/)
  await assert.rejects(
    renderVideo(folder, { ...warmOptions, name: 'changed-cards' }),
    /Inherited picture changed/
  )
  const changed = await renderVideo(folder, {
    ...warmOptions,
    name: 'changed-cards',
    layouts: options.layouts
  })
  assert.deepEqual(changed.reuse, { encoded: 2, reused: 1, total: 3 })
  assert.notEqual(changed.sha256, result.sha256)
})

test('inherits canvas and privacy by segment ID and re-encodes only the changed trim', async (t) => {
  const { folder } = await fixture(t)
  const mask = { x: 0, y: 0, width: 100, height: 90 }
  const crop = { x: 0, y: 0, width: 160, height: 180 }
  const first = await renderVideo(
    folder,
    render('base-privacy', {
      width: 180,
      height: 320,
      audio: 'alternate',
      proofTimes: [1.28],
      layouts: [
        { segment: 'later', masks: [mask], mute: true },
        { segment: 'earlier', crop }
      ]
    })
  )
  assert.deepEqual(first.reuse, { encoded: 2, reused: 0, total: 2 })
  const revision = editVideoTimeline(folder, 'rough-cut', {
    baseRevision: 1,
    edits: [{ op: 'update', id: 'earlier', patch: { src: [0.32, 0.83], detail: 'Keep narration' } }]
  }).revision
  const params = { timeline: 'rough-cut', revision, inheritFrom: 'base-privacy' }
  const warm = await renderVideo(folder, { ...params, name: 'new-privacy' })
  assert.deepEqual(warm.reuse, { encoded: 1, reused: 1, total: 2 })
  assert.equal(warm.media.width, 180)
  assert.equal(warm.media.height, 320)
  assert.equal(warm.audio, 'alternate')
  assert.equal(warm.proofs.length, 2)
  const restored = await pixels(path.join(folder, warm.proofs[0].path), 180)
  assert.ok(restored(25, 130).every((n) => n < 20))
  assert.ok((await audioStats(path.join(folder, warm.path), 0.2)).rms < 5)
  const { settings } = readVideoRenderManifest(folder, { name: 'new-privacy' })
  assert.deepEqual(settings.layouts, [
    { segment: 'later', masks: [mask], mute: true },
    { segment: 'earlier', crop }
  ])

  await rm(cache(folder), { recursive: true })
  const cold = await renderVideo(folder, { ...settings, name: 'cold-equivalent', proofTimes: [] })
  assert.deepEqual(cold.reuse, { encoded: 2, reused: 0, total: 2 })
  assert.equal(warm.sha256, cold.sha256)
  const clear = await renderVideo(folder, {
    ...params,
    name: 'clear-mask',
    proofTimes: [],
    layouts: [{ segment: 'later', masks: null }]
  })
  assert.deepEqual(clear.reuse, { encoded: 1, reused: 1, total: 2 })
  const clearSettings = readVideoRenderManifest(folder, { name: 'clear-mask' }).settings
  assert.deepEqual(clearSettings.layouts[0], { segment: 'later', mute: true })
  assert.notEqual(clear.sha256, cold.sha256)

  const expanded = editVideoTimeline(folder, 'rough-cut', {
    baseRevision: revision,
    edits: [{ op: 'update', id: 'later', patch: { src: [1.1, 1.92] } }]
  }).revision
  await assert.rejects(
    renderVideo(folder, { ...params, revision: expanded, name: 'expanded' }),
    /Specify masks explicitly/
  )
  const replaced = editVideoTimeline(folder, 'rough-cut', {
    baseRevision: expanded,
    edits: [
      { op: 'remove', id: 'later' },
      { op: 'insert', segment: { src: [1.23, 1.92] } }
    ]
  }).revision
  await assert.rejects(
    renderVideo(folder, { ...params, revision: replaced, name: 'replacement-id' }),
    /previously protected footage/
  )
})

test('rejects modified cache bytes and renders different rounded lengths after a move', async (t) => {
  const { folder } = await fixture(t)
  createVideoTimeline(folder, 'rounding', {
    source: 'Source/camera.mp4',
    segments: [
      { id: 'a', src: [1.01, 1.6396] },
      { id: 'b', src: [0.1, 0.7296] }
    ]
  })
  const settings = { timeline: 'rounding', proofTimes: [] }
  const cold = await renderVideo(folder, render('first-order', settings))
  const files = (await readdir(cache(folder))).filter((file) => file.endsWith('.mov'))
  assert.equal(files.length, 2)
  const damaged = await open(path.join(cache(folder), files[0]), 'r+')
  try {
    await damaged.write(Buffer.alloc(8), 0, 8, 4)
  } finally {
    await damaged.close()
  }
  const repaired = await renderVideo(folder, render('repaired', settings))
  assert.deepEqual(repaired.reuse, { encoded: 1, reused: 1, total: 2 })
  assert.equal(repaired.sha256, cold.sha256)
  const revision = editVideoTimeline(folder, 'rounding', {
    baseRevision: 1,
    edits: [{ op: 'move', id: 'b', after: null }]
  }).revision
  const reordered = await renderVideo(folder, render('reordered', { ...settings, revision }))
  assert.deepEqual(reordered.reuse, { encoded: 2, reused: 0, total: 2 })
  assert.equal(reordered.media.frames, 31)
  assert.deepEqual(
    readVideoRenderManifest(folder, { name: 'reordered' }).cuts.map(({ id, frames }) => [id, frames]),
    [
      ['b', [0, 16]],
      ['a', [16, 31]]
    ]
  )
})

test('a brief is checked for excluded footage and must stay current through publication', async (t) => {
  const { folder } = await fixture(t)
  await writeFile(path.join(folder, 'speech.json'), JSON.stringify({ segments: [] }))
  const transcript = captureVideoInput(folder, 'speech.json', 'json')
  createVideoTimeline(folder, 'brief-cut', {
    source: 'Source/camera.mp4',
    transcript: transcript.path,
    segments: [{ id: 'selection', src: [0.2, 0.83] }]
  })
  const file = path.join(videoMetadata(folder, 'briefs', true), 'evidence.json')
  const setBrief = (briefRevision, start, end) =>
    writeFile(
      file,
      JSON.stringify({
        format: 1,
        brief: 'evidence',
        briefRevision,
        transcript,
        entries: [{ kind: 'private', cite: [{ start, end }] }]
      })
    )
  const settings = { timeline: 'brief-cut', brief: 'evidence', proofTimes: [] }
  await setBrief(1, 0.3, 0.4)
  await assert.rejects(renderVideo(folder, render('overlap', settings)), /private exclusion/)
  await setBrief(2, 1, 1.2)
  await assert.rejects(
    renderVideo(folder, render('revision-race', settings), {
      onProgress({ progress, total }) {
        if (progress === total - 1) return setBrief(3, 1, 1.25)
      }
    }),
    /brief changed during rendering/
  )
  await assert.rejects(stat(path.join(folder, 'Drafts', 'Video', 'revision-race.mp4')), {
    code: 'ENOENT'
  })
  const good = await renderVideo(folder, render('revision-race', settings))
  assert.equal(good.brief, 'evidence')
  assert.equal(readVideoRenderManifest(folder, { name: 'revision-race' }).briefRevision, 3)
})
