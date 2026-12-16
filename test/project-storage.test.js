import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { Store } from '../lib/store.js'

async function setup(t, base = tmpdir()) {
  const root = fs.mkdtempSync(join(base, 'storybench-space-'))
  const store = new Store(root)
  t.after(() => {
    store.close()
    fs.rmSync(root, { recursive: true, force: true })
  })
  const owner = await store.create({ name: 'Field guide', projectOnly: true })
  const video = await store.createOutput(owner.id, { name: 'Tour', mode: 'video' })
  const storage = (action, selected) => store.projectStorage(owner.id, { action, selected })
  const source = join(root, owner.folder, 'Source', 'one.bin')
  const target = join(root, video.folder, 'Assets', 'two.bin')
  return { store, root, owner, video, storage, source, target }
}

test('Storage includes hidden pipeline work but matches only exact copies inside the project', async (t) => {
  const { store, root, owner, video, storage, source, target } = await setup(t)
  const other = await store.create({ name: 'Unrelated' })
  for (const file of [source, target, join(root, other.folder, 'Source', 'outside')])
    fs.writeFileSync(file, 'original')
  const pipeline = join(root, owner.folder, '.pipeline')
  fs.mkdirSync(pipeline)
  fs.writeFileSync(join(pipeline, 'masked'), 'differnt')
  fs.writeFileSync(join(pipeline, 'copy'), 'original')
  if (process.platform !== 'win32') fs.symlinkSync(join(root, other.folder), join(pipeline, 'link'))
  fs.linkSync(target, join(pipeline, 'hardlink'))
  const report = await storage('measure')
  assert.equal(report.groups.length, 0)
  assert.equal(report.folders.length, 2)
  assert.equal(report.totals['Video pipeline'], 24)
  const scan = await storage('scan')
  assert.equal(scan.groups.length, 1)
  assert.equal(scan.groups[0].bytes, 8)
  assert.deepEqual(scan.groups[0].paths.sort(), [
    owner.folder + '/.pipeline/copy',
    owner.folder + '/Source/one.bin'
  ])
  await assert.rejects(store.projectStorage(video.id, { action: 'measure' }), /active project/)
  await assert.rejects(storage('deduplicate', ['unreviewed']), { status: 409 })
  fs.unlinkSync(join(pipeline, 'hardlink'))
  await store.update(video.id, { archived: true })
  const archived = await storage('scan')
  assert.equal(archived.groups[0].paths.length, 3)
  await store.retireProduction(video.id, true, (await store.get(video.id)).revision)
  await assert.rejects(storage('deduplicate', [archived.groups[0].id]), { status: 409 })
  const retired = await storage('scan')
  assert.equal(retired.folders[1].retired, true)
  assert.equal(retired.groups[0].paths.length, 2)
})

test(
  'Btrfs deduplication keeps IDs, independent edits and rejects changed copies',
  { skip: process.platform !== 'linux' },
  async (t) => {
    fs.mkdirSync('test-results', { recursive: true })
    const { store, video, storage, source, target } = await setup(t, join(process.cwd(), 'test-results'))
    if (!(await storage('measure')).supported) return t.skip('Requires Btrfs and Python 3')
    const data = randomBytes(17 * 1024 * 1024 + 555)
    fs.writeFileSync(source, data)
    fs.writeFileSync(target, data)
    const before = await store.get(video.id)
    const scan = await storage('scan')
    const selected = scan.groups.map((g) => g.id)
    assert.equal(selected.length, 1)
    const identity = fs.statSync(target).ino
    assert.deepEqual(await storage('deduplicate', selected), { processed: 1, skipped: 0 })
    assert.equal(fs.statSync(target).ino, identity)
    assert.equal(fs.statSync(target).nlink, 1)
    assert.equal((await store.get(video.id)).revision, before.revision)
    assert.equal((await store.get(video.id)).files[0].id, before.files[0].id)
    assert.deepEqual(fs.readFileSync(target), data)
    await assert.rejects(storage('deduplicate', selected), { status: 409 })
    const review = await storage('scan')
    fs.writeFileSync(target, 'new cut')
    assert.deepEqual(
      await storage(
        'deduplicate',
        review.groups.map((g) => g.id)
      ),
      { processed: 0, skipped: 1 }
    )
    assert.deepEqual(fs.readFileSync(source), data)
    assert.equal(fs.readFileSync(target, 'utf8'), 'new cut')
  }
)

test('Pipeline preview limits deletion to reviewed OCR caches with unchanged inputs', async (t) => {
  const { root, owner, video, storage, store } = await setup(t)
  const base = join(root, owner.folder)
  const dir = join(base, '.pipeline/Video/series/content/2026-03-demo/privacy/work/recording')
  fs.mkdirSync(join(dir, 'masked'), { recursive: true })
  const put = (name, data = 'keep') => {
    fs.writeFileSync(name, data)
    return name
  }
  const scan = (video) =>
    JSON.stringify({
      video,
      fps: 3,
      width: 1920,
      height: 1080,
      duration: 12,
      ignore: [],
      stats: { sampled: 36 },
      frames: [{ t: 0, words: [] }]
    })
  const original = put(join(base, 'Source', 'one.mp4'))
  const mask = put(join(dir, 'source-masked.mp4'))
  const keep = [
    original,
    mask,
    put(join(dir, 'mask-boxes.json')),
    put(join(dir, 'audit-one.txt')),
    put(join(dir, 'screen-text-unknown.json'), scan('unknown.mp4')),
    put(join(dir, 'screen-text-wrong.json'), scan('one.mp4')),
    put(join(dir, 'screen-text-invalid.json'), '{bad'),
    put(join(root, video.folder, 'Release', 'approved.mp4'))
  ]
  const first = put(join(dir, 'screen-text-one.json'), scan('one.mp4'))
  const second = put(join(dir, 'masked', 'screen-text-source-masked.json'), scan('source-masked.mp4'))
  const preview = async () => (await storage('review-cache')).items
  const clear = (...items) =>
    storage(
      'clear-cache',
      items.map((f) => f.id)
    )
  const items = await preview()
  assert.equal(items.length, 2)
  assert.ok(items.every((item) => item.label === 'Screen text scan' && item.input && !item.stamp))
  await assert.rejects(storage('clear-cache', [original]), { status: 409 })
  const usable = await preview()
  fs.appendFileSync(mask, 'changed')
  await assert.rejects(clear(...usable), { status: 409 })
  assert.ok(fs.existsSync(first) && fs.existsSync(second))
  fs.utimesSync(mask, new Date(0), new Date(0))
  const both = await preview()
  assert.equal(both.length, 2)
  const selected = both.find((item) => item.input.endsWith('one.mp4'))
  assert.deepEqual(await clear(selected), { removed: 1, bytes: selected.bytes })
  assert.ok(!fs.existsSync(first) && fs.existsSync(second))
  await assert.rejects(clear(selected), { status: 409 })
  const [last] = await preview()
  fs.appendFileSync(second, 'edited')
  await assert.rejects(clear(last), { status: 409 })
  for (const path of keep) assert.ok(fs.existsSync(path))
  await store.retireProject(owner.id, true, (await store.get(owner.id)).revision)
  await assert.rejects(preview(), /active project/)
})

test('Only intact render cache pairs qualify and retirement invalidates a preview', async (t) => {
  const { store, root, video, storage } = await setup(t)
  const dir = join(root, video.folder, '.storybench-video', 'render-parts')
  fs.mkdirSync(dir, { recursive: true })
  const make = (key, data) => {
    const prefix = join(dir, key.repeat(64))
    fs.writeFileSync(prefix + '.mov', data)
    fs.writeFileSync(
      prefix + '.json',
      JSON.stringify({ size: data.length, sha256: createHash('sha256').update('part').digest('hex') })
    )
    return prefix
  }
  const good = make('a', 'part')
  const corrupt = make('b', 'edit')
  const [pair] = (await storage('review-cache')).items
  assert.equal(pair.paths.length, 2)
  assert.match(pair.paths[0], /a{64}\.mov$/)
  const retired = await store.retireProduction(video.id, true, video.revision)
  await assert.rejects(storage('clear-cache', [pair.id]), { status: 409 })
  assert.equal((await storage('review-cache')).items.length, 0)
  await store.retireProduction(video.id, false, retired.revision)
  const { items } = await storage('review-cache')
  assert.equal(items.length, 1)
  await storage('clear-cache', [items[0].id])
  for (const ext of ['.mov', '.json']) {
    assert.ok(!fs.existsSync(good + ext))
    assert.ok(fs.existsSync(corrupt + ext))
  }
})

test(
  'Cache cleanup rejects a directory replaced by a symlink',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { root, video, storage } = await setup(t)
    const dir = join(root, video.folder, '.storybench-video', 'render-parts')
    fs.mkdirSync(dir, { recursive: true })
    const key = 'c'.repeat(64)
    fs.writeFileSync(join(dir, key + '.mov'), 'part')
    fs.writeFileSync(
      join(dir, key + '.json'),
      JSON.stringify({ size: 4, sha256: createHash('sha256').update('part').digest('hex') })
    )
    const { items } = await storage('review-cache')
    fs.renameSync(dir, dir + '-outside')
    fs.symlinkSync(dir + '-outside', dir)
    await assert.rejects(storage('clear-cache', [items[0].id]), { status: 409 })
    assert.equal(fs.readFileSync(join(dir, key + '.mov'), 'utf8'), 'part')
  }
)
