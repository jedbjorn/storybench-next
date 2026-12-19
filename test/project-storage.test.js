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

test('Approved cuts unlock episode work and the original behind a scanned, audited mask', async (t) => {
  const { root, owner, video, storage, store } = await setup(t)
  const base = join(root, owner.folder)
  const ep = join(base, '.pipeline/Video/series/content/2026-03-demo')
  const dir = join(ep, 'privacy/work/rec')
  fs.mkdirSync(join(dir, 'masked'), { recursive: true })
  fs.mkdirSync(join(ep, 'work/joins'), { recursive: true })
  fs.mkdirSync(join(ep, 'edit'), { recursive: true })
  fs.mkdirSync(join(base, 'Source'), { recursive: true })
  const past = (file, day) => fs.utimesSync(file, new Date(2026, 0, day), new Date(2026, 0, day))
  const put = (file, data, day) => {
    fs.writeFileSync(file, data)
    if (day) past(file, day)
    return file
  }
  const scan = (video, duration = 12) =>
    JSON.stringify({
      video,
      fps: 3,
      width: 1920,
      height: 1080,
      duration,
      ignore: [],
      stats: { sampled: 36 },
      frames: [{ t: 0, words: [] }]
    })
  const raw = put(join(base, 'Source', 'rec.mp4'), 'unredacted recording', 1)
  const master = put(join(dir, 'source-masked.mp4'), 'masked master', 2)
  const rawScan = put(join(dir, 'screen-text-rec.json'), scan('rec.mp4'), 3)
  const maskedScan = put(
    join(dir, 'masked', 'screen-text-source-masked.json'),
    scan('source-masked.mp4'),
    3
  )
  const audit = put(join(dir, 'audit-rec.txt'), 'clean', 3)
  const render = put(join(ep, 'rough-cut-v1.mp4'), 'the approved cut', 4)
  const cut = put(join(ep, 'work', 'cut.mp4'), 'cut', 4)
  const audio = put(join(ep, 'work', 'audio.wav'), 'audio', 4)
  const join1 = put(join(ep, 'work', 'joins', 'seg-001.mkv'), 'seg', 4)
  const keep = [
    master,
    maskedScan,
    audit,
    render,
    put(join(ep, 'work', 'transcript.json'), '{}', 4),
    put(join(ep, 'work', 'joins', 'source-masked.mp4'), 'older master', 4),
    put(join(ep, 'edit', 'paper-edit.json'), '[]', 4)
  ]
  const labels = async () => (await storage('review-cache')).items.map((item) => item.label).sort()
  assert.deepEqual(await labels(), ['Screen text scan', 'Screen text scan'])

  // Nothing beyond rebuildable scans is offered until a matching cut is released.
  fs.mkdirSync(join(root, video.folder, 'Release', 'Video'), { recursive: true })
  const release = put(join(root, video.folder, 'Release', 'Video', 'final.mp4'), 'the approved cut')
  await store.get(video.id)
  const items = (await storage('review-cache')).items
  const original = items.find((item) => item.label === 'Original recording')
  const work = items.find((item) => item.label === 'Episode work files')
  assert.ok(original && work)
  assert.deepEqual(original.paths.map((p) => p.split('/').pop()).sort(), [
    'rec.mp4',
    'screen-text-rec.json'
  ])
  assert.ok(original.input.endsWith('privacy/work/rec/source-masked.mp4'))
  assert.equal(original.keep, 'Keep masked master')
  assert.match(original.note, /^Approved cut · .*Release\/Video\/final\.mp4$/)
  assert.deepEqual(work.paths.map((p) => p.split('/').pop()).sort(), [
    'audio.wav',
    'cut.mp4',
    'seg-001.mkv'
  ])
  assert.ok(work.input.endsWith('Release/Video/final.mp4'))

  // A changed master invalidates the selection before anything is removed.
  const scanItem = items.find(
    (item) => item.label === 'Screen text scan' && item.input.endsWith('rec.mp4')
  )
  fs.appendFileSync(master, '!')
  await assert.rejects(storage('clear-cache', [original.id]), { status: 409 })
  assert.ok(fs.existsSync(raw) && fs.existsSync(rawScan))
  past(master, 2)

  // A pinned original stays. Mask scans that do not cover the recording do too.
  const record = (await store.get(owner.id)).files.find((file) => file.path === 'Source/rec.mp4')
  await store.pin(owner.id, record.id, true)
  assert.ok(!(await labels()).includes('Original recording'))
  await store.pin(owner.id, record.id, false)
  put(maskedScan, scan('source-masked.mp4', 30), 3)
  assert.ok(!(await labels()).includes('Original recording'))
  put(maskedScan, scan('source-masked.mp4'), 3)

  // Overlapping items remove a shared scan once.
  const again = (await storage('review-cache')).items
  const picked = again.filter(
    (item) =>
      item.label === 'Original recording' ||
      item.label === 'Episode work files' ||
      (item.label === 'Screen text scan' && item.input.endsWith('rec.mp4'))
  )
  assert.ok(scanItem && picked.length === 3)
  const result = await storage(
    'clear-cache',
    picked.map((item) => item.id)
  )
  assert.equal(result.removed, 3)
  for (const file of [raw, rawScan, cut, audio, join1]) assert.ok(!fs.existsSync(file), file)
  for (const file of [...keep, release]) assert.ok(fs.existsSync(file), file)
})

test('A later release unlocks originals masked for a shared series and retired releases do not', async (t) => {
  const { root, owner, video, storage, store } = await setup(t)
  const base = join(root, owner.folder)
  const dir = join(base, '.pipeline/Video/series/content/2026-03-series/privacy/work/rec')
  fs.mkdirSync(join(dir, 'masked'), { recursive: true })
  fs.mkdirSync(join(base, 'Source'), { recursive: true })
  const put = (file, data, day) => {
    fs.writeFileSync(file, data)
    fs.utimesSync(file, new Date(2026, 0, day), new Date(2026, 0, day))
  }
  const seal = {
    tool: 'mask.py',
    version: 2,
    source: 'rec.mp4',
    bytes: 3,
    duration: 12,
    masked: 'source-masked.mp4',
    maskedBytes: 6
  }
  put(join(base, 'Source', 'rec.mp4'), 'raw', 1)
  put(join(dir, 'source-masked.mp4'), 'masked', 2)
  put(join(dir, 'source-masked.mp4.json'), JSON.stringify(seal), 2)
  put(
    join(dir, 'masked', 'screen-text-source-masked.json'),
    JSON.stringify({
      video: 'source-masked.mp4',
      fps: 3,
      width: 1920,
      height: 1080,
      duration: 12.4,
      ignore: [],
      stats: { sampled: 36 },
      frames: [{ t: 0, words: [] }]
    }),
    3
  )
  put(join(dir, 'audit-rec.txt'), 'clean', 3)
  const originals = async () =>
    (await storage('review-cache')).items.filter((item) => item.label === 'Original recording')
  assert.equal((await originals()).length, 0)
  fs.mkdirSync(join(root, video.folder, 'Release', 'Video'), { recursive: true })
  fs.writeFileSync(join(root, video.folder, 'Release', 'Video', 'other.mp4'), 'another episode')
  const project = await store.get(video.id)
  const [found] = await originals()
  assert.match(found.note, /^Released after masking · /)
  assert.deepEqual(found.paths, [owner.folder + '/Source/rec.mp4'])
  fs.writeFileSync(join(dir, 'source-masked.mp4.json'), JSON.stringify({ ...seal, bytes: 4 }))
  assert.equal((await originals()).length, 0)
  fs.writeFileSync(join(dir, 'source-masked.mp4.json'), JSON.stringify(seal))
  const releaseFile = project.files.find((file) => file.path === 'Release/Video/other.mp4')
  assert.ok(releaseFile)
  await store.deliverable(video.id, releaseFile.id, { retired: true })
  assert.equal((await originals()).length, 0)
})
