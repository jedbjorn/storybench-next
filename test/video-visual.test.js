import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createMcp } from '../lib/mcp.js'
import { runtimeEnv } from '../lib/platform.js'
import { Store } from '../lib/store.js'
import { editVideoTimeline, createVideoTimeline, loadVideoTimeline } from '../lib/video-timeline.js'
import { validateVideoTimeline } from '../lib/video-tools.js'
import { readVideoRenderManifest, renderVideo, verifyVideoRender } from '../lib/video-render.js'

const exec = promisify(execFile)
const ff = (args, options) =>
  exec('ffmpeg', ['-v', 'error', '-nostdin', ...args], {
    env: runtimeEnv(),
    timeout: 20000,
    ...options
  })
const sources = ['Source/red.mp4', 'Source/blue.mp4']
const canvas = { width: 96, height: 64, fps: 25 }
const shots = [
  { sourceIndex: 0, src: [0.2, 0.8] },
  { sourceIndex: 1, src: [0.2, 0.8] }
]

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'storybench-visual-'))
  const store = new Store(root)
  let server, client
  t.after(async () => {
    await client?.close()
    await server?.close()
    store.close()
    await rm(root, { force: true, recursive: true })
  })
  const { id } = await store.create({ name: 'Visual-only sample', template: 'walkthrough' })
  const folder = store.projectFolder(id)
  const record = (relative, color, size, duration, audio) =>
    ff([
      '-f',
      'lavfi',
      '-i',
      `color=${color}:s=${size}:d=${duration}:r=25`,
      ...(audio
        ? [
            '-f',
            'lavfi',
            '-i',
            `sine=frequency=600:sample_rate=48000:duration=${duration}`,
            '-c:a',
            'aac'
          ]
        : ['-an']),
      '-threads',
      '2',
      '-c:v',
      'libx264',
      path.join(folder, relative)
    ])
  await Promise.all([
    record(sources[0], 'red', '64x64', 2, false),
    record(sources[1], 'blue', '96x48', 1, true)
  ])
  server = createMcp(store.root, id)
  client = new Client({ name: 'visual-timeline-test', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  await client.connect(b)
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: { projectId: id, ...args } })
    if (result.isError) throw Error(result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  const pixel = async (relative, seconds) => {
    const { stdout } = await ff(
      [
        '-ss',
        String(seconds),
        '-i',
        path.join(folder, relative),
        '-frames:v',
        '1',
        '-pix_fmt',
        'rgb24',
        '-f',
        'rawvideo',
        '-'
      ],
      { encoding: 'buffer' }
    )
    const start = (32 * canvas.width + 48) * 3
    return [...stdout.subarray(start, start + 3)]
  }
  return { folder, call, pixel }
}

function expectRed(pixel) {
  assert.ok(pixel[0] > 220 && pixel[1] < 30 && pixel[2] < 30, String(pixel))
}

function expectBlue(pixel) {
  assert.ok(pixel[2] > 220 && pixel[0] < 30 && pixel[1] < 30, String(pixel))
}

test('a visual rough cut decodes distinct source pictures and silent audio, then revises with cache reuse', async (t) => {
  const { folder, call, pixel } = await fixture(t)
  const base = await call('video_rough_cut', { name: 'first-cut', sources, shots, ...canvas })
  assert(base.registered)
  assert.equal(base.peakDb, -96, 'The blue source has an audible tone, which must be muted.')
  assert.equal(base.media.frames, 30)
  assert.deepEqual(base.reuse, { encoded: 2, reused: 0, total: 2 })
  expectRed(await pixel(base.path, 0.25))
  expectBlue(await pixel(base.path, 0.85))

  const initial = loadVideoTimeline(folder, 'first-cut', 1)
  assert.deepEqual(
    initial.sources.map(({ path }) => path),
    sources
  )
  assert.deepEqual(initial.source, initial.sources[0])
  const initialManifest = readVideoRenderManifest(folder, { name: 'first-cut' })
  assert.deepEqual(initialManifest.sources, initial.sources)
  assert.equal(initialManifest.settings.audio, 'mute')
  assert.equal(initialManifest.audio, 'silence')
  assert.deepEqual(
    initialManifest.cuts.map(({ sourceIndex, mute }) => [sourceIndex, mute]),
    [
      [0, true],
      [1, true]
    ]
  )
  const validation = await call('video_validate_timeline', { timeline: 'first-cut' })
  assert.deepEqual(validation.sourceDurations, [2, 1])
  assert.equal(validation.audioRequired, false)
  assert.equal(validation.audioAnalysis, null)
  await assert.rejects(call('video_audio_analysis', { timeline: 'first-cut' }), /visual-only/)

  const revised = await call('video_revision', {
    from: 'first-cut',
    name: 'second-cut',
    patches: [
      { id: 's2', after: null },
      { id: 's1', src: [0.24, 0.8] }
    ]
  })
  assert.equal(revised.revision, 2)
  assert.equal(revised.peakDb, -96)
  assert.equal(revised.media.frames, 29)
  assert.deepEqual(revised.reuse, { encoded: 1, reused: 1, total: 2 })
  assert.equal(revised.diff.reusedSourceRanges, 1)
  expectBlue(await pixel(revised.path, 0.25))
  expectRed(await pixel(revised.path, 0.85))
  const rows = await call('video_revision', { from: 'second-cut' })
  assert.deepEqual(rows.sources, sources)
  assert.deepEqual(
    rows.items.map(({ sourceIndex }) => sourceIndex),
    [1, 0]
  )
  assert.equal(
    (await verifyVideoRender(folder, { name: 'second-cut' })).sha256,
    readVideoRenderManifest(folder, { name: 'second-cut' }).sha256
  )
  const tooLate = await call('video_revision', {
    from: 'second-cut',
    name: 'outside',
    patches: [{ id: 's2', src: [0.25, 1.4] }]
  })
  assert.equal(tooLate.rendered, false)
  assert.equal(tooLate.validation.items[0].sourceIndex, 1)
  assert.equal(loadVideoTimeline(folder, 'first-cut').revision, 2)
})

test('visual bindings, per-source geometry and inherited masks fail closed', async (t) => {
  const { folder, call } = await fixture(t)
  assert.throws(
    () =>
      createVideoTimeline(folder, 'outside', { sources: [sources[0], '../other.mp4'], segments: shots }),
    /relative path/
  )
  assert.throws(
    () => createVideoTimeline(folder, 'mixed', { source: sources[0], sources, segments: shots }),
    /one source/
  )
  assert.throws(
    () => createVideoTimeline(folder, 'missing-index', { sources, segments: [{ src: [0, 1] }] }),
    /valid source index/
  )
  assert.throws(
    () =>
      createVideoTimeline(folder, 'unbound-index', {
        sources,
        segments: [{ src: [0, 1], sourceIndex: 2 }]
      }),
    /valid source index/
  )
  assert.throws(
    () => createVideoTimeline(folder, 'nonvisual-index', { source: sources[0], segments: [shots[0]] }),
    /valid source index/
  )
  const timeline = createVideoTimeline(folder, 'masked', {
    sources,
    segments: shots.map((shot, i) => ({ id: 'shot' + i, ...shot }))
  })
  assert.throws(
    () => editVideoTimeline(folder, 'masked', { baseRevision: 1, source: sources[0] }),
    /immutable/
  )
  const render = { timeline: 'masked', revision: 1, ...canvas, proofTimes: [] }
  await assert.rejects(
    renderVideo(folder, { ...render, name: 'audible', audio: 'source' }),
    /muted audio/
  )
  const mask = { x: 70, y: 10, width: 12, height: 10 }
  await assert.rejects(
    renderVideo(folder, {
      ...render,
      name: 'bad-geometry',
      layouts: [{ segment: 'shot0', masks: [mask] }]
    }),
    /exceeds the oriented source/
  )
  const masked = await renderVideo(folder, {
    ...render,
    name: 'masked-cut',
    layouts: [{ segment: 'shot1', masks: [mask] }]
  })
  const narrower = await call('video_revision', {
    from: 'masked-cut',
    name: 'unextended',
    patches: [{ id: 'shot1', src: [0.24, 0.8], after: null }]
  })
  assert.equal(narrower.rendered, true, 'An identical source range on another source is not masked.')
  const changed = await call('video_revision', {
    from: 'unextended',
    name: 'extended-mask',
    patches: [{ id: 'shot1', src: [0.15, 0.8] }]
  }).then(
    () => null,
    (error) => error
  )
  assert.match(changed?.message ?? '', /Specify masks explicitly/)
  assert.equal(
    loadVideoTimeline(folder, 'masked').revision,
    2,
    'The rejected protected trim is not committed.'
  )

  const location = path.join(folder, masked.manifest)
  const original = await readFile(location)
  const wrong = JSON.parse(original)
  wrong.cuts[0].sourceIndex = 1
  await writeFile(location, JSON.stringify(wrong))
  assert.throws(
    () => readVideoRenderManifest(folder, { name: 'masked-cut' }),
    /inconsistent settings or timing/
  )
  await writeFile(location, original)
  await appendFile(path.join(folder, timeline.sources[1].path), 'changed recording')
  await assert.rejects(verifyVideoRender(folder, { name: 'masked-cut' }), /Video input changed/)
  await assert.rejects(call('video_revision', { from: 'unextended' }), /Video input changed/)
})

test('an audio-less single source works without a transcript and blocks speech validation with one', async (t) => {
  const { call, folder } = await fixture(t)
  const base = await call('video_rough_cut', {
    name: 'silent',
    source: sources[0],
    ranges: [[0.2, 0.8]],
    ...canvas
  })
  assert(base.rendered && base.registered)
  assert.equal(base.peakDb, -96)
  const revised = await call('video_revision', {
    from: 'silent',
    name: 'silent-trim',
    patches: [{ id: 's1', src: [0.2, 0.68] }]
  })
  assert(revised.rendered)
  assert.equal(revised.media.frames, 12)

  const transcript = 'Work/transcript.json'
  await writeFile(path.join(folder, transcript), JSON.stringify({ duration: 2, segments: [] }))
  const voice = await call('video_rough_cut', {
    name: 'needs-audio',
    source: sources[0],
    transcript,
    ranges: [[0.2, 0.8]],
    ...canvas
  })
  assert.equal(voice.rendered, false)
  assert.equal(voice.validation.audioRequired, true)
  assert.equal(voice.validation.audioAnalysis, null)

  const invalid = createVideoTimeline(folder, 'bad-bounds', {
    sources,
    segments: [{ sourceIndex: 1, src: [1.1, 1.8] }]
  })
  assert.equal((await validateVideoTimeline(folder, invalid)).boundsValid, false)
  await assert.rejects(
    renderVideo(folder, { timeline: 'bad-bounds', revision: 1, name: 'overruns', ...canvas }),
    /Cut ends beyond the source video/
  )
})
