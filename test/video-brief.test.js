import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { z } from 'zod'
import { Store } from '../lib/store.js'
import { readBriefForTimeline, videoBriefTool } from '../lib/video-brief.js'
import { createVideoTimeline, editVideoTimeline } from '../lib/video-timeline.js'
import { directoryLink } from './test-platform.js'

const transcriptPath = 'Work/transcript.json'
const source = 'Source/recording.mp4'
const spoken = (start, text) => {
  const words = text
    .split(' ')
    .map((word, i) => ({ word, start: start + i / 4, end: start + (i + 1) / 4 }))
  return { start, end: words.at(-1).end, text, words }
}
const passage = (start, end, quote) => ({ start, end, quote })

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'storybench-brief-'))
  const store = new Store(root)
  t.after(() => {
    store.close()
    fs.rmSync(root, { force: true, recursive: true })
  })
  const { id: projectId } = await store.create({ name: 'Recording', template: 'walkthrough' })
  const folder = store.projectFolder(projectId)
  const file = path.join(folder, transcriptPath)
  fs.writeFileSync(path.join(folder, source), 'Video identity for timeline fixture')
  fs.writeFileSync(
    file,
    JSON.stringify({
      duration: 22,
      segments: [
        spoken(1, 'Three jars spoiled.'),
        spoken(5, 'Four jars spoiled.'),
        spoken(9, 'My number is 4821.'),
        spoken(13, 'Wait, restart this.'),
        spoken(17, 'We tested ten jars.')
      ]
    })
  )
  let call
  videoBriefTool((name, _description, shape, handler) => {
    assert.equal(name, 'video_brief')
    call = (args) => handler(z.strictObject(shape).parse({ projectId, brief: 'summary', ...args }))
  }, store)
  return { call, file, folder, store }
}

const normalEntries = [
  { kind: 'claim', text: 'Ten jars were tested.', cite: [passage(16.9, 18.2, 'we tested ten jars.')] },
  {
    kind: 'correction',
    text: 'Four jars spoiled.',
    cite: [passage(5, 6, 'Four jars spoiled.')],
    supersedes: [passage(0.9, 1.8, 'Three jars spoiled.')]
  },
  { kind: 'private', reason: 'personal', cite: [passage(8.9, 10.1, '4821.')] },
  { kind: 'avoid', reason: 'false-start', cite: [passage(12.9, 14, 'Wait, restart this.')] }
]

test('shares a brief saved before the timeline across revisions and filters approved evidence', async (t) => {
  const { call, folder, store } = await fixture(t)
  const written = call({ transcript: transcriptPath, change: { entries: normalEntries } })
  assert.deepEqual(written, {
    brief: 'summary',
    briefRevision: 1,
    transcript: transcriptPath,
    stale: false,
    entries: 4
  })
  const first = createVideoTimeline(folder, 'edit', {
    source,
    transcript: transcriptPath,
    segments: [{ src: [16.9, 18.2] }]
  })
  const second = editVideoTimeline(folder, 'edit', {
    baseRevision: 1,
    edits: [{ op: 'update', id: first.segments[0].id, patch: { src: [16.8, 18.3] } }]
  })
  assert.equal(second.revision, 2)
  const one = call({ timeline: 'edit', revision: 1, limit: 1 })
  assert.equal(one.revision, 1)
  assert.equal(one.total, 4)
  assert.equal(one.nextOffset, 1)
  assert.deepEqual(one.items[0].cite, [{ start: 17, end: 18 }])
  const corrected = call({
    timeline: 'edit',
    revision: 2,
    kind: 'correction',
    includeQuotes: true,
    search: 'FOUR'
  })
  assert.equal(corrected.briefRevision, 1)
  assert.equal(corrected.revision, 2)
  assert.deepEqual(corrected.items, [
    {
      kind: 'correction',
      text: 'Four jars spoiled.',
      cite: [{ start: 5, end: 5.75, quote: 'Four jars spoiled.' }],
      supersedes: [{ start: 0.9, end: 1.8 }]
    }
  ])
  const approval = readBriefForTimeline(folder, 'summary', second)
  assert.deepEqual(approval.entries[2], {
    kind: 'private',
    reason: 'personal',
    cite: [{ start: 8.9, end: 10.1 }]
  })
  assert.equal(approval.entries.length, 4)
  for (const raw of ['4821', 'Three jars spoiled', 'Wait, restart this']) {
    assert.equal(call({ search: raw, includeQuotes: true }).total, 0)
    const disk = fs.readFileSync(
      path.join(folder, '.storybench-video', 'briefs', 'summary.json'),
      'utf8'
    )
    assert.equal(`${disk}${JSON.stringify(approval)}`.includes(raw), false)
  }
  const { id: elsewhere } = await store.create({ name: 'Other production', template: 'walkthrough' })
  assert.throws(() => call({ projectId: elsewhere }), /brief not found/)
})

test('rejects invented quotations, private evidence reuse, and public citations overlapping omissions', async (t) => {
  const { call } = await fixture(t)
  const save = (entries) => call({ transcript: transcriptPath, change: { entries } })
  assert.throws(
    () =>
      save([
        {
          kind: 'claim',
          text: 'Seven jars were tested.',
          cite: [passage(16.9, 18.2, 'We tested seven jars.')]
        }
      ]),
    /does not match/
  )
  assert.throws(
    () =>
      save([
        { kind: 'claim', text: 'Ten jars were tested.', cite: [passage(1, 2, 'We tested ten jars.')] }
      ]),
    /does not match/
  )
  assert.throws(
    () =>
      save([
        ...normalEntries,
        {
          kind: 'claim',
          text: 'Use code 4821 in the title.',
          cite: [passage(17, 18, 'We tested ten jars.')]
        }
      ]),
    /repeats restricted evidence/
  )
  assert.throws(
    () =>
      save([
        ...normalEntries,
        {
          kind: 'claim',
          text: 'Show the first number.',
          cite: [passage(9, 10, 'My number')]
        }
      ]),
    /range marked for omission/
  )
  assert.throws(() => call({}), /brief not found/)
})

test('returns no evidence for stale or differently bound transcripts and revalidates explicit replacements', async (t) => {
  const { call, file, folder } = await fixture(t)
  call({ transcript: transcriptPath, change: { entries: normalEntries } })
  const alternate = 'Work/alternate.json'
  fs.copyFileSync(file, path.join(folder, alternate))
  const first = createVideoTimeline(folder, 'edit', {
    source,
    transcript: alternate,
    segments: [{ src: [16, 20] }]
  })
  assert.deepEqual(call({ timeline: 'edit', includeQuotes: true }), {
    brief: 'summary',
    briefRevision: 1,
    transcript: transcriptPath,
    timeline: 'edit',
    revision: first.revision,
    stale: true,
    reason: 'timelineTranscriptMismatch',
    items: [],
    total: 0
  })
  fs.appendFileSync(file, ' ')
  assert.equal(call({ includeQuotes: true }).reason, 'transcriptChanged')
  assert.deepEqual(call({ includeQuotes: true }).items, [])
  assert.throws(
    () => call({ transcript: transcriptPath, change: { entries: normalEntries } }),
    /Read brief revision 1/
  )
  const saved = call({ transcript: transcriptPath, change: { baseRevision: 1, entries: normalEntries } })
  assert.equal(saved.briefRevision, 2)
  assert.equal(call({}).stale, false)
  fs.unlinkSync(file)
  assert.equal(call({}).reason, 'transcriptUnavailable')
})

test('older transcripts supply segment timing and refuse an ambiguous quote', async (t) => {
  const { call, file } = await fixture(t)
  fs.writeFileSync(file, JSON.stringify([{ start: 3, end: 6, text: 'Half, then half again.' }]))
  assert.throws(
    () =>
      call({
        transcript: transcriptPath,
        change: {
          entries: [
            {
              kind: 'claim',
              text: 'Halve it.',
              cite: [passage(3, 6, 'half')]
            }
          ]
        }
      }),
    /quote repeats/
  )
  call({
    transcript: transcriptPath,
    change: {
      entries: [
        {
          kind: 'claim',
          text: 'Halve it twice.',
          cite: [passage(3, 6, 'half again')]
        }
      ]
    }
  })
  assert.deepEqual(call({ includeQuotes: true }).items[0].cite, [
    { start: 3, end: 6, quote: 'half again' }
  ])
})

test('rejects project path traversal and linked brief storage', async (t) => {
  const { call, folder } = await fixture(t)
  assert.throws(
    () => call({ transcript: '../outside.json', change: { entries: normalEntries } }),
    /portable/
  )
  fs.mkdirSync(path.join(folder, '.storybench-video'))
  fs.symlinkSync(
    path.join(folder, 'Work'),
    path.join(folder, '.storybench-video', 'briefs'),
    directoryLink
  )
  assert.throws(
    () => call({ transcript: transcriptPath, change: { entries: normalEntries } }),
    /Expected a real directory/
  )
  assert.equal(fs.existsSync(path.join(folder, 'Work', 'summary.json')), false)
})
