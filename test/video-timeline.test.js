import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { captureVideoInput } from '../lib/video-input.js'
import {
  createVideoTimeline,
  editVideoTimeline,
  loadVideoTimeline,
  videoTimelineDiff
} from '../lib/video-timeline.js'
import { queryVideoTranscript } from '../lib/video-transcript.js'

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'storybench-timeline-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.mkdirSync(path.join(dir, 'Source'))
  fs.mkdirSync(path.join(dir, 'Work'))
  fs.writeFileSync(path.join(dir, 'Source', 'recording.mp4'), 'source fixture')
  return dir
}

test('imports an edit plan, keeps stable segment IDs and prior revisions, and reports which ranges can be reused', (t) => {
  const dir = fixture(t)
  const plan = [
    {
      section: 'Opening',
      src: [2, 4],
      visual: 'Wide',
      headline: 'Original opening',
      detail: 'Keep speaker'
    },
    { section: 'Context', src: [6, 8], visual: 'Crop' },
    { section: 'Result', src: [11, 12] },
    { section: 'Credits', src: [14, 16] }
  ]
  const planFile = path.join(dir, 'Work', 'plan.json')
  fs.writeFileSync(planFile, JSON.stringify(plan))
  const first = createVideoTimeline(dir, 'long-cut', {
    source: 'Source/recording.mp4',
    plan: 'Work/plan.json'
  })
  const [opening, context, result, credits] = first.segments
  const second = editVideoTimeline(dir, 'long-cut', {
    baseRevision: 1,
    edits: [
      { op: 'update', id: opening.id, patch: { headline: 'New opening', detail: null } },
      { op: 'update', id: result.id, patch: { src: [10.5, 12] } },
      { op: 'remove', id: context.id },
      { op: 'move', id: credits.id, after: opening.id },
      { op: 'insert', after: null, segment: { src: [1, 2], section: 'Cold open' } }
    ]
  })
  assert.equal(second.revision, 2)
  assert.deepEqual(
    second.segments.slice(1).map(({ id }) => id),
    [opening.id, credits.id, result.id]
  )
  assert.equal(second.segments[1].detail, undefined)
  assert.deepEqual(loadVideoTimeline(dir, 'long-cut'), second)
  assert.deepEqual(loadVideoTimeline(dir, 'long-cut', 1), first)
  assert.deepEqual(JSON.parse(fs.readFileSync(planFile, 'utf8')), plan)
  const diff = videoTimelineDiff(first, second)
  assert.deepEqual(diff.counts, { added: 1, removed: 1, updated: 2, moved: 2, reusedSourceRanges: 2 })
  assert.equal(
    diff.changes.find(({ id, fields }) => id === opening.id && fields).fields.includes('headline'),
    true
  )
  assert.equal(editVideoTimeline(dir, 'long-cut', { baseRevision: 2, edits: [] }).revision, 2)
  assert.throws(() => editVideoTimeline(dir, 'long-cut', { baseRevision: 1 }), /changed.*revision 2/)
  assert.throws(
    () =>
      editVideoTimeline(dir, 'long-cut', {
        baseRevision: 2,
        edits: [
          { op: 'remove', id: opening.id },
          { op: 'remove', id: 'unknown' }
        ]
      }),
    /Segment ID not found/
  )
  assert.deepEqual(loadVideoTimeline(dir, 'long-cut'), second)
})

test('rejects unsafe and changed inputs and allows an explicit binding to the new source', (t) => {
  const dir = fixture(t)
  const sections = { segments: [{ src: [0, 1] }] }
  assert.throws(
    () => createVideoTimeline(dir, 'traversal', { source: '../outside.mp4', ...sections }),
    /portable/
  )
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(dir, 'Source'), path.join(dir, 'Alias'))
    assert.throws(
      () => createVideoTimeline(dir, 'alias', { source: 'Alias/recording.mp4', ...sections }),
      /symbolic link/
    )
  }
  const first = createVideoTimeline(dir, 'new-cut', { source: 'Source/recording.mp4', ...sections })
  fs.appendFileSync(path.join(dir, 'Source', 'recording.mp4'), ' changed')
  assert.throws(() => editVideoTimeline(dir, 'new-cut', { baseRevision: 1 }), /Video input changed/)
  const second = editVideoTimeline(dir, 'new-cut', { baseRevision: 1, source: 'Source/recording.mp4' })
  assert.equal(second.segments[0].id, first.segments[0].id)
  assert.equal(second.revision, 2)
  assert.deepEqual(videoTimelineDiff(first, second).inputs, ['source'])
  assert.equal(videoTimelineDiff(first, second).counts.reusedSourceRanges, 0)
  assert.deepEqual(loadVideoTimeline(dir, 'new-cut', 1), first)
})

test('reads only requested transcript windows and finds phrases across Whisper segment boundaries', (t) => {
  const dir = fixture(t)
  const file = path.join(dir, 'Work', 'transcript.json')
  fs.writeFileSync(
    file,
    JSON.stringify({
      audio: 'C:\\private\\wrong.wav',
      duration: 5,
      segments: [
        {
          start: 0.4,
          end: 1.2,
          text: 'Keep this',
          words: [
            { word: 'Keep', start: 0.4, end: 0.8 },
            { word: 'this', start: 0.9, end: 1.2, p: 0.95 }
          ]
        },
        {
          start: 1.3,
          end: 2.1,
          text: 'Part, please',
          words: [
            { word: 'Part,', start: 1.3, end: 1.5 },
            { word: 'please', start: 1.6, end: 2.1 }
          ]
        }
      ]
    })
  )
  const input = captureVideoInput(dir, 'Work/transcript.json', 'json')
  const words = queryVideoTranscript(dir, input, { start: 0.8, end: 1.6, view: 'words', limit: 2 })
  assert.deepEqual(
    words.items.map(({ word }) => word),
    ['Keep', 'this']
  )
  assert.equal(words.total, 4)
  assert.equal(words.nextOffset, 2)
  const matches = queryVideoTranscript(dir, input, { search: 'THIS part' })
  assert.deepEqual(matches.items, [{ start: 0.9, end: 1.5, text: 'this Part,' }])
  fs.appendFileSync(file, ' ')
  assert.throws(() => queryVideoTranscript(dir, input), /Video input changed/)
})

test('revises interleaved inserts without losing order or treating them as source footage', (t) => {
  const dir = fixture(t)
  const plan = Array.from({ length: 83 }, (_, i) => ({
    ...(i % 2 && i < 78 ? { duration: 1.5 } : { src: [i, i + 1] }),
    section: 'Chapter',
    headline: 'Heading ' + i,
    visual: 'Illustration',
    detail: 'Note'
  }))
  fs.writeFileSync(path.join(dir, 'Work', 'mixed.json'), JSON.stringify(plan))
  const source = 'Source/recording.mp4'
  const first = createVideoTimeline(dir, 'mixed', { source, plan: 'Work/mixed.json' })
  assert.deepEqual(
    first.segments.map(({ id, ...rest }) => rest),
    plan
  )
  const id = first.segments[1].id
  const next = editVideoTimeline(dir, 'mixed', {
    baseRevision: 1,
    edits: [
      { op: 'update', id, patch: { duration: 2 } },
      { op: 'update', id: first.segments[3].id, patch: { src: [3, 4] } }
    ]
  })
  assert.equal(next.segments[3].duration, undefined)
  const diff = videoTimelineDiff(first, next)
  assert.equal(diff.counts.updated, 2)
  assert.equal(diff.counts.reusedSourceRanges, 44)
  assert.deepEqual(diff.changes[0], { id, fields: ['duration'], from: 1.5, to: 2 })
  assert.deepEqual(loadVideoTimeline(dir, 'mixed', 1), first)
  for (const entry of [{}, { duration: 0 }, { duration: 2, src: [3, 4] }]) {
    assert.throws(() => createVideoTimeline(dir, 'invalid', { source, segments: [entry] }))
  }
})
