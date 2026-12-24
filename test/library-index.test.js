import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { start } from '../lib/server.js'
import { Store } from '../lib/store.js'

async function library(t) {
  const home = await mkdtemp(join(tmpdir(), 'storybench-index-'))
  const store = new Store(join(home, 'Library'))
  const root = store.root
  let app
  async function stop() {
    if (!app) return
    app.server.closeAllConnections()
    await new Promise((resolve) => app.server.close(resolve))
    app = null
  }
  t.after(async () => {
    await stop()
    await rm(home, { recursive: true, force: true })
  })
  async function open() {
    app = await start(root, 0, { home, env: { HOME: home, PATH: home } })
  }
  const get = (route) => fetch(app.url + route)
  async function api(route) {
    const response = await get('/api/' + route)
    const result = await response.json()
    assert.equal(response.status, 200, route + ' ' + (result.error ?? ''))
    return result
  }
  // Allow the filesystem notification to reach the server before polling again.
  async function waitForChanges(matches) {
    for (let i = 0; i < 50; i++) {
      const { projects } = await api('changes')
      if (matches(projects)) return projects
      await delay(50)
    }
    assert.fail('The server did not detect the library change')
  }
  return {
    root,
    store,
    open,
    stop,
    get,
    api,
    waitForChanges,
    add: (id, name, kind = 'asset') =>
      store.addFile(id, { kind, name, mode: 'video' }, Readable.from(name)),
    state: (id = '') => api('state?project=' + id),
    search: (q) => api('search?q=' + encodeURIComponent(q))
  }
}

test('Compact state loads only the selected production and counts releases without sidecars', async (t) => {
  const { store, add, open, state, api } = await library(t)
  const first = await store.create({ name: 'Field guide', template: 'walkthrough' })
  const second = await store.create({ name: 'Studio' })
  await add(second.id, 'Other.txt')
  const draft = await add(first.id, 'River.mp4', 'draft')
  const image = await add(first.id, 'Photo.jpg')
  await store.update(first.id, { notes: [{ fileId: draft.id, text: 'Shorten the intro' }] })
  const staged = await store.release(first.id, draft.id, { thumbnailIds: [image.id] })
  await store.deliverable(first.id, draft.id, { retired: false })
  const used = await store.release(first.id, draft.id)
  await store.deliverable(first.id, draft.id, { retired: false })
  await store.deliverable(first.id, used.id, { consumed: true })
  const full = await store.get(first.id)
  await open()
  const home = await state()
  assert.equal(home.projects.length, 2)
  for (const project of home.projects) assert.deepEqual(project.files, [])
  const { stats } = home.projects.find((p) => p.id === first.id)
  assert.equal(stats.files, full.files.length)
  assert.equal(
    stats.bytes,
    full.files.reduce((sum, f) => sum + f.size, 0)
  )
  assert.deepEqual(stats.byKind.asset, { bytes: image.size, count: 1 })
  assert.equal(stats.beats, first.beats.length)
  assert.equal(stats.active, 1)
  assert.equal(stats.open, 1)
  assert.equal(stats.staged, 1)
  assert.equal(stats.consumed, 1)
  assert.equal(stats.cover.id, draft.id)
  const { projects } = await state(first.id)
  assert.deepEqual(projects.find((p) => p.id === second.id).files, [])
  const selected = projects.find((p) => p.id === first.id)
  assert.deepEqual(selected.stats, stats)
  assert.deepEqual(selected.files, full.files)
  assert.deepEqual(selected.notes, full.notes)
  assert.ok(selected.files.some((f) => f.id === staged.thumbnailIds[0]))
  // Existing clients without a project selector still receive the full library.
  assert.ok((await api('state')).projects.every((p) => p.files.length))
})

test('Search links files and feedback to their productions and bounds the result page', async (t) => {
  const { root, store, add, open, search } = await library(t)
  const first = await store.create({ name: 'Travel' })
  const second = await store.create({ name: 'Cooking' })
  const draft = await add(first.id, 'Seaside.mp4', 'draft')
  await store.deliverable(first.id, draft.id, { title: 'Northbound' })
  await store.update(first.id, { notes: [{ fileId: draft.id, text: 'Move the lighthouse left' }] })
  const release = await store.release(first.id, draft.id, { title: 'Published cut' })
  await store.deliverable(first.id, draft.id, { retired: false })
  await store.deliverable(first.id, release.id, { consumed: true })
  const asset = await add(second.id, 'Seaside.md')
  for (let i = 0; i < 34; i++)
    await writeFile(join(root, second.folder, 'Assets', 'Ingredient-' + i + '.txt'), 'pepper')
  await open()
  const result = await search('SEASIDE')
  assert.equal(result.total, 3)
  for (const [file, project, view] of [
    [draft, first, 'review'],
    [release, first, 'release'],
    [asset, second, 'assets']
  ]) {
    const row = result.items.find((item) => item.id === file.id)
    assert.equal(row.projectId, project.id)
    assert.equal(row.projectName, project.name)
    assert.equal(row.name, file.name)
    assert.equal(row.path, file.path)
    assert.equal(row.kind, file.kind)
    assert.equal(row.mode, file.mode)
    assert.equal(row.view, view)
    assert.equal(row.targetId, file.id)
  }
  assert.equal(result.items.find((f) => f.id === release.id).consumed, true)
  const [sidecar] = (await search('description.txt')).items
  assert.equal(sidecar.id, release.descriptionId)
  assert.equal(sidecar.view, 'release')
  assert.equal(sidecar.targetId, release.id)
  const [note] = (await search('lighthouse')).items
  assert.equal(note.targetId, draft.id)
  assert.equal(note.open, 1)
  assert.equal((await search('Northbound')).items[0].title, 'Northbound')
  await store.deliverable(first.id, draft.id, { retired: true })
  assert.equal((await search('lighthouse')).total, 0)
  assert.equal((await search('Northbound')).items[0].retired, true)
  const page = await search('Ingredient')
  assert.equal(page.total, 34)
  assert.equal(page.items.length, 30)
  assert.equal(new Set(page.items.map((f) => f.id)).size, 30)
})

test('Changes and search follow external edits and concurrent writes by independent stores', async (t) => {
  const { root, store, add, open, state, search, waitForChanges } = await library(t)
  const project = await store.create({ name: 'Travel' })
  const other = await store.create({ name: 'Unrelated' })
  const original = await add(project.id, 'Original.md')
  await open()
  const initial = (await state()).projects.find((p) => p.id === project.id)
  assert.equal((await search('Original')).total, 1)
  await rename(
    join(root, project.folder, original.path),
    join(root, project.folder, 'Assets/Renamed.md')
  )
  const changed = await waitForChanges((rows) =>
    rows.some((p) => p.id === project.id && p.revision > initial.revision)
  )
  assert.equal(changed.find((p) => p.id === other.id).revision, other.revision)
  assert.equal((await search('Original')).total, 0)
  assert.equal((await search('Renamed')).total, 1)
  const writes = [1, 2, 3].map((i) =>
    new Store(root).addFile(
      project.id,
      { kind: 'asset', name: 'Parallel-' + i + '.txt' },
      Readable.from('bytes')
    )
  )
  const added = await Promise.all(writes)
  const revision = (await store.get(project.id)).revision
  await waitForChanges((rows) => rows.some((p) => p.id === project.id && p.revision === revision))
  const results = await search('Parallel')
  assert.deepEqual(results.items.map((f) => f.id).sort(), added.map((f) => f.id).sort())
  assert.equal((await state()).projects.find((p) => p.id === project.id).stats.files, 4)
})

test('A missing or invalid manifest cannot keep serving cached files', async (t) => {
  const { root, store, add, open, get, state, search, waitForChanges } = await library(t)
  const valid = await store.create({ name: 'Valid' })
  const invalid = await store.create({ name: 'Invalid' })
  const missing = await store.create({ name: 'Missing' })
  const files = []
  for (const project of [valid, invalid, missing]) files.push(await add(project.id, 'Proof.txt'))
  await open()
  assert.equal((await search('Proof')).total, 3)
  const media = (project, file) => get('/media/' + project.id + '/' + file.id)
  assert.equal(await (await media(invalid, files[1])).text(), 'Proof.txt')
  assert.equal(await (await media(missing, files[2])).text(), 'Proof.txt')
  await writeFile(join(root, invalid.folder, '.storybench.json'), '{')
  await unlink(join(root, missing.folder, '.storybench.json'))
  // Both media lookups were warm. Access must fail even before the next poll.
  assert.equal((await media(invalid, files[1])).status, 404)
  assert.equal((await media(missing, files[2])).status, 404)
  await waitForChanges((rows) => rows.length === 1 && rows[0].id === valid.id)
  const home = await state()
  assert.ok(home.warnings.some((w) => w.includes(invalid.folder)))
  assert.deepEqual(
    (await search('Proof')).items.map((item) => item.id),
    [files[0].id]
  )
})

test('A blocked cache path falls back to manifests for browsing and search', async (t) => {
  const { root, store, add, open, state, search } = await library(t)
  const project = await store.create({ name: 'Atlas' })
  const file = await add(project.id, 'Map.jpg')
  await mkdir(join(root, '.storybench', 'index.sqlite'))
  await open()
  const home = await state()
  assert.match(home.warnings.join(' '), /Library index unavailable/)
  assert.equal(home.projects[0].stats.files, 1)
  assert.equal((await state(project.id)).projects[0].files[0].id, file.id)
  assert.equal((await search('Map')).items[0].id, file.id)
})

test('Startup applies an overdue approval and removes its file from search', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { store, add, open, stop, search, state } = await library(t)
  const { id } = await store.create({ name: 'Shorts', mode: 'video' })
  const cut = await add(id, 'Final.mp4', 'draft')
  const release = await store.release(id, cut.id)
  await add(id, 'Outtake.png')
  const plan = await store.consumption(id, release.id)
  await store.deliverable(
    id,
    release.id,
    { consumed: true, cleanupDigest: plan.digest },
    'user',
    plan.revision
  )
  await open()
  assert.equal((await search('Outtake')).total, 1)
  await stop()
  t.mock.timers.tick(80 * 3600000)
  await open()
  assert.equal((await search('Outtake')).total, 0)
  const video = (await state(id)).projects[0].files.find((f) => f.id === release.id)
  assert.equal(video.consumed, true)
  assert.equal(video.assetCleanup, undefined)
})

test('Restart rebuilds a discarded SQLite index and tolerates invalid cache bytes', async (t) => {
  const { root, store, add, open, stop, state, search } = await library(t)
  const project = await store.create({ name: 'Series' })
  const asset = await add(project.id, 'Soundtrack.wav')
  const index = join(root, '.storybench', 'index.sqlite')
  const manifest = join(root, project.folder, '.storybench.json')
  const original = await readFile(manifest)
  async function verify() {
    await open()
    assert.equal((await state()).projects[0].stats.files, 1)
    const [item] = (await search('soundtrack')).items
    assert.equal(item.id, asset.id)
    assert.equal(item.name, asset.name)
    await stop()
    assert.deepEqual(await readFile(manifest), original)
  }
  await verify()
  assert.equal((await readFile(index)).subarray(0, 15).toString(), 'SQLite format 3')
  await unlink(index)
  await verify()
  assert.equal((await readFile(index)).subarray(0, 15).toString(), 'SQLite format 3')
  // A stale row in an otherwise valid database is not authoritative either.
  const db = new DatabaseSync(index)
  try {
    const stale = JSON.stringify({ id: asset.id, name: 'Stale.wav' })
    assert.equal(db.prepare('UPDATE files SET data=? WHERE id=?').run(stale, asset.id).changes, 1)
  } finally {
    db.close()
  }
  await verify()
  await writeFile(index, 'not a database')
  await verify()
})

for (const indexed of [true, false]) {
  test(
    'Scope, production status and file format apply before the result cap ' +
      (indexed ? 'with SQLite' : 'without SQLite'),
    async (t) => {
      const { store, root, add, open, get, api, state, search } = await library(t)
      const project = await store.create({ name: 'Field guide', projectOnly: true })
      const child = (name, mode = 'video') => store.createOutput(project.id, { name, mode })
      const short = await child('Brief')
      const shortDraft = await add(short.id, 'River.mp4', 'draft')
      const release = await store.release(short.id, shortDraft.id, { title: 'The current' })
      await store.deliverable(short.id, shortDraft.id, { retired: false })
      const img = await add(short.id, 'River.png')
      await add(project.id, 'River.txt')
      const deck = await child('Talk', 'slides')
      const pdf = await store.addFile(
        deck.id,
        { name: 'River.pdf', kind: 'draft', mode: 'slides' },
        Readable.from('pdf')
      )
      const archive = await child('Archive')
      await add(archive.id, 'River.md')
      await store.update(archive.id, { archived: true })
      const other = await child('Long')
      for (let i = 0; i < 35; i++)
        await writeFile(join(root, other.folder, 'Assets', 'River-' + i + '.log'), 'other')
      if (!indexed) await mkdir(join(root, '.storybench', 'index.sqlite'))
      await open()
      const find = (scope, status = '', query = 'river') =>
        api('search?q=' + query + '&scope=' + scope + '&status=' + status)
      assert.equal((await search('River')).total, 41)
      assert.equal((await find('productions')).total, 39)
      assert.equal((await find('videos')).total, 38)
      assert.equal((await find('shorts')).total, 0)
      assert.equal((await find('decks')).items[0].id, pdf.id)
      const update = (patch) => store.deliverable(short.id, release.id, patch)
      await update({ format: 'short' })
      const rows = await state()
      const stats = rows.projects.find((p) => p.id === short.id).stats
      assert.deepEqual(Object.keys(stats.browse), ['shorts'])
      assert.equal(stats.browse.shorts.active, 1)
      assert.equal(stats.browse.shorts.staged, 1)
      assert.deepEqual((await state(short.id)).projects.find((p) => p.id === short.id).stats, stats)
      const result = await find('shorts', 'published')
      assert.deepEqual(
        result.items.map((row) => row.id).sort(),
        [shortDraft.id, release.id, img.id].sort()
      )
      assert.equal((await find('shorts', 'review', 'iv')).total, 0)
      assert.equal((await find('shorts', 'published', 'iv')).total, 3)
      assert.equal((await find('videos')).total, 35)
      assert.equal((await find('shorts', 'consumed')).total, 0)
      await update({ consumed: true })
      assert.equal((await find('shorts', 'published')).total, 0)
      assert.equal((await find('productions', 'consumed')).total, 3)
      assert.equal((await find('shorts', 'published,consumed')).total, 3)
      assert.equal((await find('shorts', 'retired')).total, 0)
      const long = await add(short.id, 'Riverbank.mp4', 'draft')
      await store.release(short.id, long.id, { format: 'long', title: 'Upstream' })
      await store.deliverable(short.id, long.id, { retired: false })
      assert.equal((await find('productions', 'published')).total, 5)
      assert.equal((await find('videos', 'consumed')).total, 0)
      assert.equal((await find('shorts', 'consumed')).total, 3)
      assert.equal((await find('shorts', 'consumed', 'titles.txt')).items[0].targetId, release.id)
      assert.equal((await find('videos', 'published', 'titles.txt')).total, 1)
      await store.deliverable(short.id, shortDraft.id, { retired: true })
      assert.equal((await find('shorts')).total, 2)
      assert.equal((await get('/api/search?q=river&scope=unknown')).status, 400)
      assert.equal((await get('/api/search?q=river&scope=videos&status=published,unknown')).status, 400)
      await store.retireProject(project.id, true, (await store.get(project.id)).revision)
      assert.equal((await find('productions')).total, 0)
    }
  )
}
