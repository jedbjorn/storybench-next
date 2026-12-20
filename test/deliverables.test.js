import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { summarizeLibraryProject } from '../lib/library-summary.js'
import { Store } from '../lib/store.js'

async function workspace(t) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'storybench-deliverables-'))
  t.after(() => fs.rmSync(root, { force: true, recursive: true }))
  const store = new Store(root)
  const { id, folder } = await store.create({ name: 'Launch' })
  const add = (name, kind = 'draft', mode = 'video') =>
    store.addFile(id, { kind, mode, name }, Readable.from(name))
  const read = async (fileId) => fs.readFileSync(await store.path(id, fileId), 'utf8')
  return { store, id, add, read, folder: path.join(root, folder) }
}

test('Replacement moves unresolved feedback and never retires unrelated drafts or expires versions', async (t) => {
  const { store, id, add } = await workspace(t)
  const original = await add('first.mp4')
  const other = await add('independent.mp4')
  const replacement = await add('next.mp4')
  await store.configure({ policy: { draftDays: 0, automatic: true } })
  assert.equal((await store.cleanup(true, 'automatic')).items.length, 0)
  const {
    notes: [note, resolved, independent],
    revision
  } = await store.update(id, {
    notes: [
      { fileId: original.id, text: 'Shorten opening', time: 3, end: 4 },
      { fileId: original.id, text: 'Done', resolved: true },
      { fileId: other.id, text: 'Independent' }
    ]
  })
  const addressed = await store.address(id, note.id, true, 'agent', revision)
  assert.equal(addressed.resolved, false)
  assert.equal(addressed.addressed, true)
  await assert.rejects(
    store.deliverable(id, replacement.id, { previousId: original.id }, 'agent', revision),
    { status: 409 }
  )
  const next = await store.deliverable(
    id,
    replacement.id,
    { previousId: original.id, format: 'short', tags: ['Social'] },
    'agent'
  )
  assert.equal(next.previousId, original.id)
  assert.equal((await store.cleanup(true, 'automatic')).items.length, 0)
  const p = await new Store(store.root).get(id)
  assert.equal(p.files.find((f) => f.id === original.id).retired, true)
  assert.equal(p.files.find((f) => f.id === other.id).retired, false)
  const carried = { ...addressed, fileId: next.id, fromFileId: original.id }
  assert.deepEqual(p.notes, [carried, resolved, independent])
  assert.equal(summarizeLibraryProject(p).stats.open, 2)
  await assert.rejects(store.update(id, { notes: [] }), /Restore/)
  await assert.rejects(
    store.update(id, { notes: [...p.notes, { fileId: original.id, text: 'New' }] }),
    /Restore/
  )
  await assert.rejects(store.deliverable(id, original.id, { previousId: next.id }), /itself/)
  await assert.rejects(store.release(id, original.id), /active/)
  await store.deliverable(id, original.id, { retired: false })
  await store.deliverable(id, next.id, { retired: true })
  await assert.rejects(store.address(id, note.id, false), /active/)
  await store.deliverable(id, next.id, { retired: false })
  assert.deepEqual((await store.get(id)).notes, p.notes)
  assert.equal((await store.address(id, note.id, false)).addressed, false)
  const updated = await store.update(id, {
    notes: [
      { ...carried, resolved: true, addressed: false, fromFileId: other.id },
      resolved,
      independent,
      { fileId: next.id, text: 'New', fromFileId: other.id }
    ]
  })
  assert.deepEqual(updated.notes[0], { ...carried, resolved: true, addressed: false })
  assert.equal(updated.notes[3].fromFileId, undefined)
})

test('Only one successor can take open notes, keeping its own notes and explicit format', async (t) => {
  const { store, id, add } = await workspace(t)
  const original = await add('first.mp4')
  const next = await add('second.mp4')
  const other = await add('another.mp4')
  await store.deliverable(id, original.id, { format: 'short' })
  const { notes } = await store.update(id, {
    notes: [
      { fileId: original.id, text: 'Original' },
      { fileId: next.id, text: 'Already here' }
    ]
  })
  const patch = { previousId: original.id }
  const linked = await store.deliverable(id, next.id, { ...patch, format: 'long' })
  assert.equal(linked.format, 'long')
  await store.deliverable(id, next.id, patch)
  await store.deliverable(id, original.id, { retired: false })
  await assert.rejects(store.deliverable(id, other.id, patch), /already replaced by second\.mp4/)
  const project = await store.get(id)
  assert.equal(project.files.find((f) => f.id === other.id).previousId, undefined)
  assert.deepEqual(project.notes, [{ ...notes[0], fileId: next.id, fromFileId: original.id }, notes[1]])
})

test('Independent release packages retain chosen copy, images, caption, edits and publication history', async (t) => {
  const { store, id, add, read } = await workspace(t)
  const draft = await add('video.mp4')
  const a = await add('one.png', 'asset')
  const b = await add('two.jpg', 'asset')
  const c = await add('captions.vtt', 'asset')
  const metadata = {
    title: 'Chosen',
    format: 'long',
    tags: ['Launch'],
    titles: ['Another', 'Chosen'],
    description: 'Line 1\nLine 2',
    thumbnailIds: [b.id, a.id],
    thumbnailId: a.id,
    captionId: c.id
  }
  await assert.rejects(store.deliverable(id, draft.id, metadata, 'agent'), /Release/)
  await store.deliverable(id, draft.id, { title: 'Chosen', format: 'long', tags: ['Launch'] }, 'agent')
  await assert.rejects(store.release(id, draft.id, {}, 'agent'), /creator/)
  const first = await store.release(id, draft.id, metadata)
  // Staging retires the review version. Restore it to stage a second package.
  assert.equal((await store.get(id)).files.find((f) => f.id === draft.id).retired, true)
  await assert.rejects(store.release(id, draft.id, metadata), /active draft/)
  await store.deliverable(id, draft.id, { retired: false })
  const second = await store.release(id, draft.id, metadata)
  assert.equal(first.path, 'Release/Video/Chosen/video.mp4')
  assert.equal(second.path, 'Release/Video/Chosen (2)/video.mp4')
  assert.equal(first.sourceId, draft.id)
  assert.equal(first.thumbnailId, first.thumbnailIds[1])
  assert.notEqual(first.thumbnailId, a.id)
  assert.equal(await read(first.thumbnailId), a.name)
  assert.equal(await read(first.captionId), c.name)
  assert.equal(await read(first.titlesId), 'Chosen\nAnother')
  assert.equal(await read(first.descriptionId), metadata.description)
  await assert.rejects(store.deliverable(id, first.id, { consumed: true }, 'agent'), /creator/)
  const edited = await store.deliverable(id, first.id, {
    description: 'Revised',
    consumed: true,
    consumedAt: '2026-03-12',
    url: 'https://example.test/watch',
    thumbnailIds: [first.thumbnailIds[0], a.id],
    thumbnailId: a.id
  })
  assert.equal(await read(edited.descriptionId), 'Revised')
  assert.equal(await read(edited.thumbnailId), a.name)
  assert.notEqual(edited.thumbnailId, a.id)
  assert.equal(await read(second.descriptionId), metadata.description)
  assert.equal(edited.consumedAt, '2026-03-12')
  assert.equal(edited.url, 'https://example.test/watch')
  await assert.rejects(store.deliverable(id, first.id, { consumedAt: null }), /Choose a date/)
  assert.equal((await store.get(id)).files.find((f) => f.id === first.id).consumedAt, '2026-03-12')
  assert.equal((await store.deliverable(id, first.id, { consumed: false })).consumedAt, null)
  for (const item of [draft, a, b, c]) fs.unlinkSync(await store.path(id, item.id))
  const result = await store.get(id)
  assert.equal(result.files.find((f) => f.id === first.id).sourceId, draft.id)
  assert.equal(await read(edited.thumbnailId), a.name)
  assert.equal(await read(first.id), draft.name)
  fs.writeFileSync(await store.path(id, first.descriptionId), 'My edits')
  await assert.rejects(store.deliverable(id, first.id, { description: 'New' }), { status: 409 })
  assert.equal(await read(first.descriptionId), 'My edits')
})

test('Invalid edits stay out of manifests and packages', async (t) => {
  const { store, id, add, folder } = await workspace(t)
  const draft = await add('clip.mov')
  const source = await add('private.png', 'source')
  const image = await add('image.webp', 'asset')
  const slides = await add('deck.pdf', 'draft', 'slides')
  const release = await add('old.mp4', 'release')
  const before = await store.get(id)
  for (const patch of [
    { sourceId: slides.id },
    { thumbnailIds: [image.id, image.id] },
    { thumbnailIds: [source.id] },
    { thumbnailIds: ['unknown'] },
    { thumbnailId: image.id },
    { captionId: image.id },
    { format: 'presentation' },
    { titles: ['a', 'b', 'c', 'd'] },
    { previousId: slides.id },
    { retired: 'no' },
    { tags: [1] },
    { title: [] },
    { consumed: true }
  ])
    await assert.rejects(store.deliverable(id, draft.id, patch), { status: 400 })
  for (const patch of [
    { url: 'javascript:alert(1)' },
    { url: 'https://user:pass@example.org/' },
    { retired: true, consumed: true },
    { consumed: true, consumedAt: '2025-02-29' }
  ])
    await assert.rejects(store.deliverable(id, release.id, patch), { status: 400 })
  await assert.rejects(store.release(id, draft.id, { thumbnailIds: [source.id] }), { status: 400 })
  assert.deepEqual(fs.readdirSync(path.join(folder, 'Release/Video')), ['old'])
  assert.deepEqual(await store.get(id), before)
  const pdf = await store.release(id, slides.id, { format: 'presentation' })
  assert.equal(pdf.path, 'Release/Slides/deck.pdf')
  assert.equal(pdf.sourceId, slides.id)
  const manifest = path.join(folder, '.storybench.json')
  const raw = JSON.parse(fs.readFileSync(manifest, 'utf8'))
  raw.files.find((file) => file.id === release.id).url = 'javascript:alert(1)'
  fs.writeFileSync(manifest, JSON.stringify(raw))
  assert.equal((await store.list()).projects.length, 0)
})

test('Interrupted releases never expose a partial package or overwrite existing files', async (t) => {
  const { store, id, add, folder } = await workspace(t)
  const draft = await add('movie.mp4')
  const cover = await add('cover.jpg', 'asset')
  const target = path.join(folder, 'Release', 'Video')
  const patch = { thumbnailIds: [cover.id] }
  const copying = assert.rejects(store.release(id, draft.id, patch), { status: 409 })
  await store.deliverable(id, draft.id, { title: 'Revised' })
  await copying
  assert.deepEqual(fs.readdirSync(target), [])
  t.mock.method(fs, 'copyFileSync', () => {
    throw new Error('Out of space')
  })
  await assert.rejects(store.release(id, draft.id, patch), /Out of space/)
  assert.deepEqual(fs.readdirSync(target), [])
  assert.equal((await store.get(id)).files.length, 2)
})

test('Canva short edit links are saved without credentials on options and staged releases', async (t) => {
  const { store, id, folder, add } = await workspace(t)
  const draft = await add('tour.mp4')
  const release = await store.release(id, draft.id)
  const cover = await add('page.png', 'asset')
  const canonical = 'https://www.canva.com/d/Abc_123-X'
  const editUrl = canonical + '/?token=private#fragment'
  const updated = await store.update(id, {
    options: [{ fileId: cover.id, title: 'Page 1', source: 'canva', editUrl, page: 1 }]
  })
  assert.equal(updated.options[0].editUrl, canonical)
  const saved = await store.updateRelease(
    id,
    release.id,
    { canvaUrl: editUrl, thumbnailIds: [cover.id] },
    updated.revision
  )
  assert.equal(saved.canvaUrl, canonical)
  assert.doesNotMatch(
    fs.readFileSync(path.join(folder, '.storybench.json'), 'utf8'),
    /token=private|#fragment/
  )
  for (const canvaUrl of [canonical + '/view', 'https://www.canva.com.evil.test/d/abc'])
    await assert.rejects(store.deliverable(id, release.id, { canvaUrl }), { status: 400 })
})

test('Legacy draft publishing data survives and the release keeps its Canva design independently', async (t) => {
  const { store, id, folder, add, read } = await workspace(t)
  const draft = await add('old.mp4')
  const cover = await add('design.png', 'asset')
  const editUrl = 'https://www.canva.com/design/ABC/DEF/edit'
  await store.update(id, {
    options: [{ fileId: cover.id, title: 'Original', source: 'canva', editUrl }]
  })
  const manifest = path.join(folder, '.storybench.json')
  const data = JSON.parse(fs.readFileSync(manifest, 'utf8'))
  Object.assign(
    data.files.find((f) => f.id === draft.id),
    {
      description: 'Original copy',
      titles: ['Original'],
      thumbnailIds: [cover.id],
      thumbnailId: cover.id
    }
  )
  fs.writeFileSync(manifest, JSON.stringify(data))
  const staged = await store.release(id, draft.id)
  assert.equal(staged.canvaUrl, editUrl)
  assert.equal(await read(staged.descriptionId), 'Original copy')
  assert.equal(await read(staged.thumbnailId), 'design.png')
  await store.update(id, { options: [] })
  assert.equal((await store.get(id)).files.find((f) => f.id === staged.id).canvaUrl, editUrl)
  for (const canvaUrl of [
    'https://canva.link.evil.test/abc',
    'javascript:alert(1)',
    'https://user@www.canva.com/design/ABC/edit',
    'https://www.canva.com/design/ABC/view'
  ])
    await assert.rejects(store.deliverable(id, staged.id, { canvaUrl }), { status: 400 })
  const edited = await store.deliverable(id, staged.id, {
    canvaUrl: 'https://canva.link/Abc_123?token=private#page'
  })
  assert.equal(edited.canvaUrl, 'https://canva.link/Abc_123')
  assert.equal((await store.deliverable(id, staged.id, { canvaUrl: '' })).canvaUrl, '')
  assert.ok(!fs.readFileSync(manifest, 'utf8').includes('token=private'))
})

test('retiring a release preserves its draft and package and removes it from staging until restored', async (t) => {
  const { store, id, add, read } = await workspace(t)
  const draft = await add('intro.mp4')
  const release = await store.release(id, draft.id, { description: 'Final copy' })
  const toggle = (retired, actor) => store.deliverable(id, release.id, { retired }, actor)
  await assert.rejects(toggle(true, 'agent'), /creator/)
  await toggle(true)
  const project = await store.get(id)
  const { stats } = summarizeLibraryProject(project)
  // Retiring the only staged copy brings the review version back.
  assert.equal(project.files.find((f) => f.id === draft.id).retired, false)
  assert.deepEqual([stats.active, stats.staged, stats.consumed], [1, 0, 0])
  assert.equal(await read(release.id), 'intro.mp4')
  await assert.rejects(
    store.updateRelease(id, release.id, { description: 'New' }, project.revision),
    /staged/
  )
  await assert.rejects(store.deliverable(id, release.id, { consumed: true }), /staged/)
  const restored = await toggle(false)
  assert.equal(restored.description, 'Final copy')
  // Staging it again retires the review version again.
  assert.equal((await store.get(id)).files.find((f) => f.id === draft.id).retired, true)
  assert.equal(summarizeLibraryProject(await store.get(id)).stats.staged, 1)
  await store.deliverable(id, release.id, { consumed: true })
  await assert.rejects(toggle(true), /staged/)
})

test('conflicting release formats leave an unclassified replacement unclassified', async (t) => {
  const { store, id, add } = await workspace(t)
  const cut = await add('cut.mp4')
  await store.release(id, cut.id, { format: 'short' })
  await store.deliverable(id, cut.id, { retired: false })
  await store.release(id, cut.id, { format: 'long' })
  const next = await add('cut-v2.mp4')
  const linked = await store.deliverable(id, next.id, { previousId: cut.id })
  assert.equal(linked.format, undefined)
})

test('Copy to Release retires a video review draft, keeps decks, and restores it with the last staged copy', async (t) => {
  const { store, id, add } = await workspace(t)
  const files = async () => new Map((await store.get(id)).files.map((f) => [f.id, f]))
  const cut = await add('cut.mp4')
  const short = await store.release(id, cut.id, { format: 'short' })
  assert.equal((await files()).get(cut.id).retired, true)
  assert.match((await store.history(id)).at(-1).summary, /Retired review version/)
  await store.deliverable(id, cut.id, { retired: false })
  const long = await store.release(id, cut.id, { format: 'long' })
  // Another staged copy still stands in for the review version.
  await store.deliverable(id, short.id, { retired: true })
  assert.equal((await files()).get(cut.id).retired, true)
  await store.deliverable(id, long.id, { retired: true })
  assert.equal((await files()).get(cut.id).retired, false)
  // A draft replaced by a newer draft stays retired.
  await store.deliverable(id, long.id, { retired: false })
  const next = await add('cut-v2.mp4')
  await store.deliverable(id, next.id, { previousId: cut.id })
  assert.equal((await files()).get(next.id).format, 'long')
  await store.deliverable(id, long.id, { retired: true })
  assert.equal((await files()).get(cut.id).retired, true)
  // Other review files keep their draft active.
  const still = await add('frame.png')
  await store.release(id, still.id)
  assert.equal((await files()).get(still.id).retired, false)
})
