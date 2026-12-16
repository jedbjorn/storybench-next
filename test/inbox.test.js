import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { importInbox, listInbox, stageInbox } from '../lib/inbox.js'
import { Store } from '../lib/store.js'
import { directoryLink } from './test-platform.js'

async function open(t) {
  const root = await mkdtemp(join(tmpdir(), 'storybench-inbox-'))
  const store = new Store(root)
  t.after(async () => {
    store.close()
    await rm(root, { force: true, recursive: true })
  })
  const video = await store.create({
    name: 'Field guide',
    projectOnly: true,
    initial: { name: 'Episode', mode: 'video' }
  })
  const project = video.productionId
  const deck = await store.createOutput(project, { name: 'Talk', mode: 'slides' })
  const stage = (scope, name, data = name) => stageInbox(store, scope, name, Readable.from(data))
  return {
    store,
    stage,
    project,
    video: video.id,
    deck: deck.id,
    dir: join(store.root, '.storybench', 'inbox')
  }
}

const item = ({ id }, productionId, kind = 'asset') => ({ id, productionId, kind })

test('Inbox pages expose only selected file metadata within the upload scope', async (t) => {
  const { store, stage, project, video, deck } = await open(t)
  const videoFile = await stage(video, 'Original.wav', ['one', 'two'])
  const second = await stage(video, 'Photo.jpg')
  const shared = await stage(project, 'Palette.png')
  const library = await stage('library', 'Library.txt')
  assert.match(videoFile.id, /^[a-f0-9-]{36}$/)
  assert.equal(videoFile.size, 6)
  assert.deepEqual(await listInbox(store, deck), { items: [], total: 0 })
  assert.deepEqual(await listInbox(store, project), { items: [shared], total: 1 })
  assert.deepEqual(await listInbox(store, 'library'), { items: [library], total: 1 })
  const first = await listInbox(store, video, { limit: 1 })
  const last = await listInbox(store, video, { offset: first.nextOffset })
  assert.equal(first.total, 2)
  assert.equal(first.nextOffset, 1)
  assert.equal(last.nextOffset, undefined)
  assert.deepEqual(new Set([...first.items, ...last.items]), new Set([videoFile, second]))
  assert.ok((await store.list()).projects.every((p) => !p.files.length))
  assert.equal((await store.search('Original')).total, 0)
  for (const scope of ['library', video, project]) {
    const target = scope === video ? library : videoFile
    const result = await importInbox(store, scope, [item(target, video)])
    assert.equal(result.failed, 1)
    assert.equal(JSON.stringify(result).includes(target.name), false)
  }
  assert.equal((await importInbox(store, video, [item(videoFile, deck)])).failed, 1)
  assert.equal((await importInbox(store, video, [item(videoFile, project)])).failed, 1)
  assert.equal((await importInbox(store, video, [item(videoFile, video, 'source')])).imported, 1)
  assert.equal((await importInbox(store, 'library', [item(library, project)])).imported, 1)
})

test('Project imports preserve local copies, accept shared assets and report failures per item', async (t) => {
  const { store, stage, project, video, deck } = await open(t)
  const other = await store.create({
    name: 'Elsewhere',
    projectOnly: true,
    initial: { name: 'Other', mode: 'video' }
  })
  const file = await stage(project, 'Map.png')
  const batch = await importInbox(store, project, [
    item(file, other.id),
    item(file, project, 'source'),
    item(file, video, 'draft'),
    item(file, video, 'source'),
    item(file, deck),
    item(file, project),
    item({ id: randomUUID() }, video),
    item({ id: '../private' }, video),
    { ...item(file, deck), path: '/private' },
    null
  ])
  assert.equal(batch.imported, 3)
  assert.equal(batch.failed, 7)
  assert.equal(batch.duplicates, 0)
  assert.equal(batch.items.length, 10)
  assert.equal(batch.items[3].path, 'Source/Map.png')
  assert.equal(batch.items[4].path, 'Assets/Map.png')
  assert.equal(batch.items[5].path, 'Assets/Map.png')
  assert.equal((await store.get(other.id)).files.length, 0)
  assert.equal((await store.history(video)).at(-1).actor, 'agent')
  const bytes = (index) => store.path(batch.items[index].productionId, batch.items[index].fileId)
  await writeFile(await bytes(3), 'Modified')
  for (const i of [4, 5]) assert.equal(await readFile(await bytes(i), 'utf8'), file.name)
  assert.equal((await listInbox(store, project)).total, 1)
})

test('Exact contents deduplicate across source and asset kinds, within and across batches', async (t) => {
  const { store, stage, video } = await open(t)
  const old = await store.addFile(video, { name: 'Photo.jpg', kind: 'source' }, Readable.from('abc'))
  await store.addFile(video, { name: 'Cut.mp4', kind: 'draft' }, Readable.from('xyz'))
  const copy = await stage(video, 'Renamed.jpg', 'abc')
  const changed = await stage(video, 'Photo.jpg', 'xyz')
  const repeated = await stage(video, 'Photo2.jpg', 'xyz')
  const original = await store.path(video, old.id)
  const opened = t.mock.method(fs.promises, 'open')
  const result = await importInbox(store, video, [
    item(copy, video),
    item(changed, video, 'source'),
    item(repeated, video),
    item(copy, video, 'source')
  ])
  assert.equal(result.imported, 1)
  assert.equal(result.duplicates, 3)
  assert.equal(result.failed, 0)
  assert.deepEqual(
    result.items.map((row) => row.status),
    ['duplicate', 'imported', 'duplicate', 'duplicate']
  )
  assert.equal(result.items[0].fileId, old.id)
  assert.equal(result.items[1].path, 'Source/Photo (2).jpg')
  assert.equal(result.items[2].fileId, result.items[1].fileId)
  assert.equal(opened.mock.calls.filter((call) => call.arguments[0] === original).length, 1)
  assert.equal((await importInbox(store, video, [item(repeated, video)])).duplicates, 1)
  assert.equal((await store.get(video)).files.length, 3)
})

test('Changing the staged upload during a copy prevents partial publication', async (t) => {
  const { store, stage, video, dir } = await open(t)
  const file = await stage(video, 'Interview.mp4')
  const add = store.addFile.bind(store)
  t.mock.method(store, 'addFile', (target, options, stream, actor) => {
    async function* change() {
      for await (const chunk of stream) {
        yield chunk
        await utimes(join(dir, file.id + '.data'), 1, 1)
      }
    }
    return add(target, options, change(), actor)
  })
  const result = await importInbox(store, video, [item(file, video, 'source')])
  assert.equal(result.failed, 1)
  assert.match(result.items[0].error, /Upload changed/)
  assert.deepEqual(await readdir(join(store.projectFolder(video), 'Source')), [])
})

test('Malformed batches, paths, swapped contents, expired and interrupted uploads stay out of productions', async (t) => {
  const { store, stage, video, dir } = await open(t)
  await assert.rejects(stage('../other', 'Private'), /scope/)
  await assert.rejects(stage(randomUUID(), 'Private'), /not found/)
  await assert.rejects(stage(video, '../escape'), /plain file/)
  await assert.rejects(stageInbox(store, video, 'Name', '/tmp/file'), /Select/)
  await assert.rejects(listInbox(store, video, { limit: 0 }), /page/)
  for (const batch of [[], null, Array(101).fill({})])
    await assert.rejects(importInbox(store, video, batch), /100/)
  const interrupted = Readable.from(
    (async function* () {
      yield 'part'
      throw new Error('Cancelled')
    })()
  )
  await assert.rejects(stageInbox(store, video, 'Cancelled.jpg', interrupted), /Cancelled/)
  assert.deepEqual(await readdir(dir), [])
  const stale = await stage(video, 'Expired.jpg')
  const past = new Date(Date.now() - 25 * 60 * 60 * 1000)
  for (const suffix of ['data', 'json']) await utimes(join(dir, stale.id + '.' + suffix), past, past)
  assert.equal((await listInbox(store, video)).total, 0)
  assert.deepEqual(await readdir(dir), [])
  const changed = await stage(video, 'Changed.jpg')
  await writeFile(join(dir, changed.id + '.data'), 'Different')
  assert.equal((await importInbox(store, video, [item(changed, video), item(stale, video)])).failed, 2)
  assert.equal((await store.get(video)).files.length, 0)
})

test('Inbox refuses a symbolic link to another directory', async (t) => {
  const { store, stage, video, dir } = await open(t)
  const other = join(store.root, 'outside')
  await mkdir(other)
  await symlink(other, dir, directoryLink)
  await assert.rejects(stage(video, 'Selected.txt'), /real directory/)
  await assert.rejects(listInbox(store, video), /real directory/)
  assert.deepEqual(await readdir(other), [])
})
