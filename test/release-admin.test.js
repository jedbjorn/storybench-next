import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { Store } from '../lib/store.js'
import { releaseInfo, releaseList, editReleases } from '../lib/release-admin.js'

async function open(t) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'storybench-admin-'))
  const store = new Store(root)
  t.after(() => {
    store.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const { id } = await store.create({ name: 'Season', mode: 'video' })
  const upload = (name, kind = 'release', mode = 'video') =>
    store.addFile(id, { kind, name, ...(kind !== 'asset' && { mode }) }, Readable.from(name))
  const read = async (fileId) => fs.readFileSync(await store.path(id, fileId), 'utf8')
  return { store, id, upload, read }
}

test('release inventory pages through primary files and reports outstanding publishing work', async (t) => {
  const { store, id, upload } = await open(t)
  const draft = await upload('Unreleased.mp4', 'draft')
  const film = await upload('Movie.mp4')
  const clip = await upload('Clip.webm')
  const deck = await upload('Talk.pdf', 'release', 'slides')
  await upload('notes.txt')
  await store.deliverable(id, clip.id, { consumed: true, format: 'short' })
  assert.equal(releaseInfo(draft), undefined)
  const first = await releaseList(store, id, { limit: 1 })
  assert.equal(first.total, 3)
  assert.equal(first.nextOffset, 1)
  assert.equal(first.items[0].fileId, film.id)
  assert.equal(first.items[0].format, 'unclassified')
  assert.deepEqual(first.items[0].missing, ['titles', 'description', 'thumbnailIds'])
  const last = await releaseList(store, id, { offset: first.nextOffset, state: 'staged' })
  assert.equal(last.total, 2)
  assert.equal(last.nextOffset, undefined)
  assert.equal(last.items[0].fileId, deck.id)
  assert.equal(last.items[0].format, 'presentation')
  assert.deepEqual(last.items[0].missing, [])
  const used = await releaseList(store, id, { state: 'consumed' })
  assert.equal(used.total, 1)
  assert.equal(used.items[0].fileId, clip.id)
  assert.equal(used.items[0].format, 'short')
  assert.equal(used.items[0].releaseState, 'consumed')
  await store.deliverable(id, deck.id, { retired: true })
  assert.equal((await releaseList(store, id, { state: 'staged' })).total, 1)
  const retired = await releaseList(store, id, { state: 'retired' })
  assert.equal(retired.items[0].fileId, deck.id)
  assert.equal(retired.items[0].releaseState, 'retired')
  await assert.rejects(releaseList(store, id, { limit: 101 }))
  await assert.rejects(releaseList(store, id, { offset: -1 }))
  await assert.rejects(releaseList(store, id, { state: 'draft' }))
})

test('one revision records a batch with independent metadata, package copies and creator choices', async (t) => {
  const { store, id, upload, read } = await open(t)
  const film = await upload('Film.mp4')
  const clip = await upload('Teaser.mov')
  const deck = await upload('Pitch.pdf', 'release', 'slides')
  const image = await upload('Cover.png', 'asset')
  const captions = await upload('Words.vtt', 'asset')
  const chosen = await store.deliverable(id, film.id, {
    title: 'The premiere',
    thumbnailIds: [image.id],
    thumbnailId: image.id
  })
  const { revision } = await releaseList(store, id)
  const edits = [
    {
      fileId: film.id,
      format: 'long',
      titles: ['A', 'B', 'C'],
      description: 'Premiere',
      canvaUrl: 'https://canva.link/premiere',
      captionId: captions.id
    },
    { fileId: clip.id, format: 'short', tags: ['teaser'], thumbnailIds: [image.id] },
    { fileId: deck.id, format: 'presentation', tags: ['pitch'] }
  ]
  const result = await editReleases(store, id, revision, edits)
  assert.equal(result.productionId, id)
  assert.equal(result.revision, revision + 1)
  assert.equal(result.updated, 3)
  // An editable design alone doesn't put the exported images in the package.
  assert.equal(result.items[0].hasCanva, true)
  assert.deepEqual(result.items[0].missing, ['thumbnailIds'])
  assert.equal(result.items[0].title, chosen.title)
  assert.equal(result.items[0].thumbnailId, chosen.thumbnailId)
  assert.notEqual(result.items[0].captionId, captions.id)
  assert.equal(await read(result.items[0].captionId), 'Words.vtt')
  assert.equal(await read(film.titlesId), 'The premiere\nA\nB\nC')
  assert.equal(await read(film.descriptionId), 'Premiere')
  assert.equal(await read(clip.descriptionId), '')
  assert.equal(result.items[1].thumbnailCount, 1)
  assert.deepEqual(
    result.items.map((file) => file.format),
    ['long', 'short', 'presentation']
  )
  assert.deepEqual(
    result.items.map((file) => file.tags),
    [[], ['teaser'], ['pitch']]
  )
  assert.deepEqual((await releaseList(store, id)).items, result.items)
  assert.deepEqual(
    (await store.history(id, revision)).map((h) => h.actor),
    ['agent']
  )
  await assert.rejects(editReleases(store, id, revision, edits), { status: 409 })
  const updated = await store.updateRelease(
    id,
    film.id,
    { format: 'short', tags: ['short'] },
    result.revision
  )
  assert.equal(updated.format, 'short')
  assert.deepEqual(updated.tags, ['short'])
  assert.equal(updated.thumbnailId, chosen.thumbnailId)
})

test('invalid edits and outside changes reject the whole batch before any package is modified', async (t) => {
  const { store, id, upload, read } = await open(t)
  const film = await upload('Film.mp4')
  const next = await upload('Next.mov')
  const image = await upload('Original.png', 'asset')
  const used = await upload('Used.mp4')
  const draft = await upload('Draft.mp4', 'draft')
  const deck = await upload('Deck.pdf', 'release', 'slides')
  await store.deliverable(id, used.id, { consumed: true })
  await store.deliverable(id, next.id, { thumbnailIds: [image.id], thumbnailId: image.id })
  fs.writeFileSync(await store.path(id, next.descriptionId), 'Outside edit')
  const { revision } = await releaseList(store, id)
  const first = { fileId: film.id, titles: ['One'], thumbnailIds: [image.id] }
  const attempt = (items) => editReleases(store, id, revision, items)
  for (const change of [
    { title: 'Choose' },
    { thumbnailId: image.id },
    { thumbnailIds: [] },
    { consumed: true },
    { url: 'https://example.com' },
    { retired: true },
    { format: 'presentation' },
    { canvaUrl: 'https://example.com' },
    { tags: ['one', 'one'] },
    { captionId: image.id },
    { fileId: film.id, format: 'short' },
    { fileId: film.titlesId, tags: ['sidecar'] },
    { fileId: used.id, format: 'short' },
    { fileId: draft.id, format: 'long' },
    { fileId: deck.id, description: 'Not video' },
    { fileId: 'missing', format: 'long' },
    {}
  ])
    await assert.rejects(attempt([first, { fileId: next.id, ...change }]))
  await assert.rejects(
    attempt([first, { fileId: next.id, description: 'Replace' }]),
    /outside Storybench/
  )
  await assert.rejects(attempt([]), /1–100/)
  await assert.rejects(attempt(Array(101).fill(first)), /1–100/)
  await assert.rejects(editReleases(store, id, undefined, [first]), /revision/)
  assert.equal(await read(film.titlesId), 'Film.mp4')
  assert.equal(await read(next.descriptionId), 'Outside edit')
  assert.equal((await store.get(id)).revision, revision)
  await attempt([{ fileId: next.id, format: 'long', tags: ['season'] }])
  assert.equal(await read(next.descriptionId), 'Outside edit')
})

test('project asset and brief edits carry agent attribution, release scope keeps both IDs', async (t) => {
  const { store } = await open(t)
  const parent = await store.create({ name: 'Launch', projectOnly: true })
  const video = await store.createOutput(parent.id, { name: 'Trailer', mode: 'video' })
  await store.projectBrief(parent.id, { brief: 'Premiere', previous: '' }, 'agent')
  assert.equal((await store.history(parent.id)).at(-1).actor, 'agent')
  const asset = await store.addFile(
    parent.id,
    { kind: 'asset', name: 'Still.jpg' },
    Readable.from('photo')
  )
  await store.copyAsset(video.id, asset.id, video.revision, 'agent')
  assert.equal((await store.history(video.id)).at(-1).actor, 'agent')
  const list = await releaseList(store, video.id)
  assert.equal(list.productionId, video.id)
  assert.equal(list.projectId, parent.id)
  await assert.rejects(releaseList(store, parent.id), /production/)
})

test('a late attachment copy failure discards staged copies and text across the batch', async (t) => {
  const { store, id, upload, read } = await open(t)
  const first = await upload('First.mov')
  const last = await upload('Last.mov')
  const image = await upload('Cover.png', 'asset')
  const captions = await upload('Words.srt', 'asset')
  const before = await store.get(id)
  const copy = fs.copyFileSync
  t.mock.method(fs, 'copyFileSync', (source, ...rest) => {
    if (source.endsWith('Words.srt')) throw Error('Copy interrupted')
    return copy(source, ...rest)
  })
  await assert.rejects(
    editReleases(store, id, before.revision, [
      { fileId: first.id, description: 'Opening', thumbnailIds: [image.id] },
      { fileId: last.id, titles: ['Closing'], captionId: captions.id }
    ]),
    /Copy interrupted/
  )
  assert.equal(await read(first.descriptionId), '')
  assert.equal(await read(last.titlesId), 'Last.mov')
  assert.deepEqual(await store.get(id), before)
  for (const item of [first, last]) {
    const dir = path.dirname(await store.path(id, item.id))
    assert.ok(!fs.readdirSync(dir).some((name) => name.startsWith('.release-')))
  }
})
