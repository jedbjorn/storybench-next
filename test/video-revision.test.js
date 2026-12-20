import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, readFileSync, rmSync, appendFileSync } from 'node:fs'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createMcp } from '../lib/mcp.js'
import { Store } from '../lib/store.js'
import { fixture, inputs, score } from './video-fixture.js'
import { loadVideoTimeline } from '../lib/video-timeline.js'
import { focusRows, outputMap, affectedSegments, reviseVideo } from '../lib/video-revision.js'
import { finishStage, planIteration } from '../lib/video-workflow.js'

test('output focus honors half-open frame boundaries, repeats, inserts and removals', () => {
  const a = { id: 'a', src: [6, 6.52] },
    b = { id: 'b', duration: 0.51 },
    c = { id: 'c', src: [6, 6.52] }
  const before = { segments: [a, b, c] }
  const rows = outputMap(before, 25)
  assert.deepEqual(rows[1].output, [0.52, 1.04])
  assert.deepEqual(
    focusRows(rows, { start: 0.52, end: 1.04 }).map((x) => x.id),
    ['b']
  )
  assert.deepEqual(
    focusRows(rows, { start: 1.04 }).map((x) => x.id),
    ['c']
  )
  assert.throws(() => focusRows(rows, { start: 4 }), /outside/)
  assert.throws(() => focusRows(rows, { segmentIds: ['missing'] }), /Unknown/)
  assert.deepEqual(affectedSegments(before, { segments: [a, c] }), ['a', 'c'])
})

test('reuse a grounded brief across revisions, reject unsafe edits before commit and inspect actual frames', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'sb-revision-'))
  const store = new Store(root)
  const project = await store.create({ name: 'Trial', template: 'blank' })
  const projectId = project.id
  const folder = store.projectFolder(projectId)
  const server = createMcp(root, projectId)
  const client = new Client({ name: 'revision-test', version: '1' })
  t.after(async () => {
    await client.close()
    await server.close()
    store.close()
    rmSync(root, { recursive: true, force: true })
  })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  await client.connect(b)
  const invoke = async (name, args) => {
    const result = await client.callTool({ name, arguments: { projectId, ...args } })
    if (result.isError) throw Error(result.content[0].text)
    return { data: JSON.parse(result.content[0].text), images: result.content.slice(1) }
  }
  fixture(folder)
  const before = inputs(folder)
  const transcript = 'Source/transcript.json',
    source = 'Source/test.mp4',
    brief = 'story'
  const { segments } = JSON.parse(readFileSync(join(folder, transcript)))
  const cite = (i) => [{ start: segments[i].start, end: segments[i].end, quote: segments[i].text }]
  const entries = [
    { kind: 'claim', text: 'Question', cite: cite(1) },
    { kind: 'correction', text: 'Four spoiled berries', cite: cite(17), supersedes: cite(8) },
    { kind: 'private', cite: cite(7) },
    { kind: 'avoid', cite: cite(10) }
  ]
  await invoke('video_brief', { transcript, brief, change: { entries } })
  const ranges = [1, 4, 17, 9, 11].map((i) => [5 * i + 0.4, 5 * i + 4.4])
  ranges[0][0] = 5
  const { data: original } = await invoke('video_rough_cut', {
    source,
    transcript,
    brief,
    name: 'before',
    ranges,
    width: 320,
    height: 180,
    fps: 25
  })
  assert.equal(original.rendered, true)
  const file = join(folder, original.path)
  const copy = readFileSync(file)
  const from = 'before'
  await store.deliverable(projectId, original.fileId, { format: 'short' })
  const { notes } = await store.update(projectId, {
    notes: [{ fileId: original.fileId, text: 'Tighten', time: 4.4 }]
  })
  const { data: focus } = await invoke('video_revision', { from, start: 4.4 })
  assert.equal(focus.items.length, 1)
  assert.deepEqual(focus.items[0].feedback, [notes[0].id])
  assert.equal(focus.items[0].id, 's2')
  assert.equal(focus.items[0].previous, 's1')
  const plan = await planIteration(
    folder,
    await store.get(projectId),
    { from, scope: 'fix', name: 'after', request: 'Tighten' },
    null
  )
  assert.deepEqual(plan.roles, ['bulk', 'review'])
  for (const [index, code] of [
    [7, 'private'],
    [8, 'correction'],
    [10, 'avoid']
  ]) {
    await assert.rejects(
      invoke('video_revision', {
        from,
        name: 'blocked',
        patches: [{ id: 's3', src: [index * 5 + 0.4, index * 5 + 4.4] }]
      }),
      new RegExp(code + ' exclusion')
    )
  }
  const { data: flagged } = await invoke('video_revision', {
    from,
    name: 'blocked',
    patches: [{ id: 's1', src: [5.75, 9.4] }]
  })
  assert.equal(flagged.rendered, false)
  const fileById = async (id) => (await store.get(projectId)).files.find((f) => f.id === id)
  assert.equal((await fileById(original.fileId)).retired, false)
  assert.equal(loadVideoTimeline(folder, 'before').revision, 1)
  const args = { from, name: 'after', patches: [{ id: 's1', src: [5.4, 9.4] }] }
  const { data: revised } = await invoke('video_revision', args)
  assert.equal(revised.registered, true)
  assert.equal((await fileById(original.fileId)).retired, true)
  assert.equal((await fileById(revised.fileId)).previousId, original.fileId)
  assert.equal((await fileById(revised.fileId)).format, 'short')
  const { data: inspected } = await invoke('video_revision', { from: 'after' })
  assert.equal(inspected.openNotes, 1)
  assert.ok(inspected.items.every((row) => !row.feedback))
  assert.equal(revised.briefRevision, 1)
  assert.deepEqual(revised.reuse, { reused: 4, encoded: 1, total: 5 })
  assert.deepEqual(revised.reviewIds, ['s1', 's2'])
  assert.equal(score(folder, before, 'after').pass, true)
  assert.deepEqual(readFileSync(file), copy)
  await assert.rejects(invoke('video_revision', { ...args, name: 'lost' }), /Timeline changed/)
  await assert.rejects(invoke('video_review', { name: 'after', projectId: 'other' }), /bound to one/)
  const { data: review, images } = await invoke('video_review', { name: 'after', times: [0, 4, 9] })
  assert.equal(review.media.duration, 20)
  assert.equal(review.audio.levels.checked, 5)
  assert.ok(
    review.audio.levels.maxAbsRmsDeltaDb < 0.5,
    'mono narration keeps its original per-channel level'
  )
  assert.equal(review.comparison.unchanged, 4)
  assert.deepEqual(review.comparison.examples, [
    { id: 's1', was: [5, 9.4], now: [5.4, 9.4], output: [0, 4] }
  ])
  assert.equal(review.exclusionWindowsChecked, 3)
  assert.equal(review.joins.count, 6)
  assert.deepEqual(review.joins.samples[0].quiet, [0, 0.2])
  const targeted = await invoke('video_review', { name: 'after' })
  assert.deepEqual(
    targeted.data.samples.map((x) => x.time),
    [0, 3.96, 4]
  )
  assert.deepEqual(
    review.samples.map((x) => x.id),
    ['s1', 's2', 's3']
  )
  assert.equal(review.uncitedInCut, 0)
  assert.equal(review.claims.items.length, 2)
  assert.ok(!JSON.stringify(review).includes(segments[7].text))
  assert.equal(images.length, 3)
  for (const image of images)
    assert.equal(Buffer.from(image.data, 'base64').subarray(1, 4).toString(), 'PNG')
  const move = {
    from: 'after',
    name: 'moved',
    scope: 'fix',
    request: 'Move s4 to the front, same timing.'
  }
  const release = await store.release(projectId, revised.fileId)
  await store.deliverable(projectId, release.id, { consumed: true })
  await assert.rejects(planIteration(folder, await store.get(projectId), move), /active or staged/)
  await store.deliverable(projectId, release.id, { consumed: false })
  const movePlan = await planIteration(folder, await store.get(projectId), move)
  assert.deepEqual(movePlan.roles, ['bulk', 'review'])
  const moved = await reviseVideo(
    store,
    { projectId, from: move.from, name: move.name, patches: [{ id: 's4', after: null }] },
    {},
    'bulk'
  )
  assert.equal((await fileById(moved.fileId)).previousId, undefined)
  await finishStage(
    movePlan,
    { project: projectId, info: { role: 'bulk', report: 'Done' } },
    store,
    folder
  )
  assert.equal((await fileById(revised.fileId)).retired, true)
  assert.equal((await fileById(moved.fileId)).previousId, revised.fileId)
  assert.equal((await fileById(moved.fileId)).format, 'short')
  await assert.rejects(
    planIteration(folder, await store.get(projectId), { ...move, name: 'branch' }),
    /already replaced by moved\.mp4/
  )
  await store.deliverable(projectId, release.id, { retired: true })
  assert.equal((await fileById(revised.fileId)).retired, true)
  assert.deepEqual((await store.get(projectId)).notes, [
    { ...notes[0], fileId: moved.fileId, fromFileId: original.fileId }
  ])
  assert.deepEqual(moved.reuse, { reused: 5, encoded: 0, total: 5 })
  assert.equal(score(folder, before, 'moved', [9, 1, 4, 17, 11]).pass, true)
  const { data: movedReview } = await invoke('video_review', { name: move.name })
  assert.equal(movedReview.comparison.orderChanged, true)
  assert.equal(movedReview.briefChangedSinceRender, false)
  appendFileSync(join(folder, revised.path), 'stale')
  await assert.rejects(invoke('video_review', { name: 'after' }), /video changed/)
  appendFileSync(join(folder, transcript), ' ')
  await assert.rejects(
    invoke('video_revision', { from: 'moved', name: 'stale', patches: [{ id: 's1', remove: true }] }),
    /input changed|stale/
  )
})
