import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { Store } from '../lib/store.js'

// These Store-level probes complement the frozen HTTP library suite. They run
// against the same JS and Rust paths as the frozen direct tests.
async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'catalog-'))
  const stores = []
  const open = () => {
    const store = new Store(root)
    stores.push(store)
    return store
  }
  t.after(async () => {
    for (const store of stores) store.close()
    await rm(root, { force: true, recursive: true })
  })
  return { root, store: open(), open }
}

const add = (store, id, name, kind = 'asset') =>
  store.addFile(id, { kind, name, mode: 'video' }, Readable.from(name))
const row = (state, id) => state.projects.find((project) => project.id === id)

test('Store catalog serves compact rows and expands the selected production and its project', async (t) => {
  const { store } = await workspace(t)
  const project = await store.create({ name: 'Guide', projectOnly: true })
  const video = await store.createOutput(project.id, { name: 'Episode', mode: 'video' })
  const other = await store.create({ name: 'Other' })
  const shared = await add(store, project.id, 'Map.txt')
  const cut = await add(store, video.id, 'Cut.mp4', 'draft')
  const local = await add(store, other.id, 'Local.txt')
  const release = await store.release(video.id, cut.id)
  await store.deliverable(video.id, release.id, { consumed: true })
  const home = await store.catalog()
  assert.equal(home.projects.length, 3)
  for (const item of home.projects) assert.deepEqual(item.files, [])
  const full = await store.get(video.id)
  assert.equal(row(home, video.id).stats.files, full.files.length)
  assert.equal(row(home, video.id).stats.consumed, 1)
  const selected = await store.catalog(video.id)
  assert.deepEqual(row(selected, video.id).files, full.files)
  assert.deepEqual(row(selected, video.id).stats, row(home, video.id).stats)
  assert.deepEqual(
    row(selected, project.id).files.map(({ id }) => id),
    [shared.id]
  )
  assert.deepEqual(row(selected, other.id).files, [])
  assert.equal(await readFile(await store.path(other.id, local.id), 'utf8'), local.name)
})

test('Store search links notes and sidecars, filters scope, and bounds the result page', async (t) => {
  const { store, root } = await workspace(t)
  const video = await store.create({ name: 'Episode' })
  const other = await store.create({ name: 'Other' })
  const draft = await add(store, video.id, 'Shore.mp4', 'draft')
  await store.update(video.id, { notes: [{ fileId: draft.id, text: 'Move the lighthouse left' }] })
  const release = await store.release(video.id, draft.id, { title: 'Published cut' })
  await store.deliverable(video.id, draft.id, { retired: false })
  await store.deliverable(video.id, release.id, { consumed: true, format: 'long' })
  const asset = await add(store, other.id, 'Shore.md')
  const { items, total } = await store.search('SHORE')
  assert.equal(total, 3)
  for (const [file, projectId, view] of [
    [draft, video.id, 'review'],
    [release, video.id, 'release'],
    [asset, other.id, 'assets']
  ]) {
    const match = items.find(({ id }) => id === file.id)
    assert.equal(match.targetId, file.id)
    assert.equal(match.projectId, projectId)
    assert.equal(match.view, view)
  }
  assert.equal((await store.search('description.txt')).items[0].targetId, release.id)
  const [note] = (await store.search('lighthouse')).items
  assert.equal(note.targetId, draft.id)
  assert.equal(note.open, 1)
  assert.equal((await store.search('shore', 'decks')).total, 0)
  for (let i = 0; i < 34; i++)
    await writeFile(join(root, other.folder, 'Assets', 'Ingredient-' + i + '.txt'), 'pepper')
  const page = await store.search('Ingredient')
  assert.equal(page.total, 34)
  assert.equal(page.items.length, 30)
  assert.equal(new Set(page.items.map(({ id }) => id)).size, 30)
})

test('Warm catalog sees independent writes, external renames, and an unavailable index', async (t) => {
  const { store, root, open } = await workspace(t)
  const project = await store.create({ name: 'Atlas' })
  const file = await add(store, project.id, 'Origin.txt')
  assert.equal((await store.search('Origin')).items[0].id, file.id)
  const target = join(root, project.folder, 'Assets/Destination.txt')
  await rename(await store.path(project.id, file.id), target)
  assert.equal((await store.search('Origin')).total, 0)
  assert.equal((await store.search('Destination')).total, 1)
  const peers = [open(), open(), open()]
  const added = await Promise.all(
    peers.map((peer, i) => add(peer, project.id, 'Parallel-' + i + '.txt'))
  )
  assert.deepEqual(
    (await store.search('Parallel')).items.map(({ id }) => id).sort(),
    added.map(({ id }) => id).sort()
  )
  assert.equal(row(await store.catalog(), project.id).stats.files, 4)
  for (const session of [store, ...peers]) session.close()
  const index = join(root, '.storybench', 'index.sqlite')
  await rename(index, index + '.retired')
  await mkdir(index)
  const fallback = open()
  assert.match((await fallback.catalog()).warnings.join(' '), /Library index unavailable/)
  assert.equal((await fallback.search('Destination')).items[0].path, 'Assets/Destination.txt')
  await rm(index, { recursive: true })
  await writeFile(index, 'invalid SQLite bytes')
  fallback.close()
  assert.equal((await open().search('Parallel')).total, 3)
})

test('Warm file lookup rejects missing and invalid manifests with the frozen status', async (t) => {
  const { store, root } = await workspace(t)
  const invalid = await store.create({ name: 'Invalid' })
  const missing = await store.create({ name: 'Missing' })
  const a = await add(store, invalid.id, 'Proof.txt')
  const b = await add(store, missing.id, 'Proof.txt')
  for (const [project, file] of [
    [invalid, a],
    [missing, b]
  ])
    assert.equal(await readFile(await store.path(project.id, file.id), 'utf8'), 'Proof.txt')
  assert.equal((await store.search('Proof')).total, 2)
  await writeFile(join(root, invalid.folder, '.storybench.json'), '{')
  await unlink(join(root, missing.folder, '.storybench.json'))
  await assert.rejects(store.path(invalid.id, a.id), { status: 404, statusCode: 404 })
  await assert.rejects(store.path(missing.id, b.id), { status: 404, statusCode: 404 })
  assert.equal((await store.search('Proof')).total, 0)
  assert.match((await store.catalog()).warnings.join(' '), /Invalid/)
  await assert.rejects(store.search('Proof', 'unknown'), { status: 400, statusCode: 400 })
})

test(
  'Opening an existing regular file preserves the POSIX error code',
  {
    skip: process.platform === 'win32'
  },
  async (t) => {
    const { root } = await workspace(t)
    const file = join(root, 'regular.txt')
    await writeFile(file, 'original')
    assert.throws(() => new Store(file), { code: 'EEXIST' })
    assert.equal(await readFile(file, 'utf8'), 'original')
  }
)
