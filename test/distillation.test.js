import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { distillProduction } from '../lib/distillation.js'
import { changePosture, postureContext, readPostures, recordObservation } from '../lib/postures.js'
import { Store } from '../lib/store.js'

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'storybench-distill-')))
  const store = new Store(root)
  t.after(async () => {
    store.close()
    await rm(root, { force: true, recursive: true })
  })
  const { id } = await store.create({ name: 'Atlas', template: 'walkthrough' })
  const { id: sibling } = await store.createOutput(id, { name: 'Preview' })
  const folder = store.projectFolder(id)
  const evidence = new Map()
  function learn(number, projectId = id) {
    const request = {
      projectId,
      topic: 'Topic ' + number,
      decision: 'Choice ' + number,
      trigger: 'reasoned_reaction'
    }
    return recordObservation(store, request, (project, observation) => {
      evidence.set(observation, {
        output: projectId,
        creator: 'PRIVATE feedback ' + number,
        context: 'Reviewing draft',
        previous: [{ creator: 'Earlier question', assistant: 'A suggestion' }]
      })
    }).result
  }
  return {
    evidence,
    learn,
    fill(count, start = 1) {
      for (let i = start; i < start + count; i++)
        assert.equal(learn(i, i % 2 ? id : sibling), 'recorded')
    },
    read: (options) => readPostures(folder, id, options),
    context: () => postureContext(folder, id),
    change: (data) => changePosture(folder, id, data),
    file: () => readFile(join(folder, '.storybench-postures', 'index.json'), 'utf8'),
    distill: (generate, other = false) => {
      const projectId = other ? sibling : id
      return distillProduction(
        store.projectFolder(projectId),
        projectId,
        (i) => evidence.get(i),
        generate
      )
    }
  }
}

function batch(first, ...preferences) {
  const sources = preferences.flatMap((p) => p.sources)
  const discarded = Array.from({ length: 41 - first }, (_, i) => i + first).filter(
    (n) => !sources.includes(n)
  )
  return JSON.stringify({ preferences, discarded })
}
const response = (...preferences) => batch(1, ...preferences)
const rows = (prompt) => JSON.parse(prompt.split('\n').at(-1))
const summary = { topic: 'Tone', decision: 'Prefer a conversational tone.', sources: [1, 2] }

test('only active learned preferences count, and later cycles can check the original chat', async (t) => {
  const { learn, fill, read, context, change, file, evidence, distill } = await fixture(t)
  change({ action: 'add', revision: 0, topic: 'Font', decision: 'Explicit direction' })
  change({ action: 'add', revision: 1, topic: 'Tone', scope: 'output', decision: 'Local exception' })
  fill(39)
  assert.equal(await distill(assert.fail), false)
  assert.equal(learn(40), 'recorded')
  assert.equal(learn(41), 'full')
  assert.equal(evidence.size, 40)
  const first = read().items[0]
  evidence.get(first.id).creator += 'a'.repeat(100000) + ' suffix'
  const distilled = Array.from({ length: 20 }, (_, i) => ({
    topic: 'Condensed ' + i,
    decision: 'Decision ' + i,
    sources: [2 * i + 1, 2 * i + 2]
  }))
  distilled[0] = summary
  assert.equal(
    await distill(async (prompt) => {
      assert.doesNotMatch(prompt, /Local exception|Explicit direction/)
      assert.ok(prompt.length < 20000)
      const entries = rows(prompt)
      assert.equal(entries.length, 40)
      assert.equal(entries[0].evidence[0].output, 1)
      assert.equal(entries[2].evidence[0].output, 2)
      assert.equal(entries[0].number, 1)
      assert.match(entries[0].evidence[0].creator, /^PRIVATE feedback 40.*….* suffix$/)
      assert.equal(entries[0].evidence[0].previous[0].assistant, 'A suggestion')
      assert.equal(entries[0].evidence[0].context, 'Reviewing draft')
      return response(...distilled)
    }, true),
    true
  )
  const current = read()
  assert.equal(current.items.length, 22)
  assert.equal(current.revision, 43)
  assert.equal(current.items[0].source, 'Distilled')
  assert.equal(current.items[0].learned, true)
  const history = read({ history: true })
  assert.equal(history.items.filter((item) => item.status === 'superseded').length, 40)
  assert.doesNotMatch(JSON.stringify(history), /PRIVATE|sources|trigger|evidence|reasoned_reaction/)
  assert.doesNotMatch(await file(), /PRIVATE/)
  const compact = context()
  assert.equal(compact.recent.length, 4)
  assert.equal(compact.topics.length, 16)
  assert.deepEqual(
    compact.recent.map((item) => item.decision),
    ['Local exception', 'Explicit direction', summary.decision, 'Decision 1']
  )
  change({ action: 'retire', revision: 43, id: current.items[1].id })
  fill(21, 41)
  assert.equal(
    await distill(async (prompt) => {
      const prior = rows(prompt).find((item) => item.decision === summary.decision)
      assert.deepEqual(prior.evidence.map((entry) => entry.decision).sort(), ['Choice 39', 'Choice 40'])
      assert.ok(prior.evidence.some((entry) => entry.creator.startsWith('PRIVATE feedback 40')))
      assert.doesNotMatch(prompt, /PRIVATE feedback 3[78]\b|Decision 1"/)
      return response({ ...summary, sources: [prior.number, 1] })
    }),
    true
  )
  assert.equal(read().items.length, 3)
})

test('malformed batches cannot overwrite working preferences, explicit choices or retirements', async (t) => {
  const { fill, file, read, change, distill, evidence } = await fixture(t)
  change({ action: 'add', revision: 0, topic: 'Opening', decision: 'Start on a result.' })
  fill(40)
  change({ action: 'retire', id: read().items[0].id, revision: 41 })
  fill(1, 41)
  const original = await file()
  const newest = read().items[0]
  for (const invalid of [
    'not JSON',
    response(),
    response(...Array(21).fill(summary)),
    response({ ...summary, decision: 'x'.repeat(501) }),
    response({ ...summary, sources: [2], evidence: 'private' }),
    response({ ...summary, sources: [] }),
    response({ ...summary, sources: [42] }),
    response({ ...summary, sources: [2, 2] }),
    response({ ...summary, sources: [2] }, { ...summary, decision: 'Other.', sources: [2] }),
    response({ ...summary, sources: [2] }, { ...summary, sources: [3] }),
    response({ ...summary, decision: 'Start on a result.' }),
    response({ ...summary, sources: [2], decision: 'Choice 40' }),
    JSON.stringify({ preferences: [summary] }),
    JSON.stringify({ preferences: [summary], discarded: [3, 4] }),
    JSON.stringify({ preferences: [summary], discarded: [1, 2, 3] })
  ]) {
    await assert.rejects(distill(async () => invalid))
  }
  await assert.rejects(
    distill(async () => {
      throw Error('offline')
    }),
    /offline/
  )
  assert.equal(await file(), original)
  evidence.delete(newest.id)
  await assert.rejects(
    distill(async () => response(summary)),
    /coverage/
  )
  assert.equal(
    await distill(async (prompt) => {
      assert.equal(rows(prompt).length, 39)
      assert.equal(rows(prompt)[0].number, 2)
      return batch(2, { ...summary, sources: [2, 3] })
    }),
    true
  )
  assert.ok(read().items.some((item) => item.id === newest.id))
})

test('a concurrent retirement or chat deletion invalidates the batch without blocking the editor', async (t) => {
  const { fill, file, read, change, distill, evidence } = await fixture(t)
  fill(40)
  const newest = read().items[0]
  const before = await file()
  assert.equal(
    await distill(async (_prompt, available) => {
      assert.equal(available(), true)
      evidence.delete(newest.id)
      assert.equal(available(), false)
      return response(summary)
    }),
    false
  )
  assert.equal(await file(), before)
  assert.equal(
    await distill(async () => {
      assert.equal(await distill(assert.fail, true), false)
      change({ action: 'retire', id: newest.id, revision: 40 })
      return batch(2, { ...summary, sources: [2] })
    }),
    false
  )
  assert.equal(read().items.length, 39)
  assert.equal(read().revision, 41)
  assert.equal(read({ history: true }).items[0].status, 'retired')
  assert.equal(await distill(assert.fail), false)
})
