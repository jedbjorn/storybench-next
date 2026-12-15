import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Store, sharedScope } from '../lib/store.js'
import { changePosture, readPostures } from '../lib/postures.js'
import { handoff } from '../lib/chat-context.js'

async function open(t) {
  const root = await mkdtemp(join(tmpdir(), 'outputs-'))
  const store = new Store(root)
  t.after(async () => {
    store.close()
    await rm(root, { force: true, recursive: true })
  })
  return store
}

test('existing folders become first outputs without moving media or importing their stories', async (t) => {
  const store = await open(t)
  const original = await store.create({ name: 'Coast', brief: 'A test brief', template: 'walkthrough' })
  const folder = store.projectFolder(original.id)
  await writeFile(join(folder, 'Assets', 'map.txt'), 'A lighthouse')
  const first = await store.update(original.id, { style: { voice: 'Familiar' } })
  const other = await store.create({ name: 'Unrelated' })
  assert.ok(!(await store.catalog()).projects.some((p) => p.production))
  const second = await store.createOutput(first.id, { name: 'One' })
  const third = await store.createOutput(second.id, { name: 'Two' })
  assert.equal(third.production.id, first.id)
  assert.deepEqual(
    third.production.outputs.map((p) => p.name),
    ['Coast', 'One', 'Two']
  )
  assert.deepEqual(second.style, first.style)
  assert.equal(second.template, first.template)
  assert.deepEqual(second.files, [])
  assert.deepEqual(second.beats, [])
  assert.equal(second.brief, '')
  assert.equal(store.projectFolder(first.id), folder)
  assert.deepEqual((await store.get(first.id)).files, first.files)
  assert.deepEqual((await store.get(first.id)).beats, first.beats)
  await store.update(second.id, { brief: 'New', style: { voice: 'Warm' } })
  assert.deepEqual((await store.get(first.id)).style, first.style)
  await assert.rejects(store.createOutput(first.id, { name: ' ONE ' }), /unique/)
  await assert.rejects(store.update(third.id, { name: 'One' }), /unique/)
  await assert.rejects(store.update(first.id, { name: 'Two' }), /unique/)
  await assert.rejects(store.update(second.id, { productionId: other.id }), /Unknown/)
  await store.renameProduction(third.id, { name: 'Harbour', previous: 'Coast' })
  await assert.rejects(store.renameProduction(second.id, { name: 'Lost', previous: 'Coast' }), {
    status: 409
  })
  await store.update(first.id, { name: 'Pilot' })
  for (const snapshot of [await store.list(), await store.catalog(second.id), await store.catalog()]) {
    const { projects, warnings } = snapshot
    assert.deepEqual(warnings, [])
    for (const p of projects) {
      if (p.id === other.id) assert.equal(p.production, undefined)
      else {
        assert.equal(p.production.name, 'Harbour')
        assert.deepEqual(
          p.production.outputs.map((p) => p.name),
          ['Pilot', 'One', 'Two']
        )
      }
    }
  }
  const context = handoff(await store.get(second.id), store.projectFolder(second.id), {
    mode: 'video',
    page: 'story'
  })
  const data = JSON.parse(context.brief.split('\n')[1])
  assert.equal(data.output, 'One')
  assert.equal(data.production, 'Harbour')
  assert.equal(data.story.brief, 'New')
})

test('links survive folder renames, and a one-sided link cannot import other production decisions', async (t) => {
  const store = await open(t)
  const p = await store.create({ name: 'Original' })
  const child = await store.createOutput(p.id, { name: 'Part two' })
  const outsider = await store.create({ name: 'Other' })
  const folder = store.projectFolder(child.id)
  const first = store.projectFolder(p.id)
  const change = { action: 'add', revision: 0, topic: 'Pacing', decision: 'Hold a beat.' }
  changePosture(folder, child.id, change)
  assert.equal(readPostures(first, p.id).items.length, 1)
  await rename(first, join(store.root, 'Renamed'))
  assert.equal(sharedScope(folder, child.id).folder, join(store.root, 'Renamed'))
  assert.equal(readPostures(folder, child.id).items[0].decision, change.decision)
  const file = join(store.projectFolder(outsider.id), '.storybench.json')
  const fake = JSON.parse(await readFile(file, 'utf8'))
  await writeFile(file, JSON.stringify({ ...fake, productionId: p.id }))
  const forged = store.projectFolder(outsider.id)
  assert.throws(() => readPostures(forged, outsider.id), /missing its production link/)
  assert.throws(
    () => changePosture(forged, outsider.id, { ...change, revision: 1 }),
    /missing its production link/
  )
  const state = await store.catalog()
  assert.ok(state.warnings.some((w) => w.includes('Other')))
  assert.equal(state.projects.find((row) => row.id === outsider.id).production, undefined)
  assert.equal(readPostures(folder, child.id).revision, 1)
})

test('chat carries only recent active decisions and a discovery index, never old content', async (t) => {
  const store = await open(t)
  const p = await store.create({ name: 'Chat' })
  const folder = store.projectFolder(p.id)
  let state = changePosture(folder, p.id, {
    action: 'add',
    revision: 0,
    topic: 'Opening',
    decision: 'Retired text'
  })
  state = changePosture(folder, p.id, {
    action: 'edit',
    revision: state.revision,
    id: state.items[0].id,
    decision: 'Older active text'
  })
  for (const decision of ['Wide', 'Close', 'Macro']) {
    state = changePosture(folder, p.id, {
      action: 'add',
      revision: state.revision,
      topic: 'Shots',
      decision
    })
  }
  for (const mode of ['video', 'slides']) {
    const { brief } = handoff(p, folder, { mode, page: 'story' })
    assert.doesNotMatch(brief, /Retired text|Older active text/)
    const { creativeDirection } = JSON.parse(brief.split('\n')[1])
    assert.deepEqual(
      creativeDirection.recent.map((item) => item.decision),
      ['Macro', 'Close', 'Wide']
    )
    assert.ok(creativeDirection.topics.some((item) => item.topic === 'Opening'))
  }
})

test('a missing first folder cannot block chat or create a separate decision history', async (t) => {
  const store = await open(t)
  const p = await store.create({ name: 'Original' })
  const out = await store.createOutput(p.id, { name: 'Episode' })
  const folder = store.projectFolder(out.id)
  const original = store.projectFolder(p.id)
  const hidden = join(store.root, '.missing')
  await rename(original, hidden)
  const project = await store.get(out.id)
  assert.equal(project.disconnected, true)
  const { brief } = handoff(project, folder, { page: 'story', mode: 'video' })
  assert.deepEqual(JSON.parse(brief.split('\n')[1]).creativeDirection, { unavailable: true })
  assert.throws(() =>
    changePosture(folder, out.id, { action: 'add', revision: 0, topic: 'Shots', decision: 'Wide' })
  )
  await store.update(out.id, { brief: 'Episode can still be edited.' })
  await rename(hidden, original)
  assert.deepEqual(readPostures(folder, out.id), { revision: 0, items: [] })
  assert.equal((await store.get(out.id)).brief, 'Episode can still be edited.')
})
