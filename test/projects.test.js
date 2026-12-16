import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { Store } from '../lib/store.js'
import { effectiveStyle } from '../lib/templates.js'

async function open(t) {
  const root = await mkdtemp(join(tmpdir(), 'storybench-projects-'))
  const store = new Store(root)
  t.after(async () => {
    store.close()
    await rm(root, { force: true, recursive: true })
  })
  return store
}

const row = (state, id) => state.projects.find((p) => p.id === id)
const upload = (store, id, name, kind = 'asset', mode) =>
  store.addFile(id, { name, kind, mode }, Readable.from(name))

test('An empty project owns distinct fixed-format productions, even with the same title', async (t) => {
  const store = await open(t)
  const project = await store.create({ name: 'Talk', projectOnly: true })
  assert.deepEqual(project.production.outputs, [])
  assert.deepEqual(row(await store.catalog(), project.id).production.outputs, [])
  await assert.rejects(store.createOutput(project.id, { name: 'No format' }), /video or slides/)
  await assert.rejects(store.update(project.id, { beats: [{ title: 'No' }] }), /production/)
  await assert.rejects(upload(store, project.id, 'Cut.mp4', 'draft'), /production/)
  await assert.rejects(store.update(project.id, { archived: true }), /production/)

  const video = await store.createOutput(project.id, {
    name: 'Talk',
    mode: 'video',
    template: 'youtube'
  })
  const deck = await store.createOutput(video.id, { name: 'Talk', mode: 'slides' })
  const second = await store.createOutput(deck.id, {
    name: 'Second',
    mode: 'slides',
    template: 'walkthrough'
  })
  assert.equal(video.fixedMode, true)
  assert.equal(deck.mode, 'slides')
  assert.equal(deck.template, 'blank')
  assert.equal(deck.beats.length, 0)
  assert.equal(second.mode, 'slides')
  assert.ok(second.beats.length > 0)
  assert.notEqual(deck.folder, video.folder)
  await assert.rejects(store.createOutput(project.id, { name: ' talk ', mode: 'video' }), /unique/)
  await assert.rejects(store.update(second.id, { name: 'TALK' }), /unique/)
  await assert.rejects(store.update(deck.id, { mode: 'video' }, 'agent'), /fixed/)
  await assert.rejects(upload(store, deck.id, 'Draft.mp4', 'draft', 'video'), /format/)
  await assert.rejects(upload(store, video.id, 'Deck.pdf', 'release', 'slides'), /format/)
  const misplaced = join(store.projectFolder(video.id), 'Drafts', 'Slides')
  await mkdir(misplaced)
  await writeFile(join(misplaced, 'Deck.pdf'), 'Wrong format')
  const changed = await store.get(video.id)
  assert.equal(changed.files[0].kind, 'asset')
  assert.equal(changed.files[0].mode, null)
  await assert.rejects(store.release(video.id, changed.files[0].id), /format/)
  assert.equal(row(await store.catalog(), video.id).stats.active, 0)
  assert.equal((await upload(store, deck.id, 'Deck.pdf', 'draft')).mode, 'slides')
  await store.update(project.id, { name: 'New project title' })
  await store.update(video.id, { name: 'Revised', archived: true }, 'user', changed.revision)
  await assert.rejects(store.update(video.id, { archived: false }, 'user', changed.revision), {
    status: 409
  })
  await assert.rejects(store.update(video.id, { archived: 'false' }), /archive/)
  for (const state of [await store.list(), await store.catalog(), await store.catalog(deck.id)]) {
    assert.deepEqual(state.warnings, [])
    const owner = row(state, project.id)
    assert.equal(owner.projectOnly, true)
    assert.equal(owner.production.name, 'New project title')
    assert.deepEqual(
      owner.production.outputs.map((p) => p.id),
      [video.id, deck.id, second.id]
    )
    assert.equal(owner.production.outputs[0].archived, true)
    assert.equal(row(state, video.id).archived, true)
    assert.equal(row(state, deck.id).fixedMode, true)
    assert.equal(row(state, second.id).productionId, project.id)
  }
  await store.update(video.id, { archived: false })
  assert.equal(row(await store.catalog(), video.id).archived, false)
  assert.equal((await store.get(video.id)).productionName, 'New project title')
})

test('Creating a project and its first production validates both before publication', async (t) => {
  const store = await open(t)
  const project = { name: 'Line', projectOnly: true, brief: 'Our audience' }
  await assert.rejects(store.create({ ...project, initial: { name: 'Tour', mode: 'web' } }))
  await assert.rejects(store.create({ ...project, brief: 'x'.repeat(16001) }), /16,000/)
  assert.deepEqual(await readdir(store.root), ['.storybench'])
  assert.deepEqual((await store.list()).projects, [])
  const child = await store.create(
    {
      ...project,
      initial: { name: 'Tour', mode: 'video', brief: 'Show the route' }
    },
    'agent'
  )
  assert.equal(child.brief, 'Show the route')
  assert.deepEqual(await store.projectBrief(child.productionId), { brief: 'Our audience' })
  assert.equal((await store.history(child.id))[0].actor, 'agent')
  assert.equal((await store.history(child.productionId))[0].actor, 'agent')
  assert.deepEqual((await store.get(child.productionId)).files, [])
  const sample = await store.createSample()
  assert.equal(sample.mode, 'slides')
  assert.equal(sample.fixedMode, true)
  assert.deepEqual((await store.get(sample.productionId)).outputIds, [sample.id])
})

test('Duplicate and companion copy an independent story and only its attached assets and sources', async (t) => {
  const store = await open(t)
  const source = await store.create({
    projectOnly: true,
    name: 'Series',
    initial: { name: 'Harbour', mode: 'video', template: 'walkthrough', brief: 'Tour the harbour' }
  })
  const image = await upload(store, source.id, 'Map.png')
  const clip = await upload(store, source.id, 'Recording.mov', 'source')
  const draft = await upload(store, source.id, 'Draft.mp4', 'draft')
  await upload(store, source.id, 'Unused.txt')
  const opening = { title: 'Start', body: 'At dawn', speakerNotes: 'Pause', visualIdea: 'Dissolve' }
  const original = await store.update(source.id, {
    beats: [
      { ...opening, assets: [clip.id, image.id, draft.id] },
      { title: 'Finish', assets: [image.id] }
    ],
    notes: [{ fileId: draft.id, text: 'Cut' }],
    style: { voice: 'Local', privacy: 'Blur names' },
    options: [{ fileId: image.id, title: 'Thumbnail' }],
    choice: image.id
  })
  const next = { mode: 'slides', sourceId: source.id, name: 'Harbour' }
  const deck = await store.createOutput(source.id, next)
  const duplicate = await store.createOutput(source.productionId, {
    ...next,
    mode: 'video',
    name: 'Alternate'
  })
  assert.equal(effectiveStyle({}, deck).deliverables, undefined)
  assert.match(effectiveStyle({}, duplicate).deliverables, /Walkthrough/)
  for (const copy of [deck, duplicate]) {
    const file = copy.files.find((f) => f.kind === 'asset')
    const video = copy.files.find((f) => f.kind === 'source')
    assert.equal(copy.sourceId, source.id)
    assert.equal(copy.template, source.template)
    assert.equal(copy.brief, source.brief)
    assert.deepEqual(copy.style, { privacy: 'Blur names' })
    assert.deepEqual(copy.options, [])
    assert.deepEqual(copy.notes, [])
    assert.equal(copy.choice, null)
    assert.equal(copy.files.length, 2)
    assert.notEqual(file.id, image.id)
    assert.notEqual(video.id, clip.id)
    assert.notEqual(copy.beats[0].id, original.beats[0].id)
    assert.deepEqual(copy.beats[0], { ...opening, id: copy.beats[0].id, assets: [video.id, file.id] })
    assert.deepEqual(copy.beats[1].assets, [file.id])
    assert.equal(await readFile(await store.path(copy.id, video.id), 'utf8'), clip.name)
    await writeFile(await store.path(copy.id, file.id), 'Modified locally')
    assert.equal(row(await store.catalog(), copy.id).sourceId, source.id)
  }
  assert.equal(await readFile(await store.path(source.id, image.id), 'utf8'), image.name)
  const other = await store.create({ name: 'Other', projectOnly: true })
  await assert.rejects(store.createOutput(other.id, next), /this project/)
  await assert.rejects(
    store.createOutput(source.id, { ...next, sourceId: source.productionId }),
    /this project/
  )

  // Staging yields to other clients. Recheck the source under the lock before publishing.
  const copying = store.createOutput(source.id, { ...next, name: 'Another' })
  await store.update(source.id, { brief: 'New edit' })
  await assert.rejects(copying, { status: 409 })
  assert.deepEqual((await store.get(source.productionId)).outputIds, [source.id, deck.id, duplicate.id])
  assert.ok(!(await readdir(join(store.root, '.storybench'))).some((name) => name.startsWith('copy-')))
})

test('Shared assets, references and inherited style require a reciprocal project link', async (t) => {
  const store = await open(t)
  const project = await store.create({ name: 'One', projectOnly: true })
  const asset = await upload(store, project.id, 'Brand.png')
  await store.reference(project.id, 'add', { fileId: asset.id, title: 'Brand', role: 'requirement' })
  const style = { visuals: 'Blue', privacy: 'Hide names' }
  await store.update(project.id, { style })
  const child = await store.createOutput(project.id, { name: 'Episode', mode: 'video' })
  const other = await store.create({ name: 'Two', projectOnly: true })
  const foreign = await upload(store, other.id, 'Private.png')
  await assert.rejects(store.copyAsset(child.id, foreign.id), { status: 404 })
  await assert.rejects(store.copyAsset(project.id, asset.id), /production/)
  const local = await store.copyAsset(child.id, asset.id, child.revision)
  await assert.rejects(store.copyAsset(child.id, asset.id, child.revision), { status: 409 })
  const second = await store.copyAsset(child.id, asset.id, local.revision)
  assert.notEqual(second.path, local.path)
  assert.notEqual(second.id, local.id)
  await writeFile(await store.path(child.id, local.id), 'Local edits')
  assert.equal(await readFile(await store.path(project.id, asset.id), 'utf8'), 'Brand.png')
  const catalog = await store.catalog(child.id)
  assert.equal(row(catalog, project.id).files[0].id, asset.id)
  assert.equal(row(catalog, project.id).references[0].fileId, asset.id)
  assert.deepEqual(row(catalog, child.id).projectStyle, style)
  assert.deepEqual(row(catalog, other.id).files, [])
  const p = await store.get(child.id)
  assert.deepEqual(p.references, [])
  assert.deepEqual(effectiveStyle({}, p), style)
  const override = await store.update(child.id, { style: { privacy: 'Hide faces', visuals: 'Green' } })
  assert.deepEqual(effectiveStyle({ privacy: 'Hide addresses' }, override), {
    privacy: 'Hide addresses\nHide names\nHide faces',
    visuals: 'Green'
  })

  const manifest = join(store.projectFolder(child.id), '.storybench.json')
  const data = JSON.parse(await readFile(manifest, 'utf8'))
  await writeFile(
    manifest,
    JSON.stringify({ ...data, productionId: other.id, projectStyle: { privacy: 'Forged' } })
  )
  await assert.rejects(store.copyAsset(child.id, foreign.id), { status: 409 })
  assert.equal((await store.get(child.id)).projectStyle, undefined)
  assert.deepEqual(row(await store.catalog(child.id), other.id).files, [])
})
