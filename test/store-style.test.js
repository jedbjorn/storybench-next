import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { Store } from '../lib/store.js'
import { directoryLink, windows } from './test-platform.js'

function workspace(t) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'storybench-style-'))
  const store = new Store(root)
  t.after(() => {
    store.close()
    fs.rmSync(root, { force: true, recursive: true })
  })
  return store
}

const fields = { title: 'Brand guide', role: 'requirement', instructions: 'Only the palette' }
const url = 'https://example.invalid/brand'
const bytes = () => Readable.from('creative material')

async function analyzed(store, scope, ref) {
  const ready = await store.reference(scope, 'prepare', ref)
  assert.equal(ready.status, 'ready')
  return store.reference(scope, 'analyze', { ...ready, findings: 'Deep blue inline labels.' }, 'agent')
}

function proposal(ref, specimens = []) {
  return {
    style: { visuals: 'Deep blue', privacy: 'Blur faces' },
    summary: 'Match reference',
    sources: [{ id: ref.id, version: ref.version }],
    specimens
  }
}

test('Shared style changes invalidate pending production proposals in the catalog and on approval', async (t) => {
  const store = workspace(t)
  const { id, productionId } = await store.create({
    name: 'Talks',
    projectOnly: true,
    initial: { name: 'Keynote', mode: 'slides' }
  })
  const ref = await store.reference(id, 'add', { ...fields, url })
  const pending = await store.propose(id, proposal(await analyzed(store, id, ref)))
  const stale = async () =>
    (await store.catalog()).projects.find((item) => item.id === id).proposal.stale
  assert.equal(await stale(), false)
  await store.update(productionId, { style: { visuals: 'Must use green' } })
  assert.equal(await stale(), true)
  assert.equal((await store.get(id)).proposal.stale, true)
  await assert.rejects(store.decide(id, pending.id, 'approve'), { status: 409 })
})

test('Scoped references require explicit preparation and current versions', async (t) => {
  const store = workspace(t)
  const { id } = await store.create({ name: 'Demo' })
  for (const invalid of [
    'file:///private.txt',
    'https://user:pass@example.com',
    'javascript:alert(1)',
    'mailto:other'
  ]) {
    await assert.rejects(store.reference(null, 'add', { ...fields, url: invalid }))
  }
  const ref = await store.reference(id, 'add', { ...fields, url })
  assert.equal(ref.status, 'new')
  await assert.rejects(store.reference(id, 'analyze', { ...ref, findings: 'Too soon' }))
  await assert.rejects(store.propose(id, proposal(ref)))
  await assert.rejects(store.reference(null, 'prepare', ref))
  const result = await analyzed(store, id, ref)
  await assert.rejects(store.reference(id, 'remove', ref))
  await assert.rejects(store.referencePath(id, ref.id))
  assert.equal((await store.get(id)).references[0].findings, result.findings)
  const edit = await store.reference(id, 'edit', { ...result, role: 'example' })
  assert.equal(edit.status, 'new')
  assert.equal(edit.findings, undefined)
  await assert.rejects(store.propose(id, proposal(result)))
  await assert.rejects(store.update(id, { references: [] }))
  await assert.rejects(store.configure({ proposal: null }))
  const ready = await store.reference(id, 'prepare', edit)
  await assert.rejects(store.reference(id, 'analyze', { ...ready, findings: 'x'.repeat(4001) }))
})

test('Global uploads never overwrite files and changed or missing inputs invalidate cached findings', async (t) => {
  const store = workspace(t)
  const { folder } = await store.create({ name: 'Style references' })
  assert.notEqual(folder, 'Style references')
  const [a, b] = await Promise.all(
    [1, 2].map(() => store.uploadReference(null, { ...fields, name: 'brand.pdf' }, bytes()))
  )
  assert.notEqual(a.path, b.path)
  assert.ok(a.size > 0)
  const file = await store.referencePath(null, a.id)
  const result = await analyzed(store, null, a)
  const proposed = await store.propose(null, proposal(result))
  assert.equal((await store.list()).proposal.stale, false)
  fs.writeFileSync(file, 'edited on disk')
  const changed = (await store.list()).references.find((row) => row.id === a.id)
  assert.equal(changed.status, 'new')
  assert.equal(changed.findings, undefined)
  assert.notEqual(changed.version, result.version)
  await assert.rejects(store.decide(null, proposed.id, 'approve'), { status: 409 })
  await store.decide(null, proposed.id, 'dismiss')
  fs.unlinkSync(file)
  if (windows) fs.symlinkSync(store.root, file, directoryLink)
  else fs.symlinkSync(await store.referencePath(null, b.id), file)
  await assert.rejects(store.referencePath(null, a.id))
  assert.equal((await store.list()).references.find((row) => row.id === a.id).status, 'missing')
  const retained = await store.referencePath(null, b.id)
  await store.reference(null, 'remove', b)
  assert.equal(fs.readFileSync(retained, 'utf8'), 'creative material')
  await assert.rejects(store.uploadReference(null, { ...fields, name: '../escape.png' }, bytes()))
})

test('Project proposals bind source, inherited style and specimens and preserve privacy', async (t) => {
  const store = workspace(t)
  const { id } = await store.create({ name: 'Pitch' })
  await store.update(id, { style: { voice: 'Measured', privacy: 'Blur email' } })
  const ref = await store.uploadReference(id, { ...fields, name: 'example.png' }, bytes())
  const file = await store.referencePath(id, ref.id)
  const result = await analyzed(store, id, ref)
  const draft = await store.addFile(id, { kind: 'draft', name: 'preview.mp4' }, bytes())
  const input = proposal(result, [{ projectId: id, fileId: draft.id }])
  await assert.rejects(store.propose(id, proposal(result, [{ projectId: 'other', fileId: draft.id }])))
  await assert.rejects(store.propose(id, proposal(result, [{ projectId: id, fileId: ref.fileId }])))
  await assert.rejects(store.propose(id, { ...input, style: { voice: ' ' } }))
  const first = await store.propose(id, input)
  assert.equal(first.stale, false)
  assert.equal((await store.get(id)).style.visuals, undefined)
  await store.configure({ style: { voice: 'Different' } })
  assert.equal((await store.get(id)).proposal.stale, true)
  await assert.rejects(store.decide(id, first.id, 'approve'), { status: 409 })
  const next = await store.propose(id, input)
  await assert.rejects(store.decide(id, first.id, 'dismiss'))
  await store.update(id, { brief: 'Independent edit' })
  await store.decide(id, next.id, 'approve')
  const p = await store.get(id)
  assert.equal(p.proposal, null)
  assert.deepEqual(p.style, {
    voice: 'Measured',
    visuals: 'Deep blue',
    privacy: 'Blur email\nBlur faces'
  })
  fs.unlinkSync(file)
  const missing = (await store.get(id)).references[0]
  assert.equal(missing.status, 'missing')
  assert.equal(missing.findings, undefined)
  fs.writeFileSync(file, 'new')
  const restored = (await store.get(id)).references[0]
  assert.equal(restored.status, 'new')
  assert.notEqual(restored.fileId, ref.fileId)
  assert.equal(await store.referencePath(id, ref.id), file)
})

test('Retention protects active work references and global draft specimens', async (t) => {
  const store = workspace(t)
  const { id } = await store.create({ name: 'Protection' })
  await store.configure({ policy: { automatic: true, workDays: 0, draftDays: 0 } })
  const work = await store.addFile(id, { kind: 'work', name: 'mockup.png' }, bytes())
  const held = await store.reference(id, 'add', { ...fields, fileId: work.id })
  const draft = await store.addFile(id, { kind: 'draft', name: 'mockup.mp4' }, bytes())
  await store.addFile(id, { kind: 'draft', name: 'later.mp4' }, bytes())
  const ref = await analyzed(store, null, await store.reference(null, 'add', { ...fields, url }))
  const pending = await store.propose(null, proposal(ref, [{ projectId: id, fileId: draft.id }]))
  assert.equal((await store.cleanup(true, 'automatic')).bytes, 0)
  fs.writeFileSync(await store.path(id, draft.id), 'replaced')
  assert.equal((await store.list()).proposal.stale, true)
  await assert.rejects(store.decide(null, pending.id, 'approve'), { status: 409 })
  await store.reference(id, 'remove', held)
  assert.equal((await store.cleanup()).items[0].fileId, work.id)
})

test('Legacy settings and productions load without references and global approval survives restart', async (t) => {
  const store = workspace(t)
  const { folder, id } = await store.create({ name: 'Legacy' })
  const manifest = path.join(store.root, folder, '.storybench.json')
  const legacy = JSON.parse(fs.readFileSync(manifest, 'utf8'))
  delete legacy.references
  delete legacy.proposal
  fs.writeFileSync(manifest, JSON.stringify(legacy))
  const settings = path.join(store.root, '.storybench', 'settings.json')
  const policy = { workDays: 3, draftDays: 20, automatic: false }
  fs.writeFileSync(settings, JSON.stringify({ style: { voice: 'Measured' }, policy }))
  const initial = await store.list()
  assert.deepEqual(initial.references, [])
  assert.equal(initial.projects[0].proposal, null)
  const ref = await analyzed(store, null, await store.reference(null, 'add', { ...fields, url }))
  const pending = await store.propose(null, proposal(ref))
  await store.configure({ policy: { workDays: 5 } })
  const another = new Store(store.root)
  await another.decide(null, pending.id, 'approve')
  const current = await store.list()
  assert.deepEqual(current.style, { voice: 'Measured', visuals: 'Deep blue', privacy: 'Blur faces' })
  assert.equal(current.policy.workDays, 5)
  assert.equal(current.proposal, null)
  assert.deepEqual((await store.get(id)).style, {})
})

test('Workspace reference uploads refuse a pre-existing production folder', async (t) => {
  const store = workspace(t)
  const { folder } = await store.create({ name: 'Legacy' })
  const dir = path.join(store.root, 'Style references')
  fs.renameSync(path.join(store.root, folder), dir)
  await assert.rejects(
    store.uploadReference(null, { ...fields, name: 'test.png' }, bytes()),
    /production directory/
  )
  assert.equal(fs.existsSync(path.join(dir, 'test.png')), false)
})

test('profile screenshots follow field and project scope, versions and preparation', async (t) => {
  const store = workspace(t)
  const video = await store.create({
    name: 'Reports',
    projectOnly: true,
    initial: { name: 'Walkthrough', mode: 'video' }
  })
  const deck = await store.createOutput(video.productionId, { name: 'Companion', mode: 'slides' })
  const other = await store.create({ name: 'Other project' })
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    'base64'
  )
  const image = { field: 'visuals', name: 'Example.png', bytes: png, ready: true }
  const style = { visuals: 'Keep our margins.' }
  const request = { style, expectedStyle: {}, remove: [], prepare: [] }
  const save = (changes, uploads = []) =>
    store.saveStyleProfile(video.productionId, { ...request, ...changes }, uploads)
  await assert.rejects(save({}, [image, { ...image, field: 'other' }]), /style field/)
  await assert.rejects(save({}, [{ ...image, name: 'file.jpg' }]), /file type/)
  await assert.rejects(save({}, [{ ...image, name: '../example.png' }]), /file name/)
  assert.equal((await store.get(video.productionId)).files.length, 0)
  await save({}, [image, { ...image, field: 'voice', ready: false }])
  const [a, b] = (await store.get(video.productionId)).references
  assert.notEqual(a.path, b.path)
  assert.equal(a.styleField, 'visuals')
  assert.equal(b.styleField, 'voice')
  assert.deepEqual((await store.styleScreenshots(deck.id, a.id)).bytes, png)
  assert.equal((await store.styleScreenshots(video.id, a.id)).item.text, style.visuals)
  await assert.rejects(store.styleScreenshots(other.id, a.id), /not found/)
  await assert.rejects(store.styleScreenshots(video.id, b.id), /Prepare/)
  await assert.rejects(save({ remove: [a] }), /Style changed/)
  await save({ expectedStyle: style, prepare: [b] })
  await assert.rejects(save({ expectedStyle: style, remove: [b] }), /changed/)
  const pathA = await store.referencePath(video.productionId, a.id)
  fs.appendFileSync(pathA, 'changed')
  await assert.rejects(store.styleScreenshots(deck.id, a.id), /Prepare/)
  const refs = (await store.get(video.productionId)).references
  assert.equal(refs[0].status, 'new')
  await save({ expectedStyle: style, remove: [refs[0]] })
  assert.equal(fs.existsSync(pathA), true)
  assert.equal((await store.styleScreenshots(deck.id)).length, 1)
  assert.equal((await store.get(video.productionId)).style.visuals, style.visuals)
})
