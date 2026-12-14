import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { Store } from '../lib/store.js'

async function workspace(t) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'storybench-release-upload-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = new Store(root)
  const { id, folder } = await store.create({ name: 'Launch', mode: 'video' })
  const upload = (name, bytes, mode) =>
    store.addFile(id, { kind: 'release', name, mode }, Readable.from(bytes))
  const read = async (fileId) => fs.readFileSync(await store.path(id, fileId), 'utf8')
  return { store, id, folder: path.join(store.root, folder), upload, read }
}

test('Direct video uploads each create an independent, editable release in one revision', async (t) => {
  const { store, id, upload, read } = await workspace(t)
  const initial = await store.get(id)
  const first = await upload('Tour.MP4', 'first')
  assert.equal(first.revision, initial.revision + 1)
  assert.equal(first.path, 'Release/Video/Tour/Tour.MP4')
  assert.equal(first.packaged, true)
  assert.equal(first.sourceId, undefined)
  assert.equal(await read(first.id), 'first')
  assert.equal(await read(first.titlesId), 'Tour.MP4')
  assert.equal(await read(first.descriptionId), '')
  const next = await upload('Tour.MP4', 'next', 'video')
  assert.equal(next.path, 'Release/Video/Tour (2)/Tour.MP4')
  assert.equal(next.revision, first.revision + 1)
  const project = await new Store(store.root).get(id)
  assert.equal(project.revision, next.revision)
  assert.equal(project.files.length, 6)
  assert.ok(project.files.every((file) => file.managed && !Object.hasOwn(file, 'revision')))
  const patch = { title: 'The tour', description: 'Studio highlights' }
  await assert.rejects(store.deliverable(id, first.id, patch, 'user', first.revision), { status: 409 })
  await store.deliverable(id, first.id, patch, 'user', next.revision)
  assert.equal(await read(first.titlesId), patch.title)
  assert.equal(await read(first.descriptionId), patch.description)
  assert.equal(await read(next.id), 'next')
  assert.equal(await read(next.titlesId), 'Tour.MP4')
  assert.equal(await read(next.descriptionId), '')
  const image = await store.addFile(id, { kind: 'asset', name: 'cover.jpg' }, Readable.from('cover'))
  const updated = await store.updateRelease(id, next.id, { thumbnailIds: [image.id] }, image.revision)
  assert.notEqual(updated.thumbnailIds[0], image.id)
  assert.equal(await read(updated.thumbnailIds[0]), 'cover')
  assert.equal((await store.get(id)).files.at(-1).path, 'Release/Video/Tour (2)/cover.jpg')
})

test('In-place registration, standalone uploads and agent restrictions preserve existing files', async (t) => {
  const { store, id, folder, upload, read } = await workspace(t)
  const source = path.join(folder, 'Release/Video/original.mov')
  fs.writeFileSync(source, 'original')
  const [discovered] = (await store.get(id)).files
  const registered = await store.addFile(id, { kind: 'release' }, source, 'agent')
  assert.equal(registered.id, discovered.id)
  assert.equal(registered.path, 'Release/Video/original.mov')
  assert.equal(registered.packaged, undefined)
  assert.equal(registered.revision, undefined)
  for (const input of [source, Readable.from('bytes')]) {
    await assert.rejects(
      store.addFile(id, { kind: 'release', name: 'copy.mov' }, input, 'agent'),
      /creator/
    )
  }
  assert.deepEqual(fs.readdirSync(path.dirname(source)), ['original.mov'])
  const captions = await upload('captions.srt', 'text')
  const slides = await upload('demo.mp4', 'slides', 'slides')
  assert.equal(captions.path, 'Release/Video/captions.srt')
  assert.equal(slides.path, 'Release/Slides/demo.mp4')
  assert.equal(slides.revision, captions.revision + 1)
  assert.equal((await store.get(id)).files.length, 3)
  assert.equal(await read(registered.id), 'original')
})

test('A failed description write leaves no partial upload or release record', async (t) => {
  const { store, id, folder, upload } = await workspace(t)
  const before = await store.get(id)
  const write = fs.writeFileSync
  t.mock.method(fs, 'writeFileSync', (file, ...args) => {
    if (path.basename(file) === 'description.txt') throw Error('Disk full')
    return write(file, ...args)
  })
  await assert.rejects(upload('Film.webm', 'movie'), /Disk full/)
  assert.deepEqual(fs.readdirSync(path.join(folder, 'Release/Video')), [])
  assert.deepEqual(await store.get(id), before)
})
