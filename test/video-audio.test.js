import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createMcp } from '../lib/mcp.js'
import { runtimeEnv } from '../lib/platform.js'
import { Store } from '../lib/store.js'
import { loadVideoSignal, queryVideoAudio } from '../lib/video-audio.js'
import { captureVideoInput } from '../lib/video-input.js'

const exec = promisify(execFile)
const ff = (...args) =>
  exec('ffmpeg', ['-v', 'error', '-nostdin', ...args], { env: runtimeEnv(), timeout: 30000 })

test('scoped edit tools measure PCM, reuse analysis, and report actionable word and media cut issues', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'storybench-audio-'))
  const store = new Store(root)
  t.after(() => {
    store.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const project = await store.create({ name: 'Audio evidence', template: 'walkthrough' })
  const other = await store.create({ name: 'Other project', template: 'walkthrough' })
  const folder = store.projectFolder(project.id)
  const pcm = Buffer.alloc(4 * 16000 * 2)
  for (let i = 0; i < pcm.length / 2; i++) {
    const time = i / 16000
    if (time < 1 || (time >= 2 && time < 3))
      pcm.writeInt16LE(Math.round(10000 * Math.sin(2 * Math.PI * 440 * time)), 2 * i)
  }
  const temp = path.join(root, 'input.pcm')
  fs.writeFileSync(temp, pcm)
  const wave = path.join(folder, 'Work', 'audio.wav')
  await ff('-f', 's16le', '-ar', '16000', '-ac', '1', '-i', temp, wave)
  await ff(
    '-f',
    'lavfi',
    '-i',
    'testsrc2=s=64x64:r=25:d=4',
    '-i',
    wave,
    '-c:v',
    'libx264',
    '-threads',
    '2',
    '-c:a',
    'aac',
    path.join(folder, 'Source', 'recording.mp4')
  )
  const words = path.join(folder, 'Work', 'words.json')
  fs.writeFileSync(
    words,
    JSON.stringify({
      duration: 4,
      segments: [
        { start: 0.3, end: 0.9, text: 'opening', words: [{ word: 'opening', start: 0.3, end: 0.9 }] },
        { start: 2.2, end: 2.6, text: 'result', words: [{ word: 'result', start: 2.2, end: 2.6 }] }
      ]
    })
  )

  const server = createMcp(root, project.id)
  const client = new Client({ name: 'video-test', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  await client.connect(b)
  t.after(() => Promise.all([client.close(), server.close()]))
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: { projectId: project.id, ...args } })
    if (result.isError) throw Error(result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  const timeline = 'demo'
  const first = await call('video_timeline', {
    timeline,
    change: {
      op: 'create',
      source: 'Source/recording.mp4',
      audio: 'Work/audio.wav',
      transcript: 'Work/words.json',
      segments: [
        { src: [0.6, 1.5], headline: 'Opening' },
        { src: [2.4, 4.1], headline: 'Result' }
      ]
    }
  })
  await assert.rejects(
    call('video_timeline', { timeline, projectId: other.id }),
    /bound to one production/
  )
  fs.writeFileSync(path.join(folder, 'Work', 'prior.json'), JSON.stringify(first.items))
  const hits = await call('video_transcript', { timeline, search: 'result', plan: 'Work/prior.json' })
  assert.deepEqual(
    hits.priorRanges.items,
    first.items.map((row) => row.src)
  )
  assert.deepEqual(hits.items, [{ start: 2.2, end: 2.6, text: 'result' }])
  const waveform = await call('video_audio_analysis', { timeline, targets: [0.8, 1.6], radius: 0.6 })
  assert.equal(waveform.reused, false)
  assert.deepEqual(waveform.items, [
    { start: 1, end: 2 },
    { start: 3, end: 4 }
  ])
  assert.ok(waveform.cuts[0].energy.rmsDb > -15)
  assert.equal(waveform.cuts[0].word.word, 'opening')
  assert.ok(waveform.cuts[0].suggested.time > 1)
  assert.deepEqual(waveform.cuts[1].energy, { rmsDb: -96, peakDb: -96 })
  assert.equal(waveform.cuts[1].suggested.shift, 0)
  const issues = await call('video_validate_timeline', { timeline })
  assert.equal(issues.boundsValid, false)
  assert.equal(issues.audioAnalysis.reused, true)
  assert.equal(issues.items[0].code, 'outsideSource')
  assert.equal(issues.boundaries.insideWord, 2)
  assert.equal(issues.boundaries.quiet, 1)
  const [opening, result] = first.items
  const change = await call('video_timeline', {
    timeline,
    change: {
      op: 'edit',
      baseRevision: 1,
      edits: [
        { op: 'update', id: opening.id, patch: { src: [1.1, 1.5] } },
        { op: 'update', id: result.id, patch: { src: [2.1, 4] } }
      ]
    }
  })
  assert.equal(change.revision, 2)
  const checked = await call('video_validate_timeline', { timeline })
  assert.equal(checked.boundsValid, true)
  assert.equal(checked.audioAnalysis.reused, true)
  assert.equal(checked.boundaries.insideWord, 0)
  assert.equal(checked.boundaries.activeAudio, 1)
  assert.equal(checked.boundaries.endpoint, 1)
  const old = await call('video_validate_timeline', { timeline, revision: 1 })
  assert.equal(old.boundsValid, false)
  const plan = [{ src: [0, 1.3] }, { duration: 2 }, { src: [1.3, 4] }]
  fs.writeFileSync(path.join(folder, 'Work', 'mixed.json'), JSON.stringify(plan))
  const mixed = await call('video_timeline', {
    timeline: 'mixed',
    change: { op: 'create', source: first.source, audio: first.audio, plan: 'Work/mixed.json' }
  })
  assert.equal(mixed.duration, 6)
  assert.equal(mixed.pictureInserts, 1)
  const prior = await call('video_transcript', { timeline, plan: 'Work/mixed.json' })
  assert.deepEqual(prior.priorRanges.items, [[0, 1.3], { duration: 2 }, [1.3, 4]])
  const validation = await call('video_validate_timeline', { timeline: 'mixed' })
  assert.equal(validation.boundaries.continuous, 0)
  assert.equal(validation.boundaries.quiet, 2)
  assert.equal(validation.pictureInserts, 1)
  assert.equal(
    (await store.get(project.id)).files.some(({ path }) => path.includes('.storybench-video')),
    false
  )

  // A separate module instance starts with an empty memory cache.
  const fresh = await import('../lib/video-audio.js?disk-cache')
  const captured = captureVideoInput(folder, 'Work/audio.wav', 'audio')
  assert.equal((await fresh.loadVideoSignal(folder, captured)).reused, true)

  const quickOptions = {
    source: 'Source/recording.mp4',
    transcript: 'Work/words.json',
    width: 64,
    height: 64,
    fps: 25
  }
  const rough = await call('video_rough_cut', {
    ...quickOptions,
    name: 'quick',
    ranges: [
      [0, 1.4],
      [1.8, 3.2]
    ]
  })
  assert.equal(rough.rendered, true)
  assert.equal(rough.registered, true)
  assert.equal(rough.media.frames, 70)
  assert.equal(rough.path, 'Drafts/Video/quick.mp4')
  assert.equal(
    (await store.get(project.id)).files.find(({ id }) => id === rough.fileId)?.path,
    rough.path
  )
  const stopped = await call('video_rough_cut', {
    ...quickOptions,
    name: 'suspect',
    ranges: [[0.6, 1.4]]
  })
  assert.equal(stopped.rendered, false)
  assert.equal(stopped.validation.boundaries.insideWord, 1)
  assert.equal(fs.existsSync(path.join(folder, 'Drafts', 'Video', 'suspect.mp4')), false)

  fs.appendFileSync(wave, 'changed')
  await assert.rejects(call('video_validate_timeline', { timeline }), /Video input changed/)
})

test('audio analysis constrains FFmpeg to media input and rejects a disguised playlist', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'storybench-audio-format-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  fs.writeFileSync(path.join(root, 'fake.wav'), 'ffconcat version 1.0\nfile anything.wav\n')
  await assert.rejects(
    loadVideoSignal(root, captureVideoInput(root, 'fake.wav', 'audio')),
    /could not read local media/
  )
  assert.throws(() => queryVideoAudio({ duration: 1 }, null, { start: 2 }), /has no duration/)
})

test('opposite stereo phases still register active audio at a cut', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'storybench-audio-phase-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const wave = path.join(root, 'stereo.wav')
  await ff('-f', 'lavfi', '-i', 'aevalsrc=0.25*sin(2*PI*440*t)|-0.25*sin(2*PI*440*t):s=16000:d=1', wave)
  const { signal } = await loadVideoSignal(root, captureVideoInput(root, 'stereo.wav', 'audio'))
  const report = queryVideoAudio(signal, null, { targets: [0.5] })
  assert.equal(report.total, 0)
  assert.ok(report.cuts[0].energy.rmsDb > -16)
  assert.equal(report.cuts[0].suggested, null)
})
