import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { Store } from '../lib/store.js'
import { cleanupCandidates } from '../lib/release-cleanup.js'

async function open(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'storybench-html-'))
  const store = new Store(root)
  t.after(async () => {
    store.close()
    await rm(root, { force: true, recursive: true })
  })
  const { id } = await store.create({ name: 'Guide', projectOnly: true })
  const assets = path.join(store.projectFolder(id), 'Assets')
  return { store, id, assets }
}

const files = (...names) => names.map((name) => new File([name], name))
const site = () =>
  files(
    'Field trip/css/site.css',
    'Field trip/Start.HTM',
    'Field trip/img/map.png',
    'Field trip/img/detail.html'
  )
const folderFiles = (project) => project.files.map((file) => file.path).sort()

test('HTML uploads preserve relative paths and allocate a new folder for each copy', async (t) => {
  const { store, id, assets } = await open(t)
  const { folder, revision } = await store.addHtmlFolder(id, site())
  assert.equal(folder, 'Assets/Field trip')
  const project = await store.get(id)
  assert.equal(project.revision, revision)
  assert.deepEqual(
    folderFiles(project),
    site()
      .map((file) => 'Assets/' + file.name)
      .sort()
  )
  for (const file of project.files) {
    assert.equal(file.kind, 'asset')
    assert.equal(await readFile(await store.path(id, file.id), 'utf8'), file.path.slice(7))
  }
  const copies = await Promise.all([
    store.addHtmlFolder(id, files('field trip/index.html')),
    store.addHtmlFolder(id, site())
  ])
  assert.equal(new Set(copies.map((copy) => copy.folder.toLowerCase())).size, 2)
  assert.equal((await readdir(assets)).length, 3)
  assert.equal(await readFile(path.join(assets, 'Field trip/Start.HTM'), 'utf8'), 'Field trip/Start.HTM')
})

test('Invalid or interrupted folders never appear in Assets', async (t) => {
  const { store, id, assets } = await open(t)
  const page = 'Guide/index.html'
  for (const paths of [
    [],
    ['index.html'],
    ['Guide/guide.txt'],
    [page, 'Elsewhere/main.js'],
    [page, page],
    [page, 'Guide/INDEX.HTML'],
    [page, 'Guide/../outside.txt'],
    [page, 'Guide/./index.js'],
    [page, 'Guide/.env'],
    [page, 'Guide/CON.js'],
    [page, 'Guide/index.html/x'],
    [page, 'Guide/img/a', 'Guide/IMG/b'],
    [page, 'Guide/Café.png', 'Guide/Cafe\u0301.png'],
    [page, 'Guide/foo\\bar.js'],
    [page, 'Guide//main.js'],
    [page, 'Guide/C:/target']
  ])
    await assert.rejects(store.addHtmlFolder(id, files(...paths)), { status: 400 })
  const broken = {
    name: 'Guide/style.css',
    stream() {
      throw Error('Interrupted')
    }
  }
  await assert.rejects(store.addHtmlFolder(id, [...files(page), broken]), /Interrupted/)
  assert.deepEqual(await readdir(assets), [])
  assert.deepEqual((await store.get(id)).files, [])
  assert.ok(
    !(await readdir(path.join(store.root, '.storybench'))).some((name) => name.startsWith('.html-'))
  )
})

test('Shared HTML and attached companion pages copy their indexed dependencies exactly once', async (t) => {
  const { store, id, assets } = await open(t)
  const video = await store.createOutput(id, { name: 'Episode', mode: 'video' })
  await store.addHtmlFolder(id, site())
  const source = path.join(store.projectFolder(id), 'Source', 'Trip')
  await rename(path.join(assets, 'Field trip'), source)
  await writeFile(path.join(source, '.secret'), 'private')
  await writeFile(path.join(assets, 'Loose.html'), 'standalone')
  const project = await store.get(id)
  const entry = project.files.find((file) => file.name === 'Start.HTM')
  const interrupted = store.copyAsset(video.id, entry.id, video.revision)
  await store.update(id, { name: 'Updated guide' })
  await assert.rejects(interrupted, { status: 409 })
  assert.deepEqual((await store.get(video.id)).files, [])
  const local = await store.copyAsset(video.id, entry.id, video.revision)
  assert.equal(local.path, 'Assets/Trip/Start.HTM')
  const production = await store.get(video.id)
  assert.equal(production.revision, local.revision)
  assert.equal(production.files.find((file) => file.id === local.id).path, local.path)
  assert.deepEqual(
    folderFiles(production),
    site()
      .map((file) => file.name.replace('Field trip', 'Assets/Trip'))
      .sort()
  )
  const child = production.files.find((file) => file.name === 'detail.html')
  await store.update(video.id, { beats: [{ title: 'Tour', assets: [child.id, local.id] }] })
  const companion = await store.createOutput(id, { name: 'Tour', mode: 'slides', sourceId: video.id })
  assert.deepEqual(folderFiles(companion), folderFiles(production))
  assert.deepEqual(
    companion.beats[0].assets.map((id) => companion.files.find((file) => file.id === id).name),
    ['detail.html', 'Start.HTM']
  )
  const second = await store.copyAsset(video.id, entry.id)
  assert.equal(second.path, 'Assets/Trip (2)/Start.HTM')
  const loose = await store.copyAsset(
    video.id,
    project.files.find((file) => file.name === 'Loose.html').id
  )
  assert.equal(loose.path, 'Assets/Loose.html')
  await writeFile(path.join(source, 'img/map.png'), 'updated')
  const copied = production.files.find((file) => file.name === 'map.png')
  assert.equal(await readFile(await store.path(video.id, copied.id), 'utf8'), 'Field trip/img/map.png')
  const release = {
    id: 'release',
    kind: 'release',
    mode: 'video',
    name: 'Tour.mp4',
    path: 'Release/Video/Tour.mp4'
  }
  production.files.push(release)
  assert.deepEqual(cleanupCandidates(production, release).files, [])
})

test('Existing links cannot redirect imports or include unindexed files', async (t) => {
  const { store, id, assets } = await open(t)
  const outside = path.join(store.root, 'outside')
  await mkdir(outside)
  await symlink(outside, path.join(assets, 'Field trip'), 'junction')
  assert.equal((await store.addHtmlFolder(id, site())).folder, 'Assets/Field trip (2)')
  await symlink(outside, path.join(assets, 'Field trip (2)', 'link'), 'junction')
  await writeFile(path.join(outside, 'secret'), 'private')
  const entry = (await store.get(id)).files.find((file) => file.name === 'Start.HTM')
  const video = await store.createOutput(id, { name: 'Episode', mode: 'video' })
  await store.copyAsset(video.id, entry.id)
  assert.equal((await store.get(video.id)).files.length, site().length)
  await rename(assets, path.join(store.projectFolder(id), 'Previous'))
  await symlink(outside, assets, 'junction')
  await assert.rejects(store.addHtmlFolder(id, site()), /real directory/)
  assert.deepEqual(await readdir(outside), ['secret'])
})
