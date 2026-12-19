import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { Store } from '../lib/store.js'

const hour = 3600000
const start = Date.parse('2026-03-28T15:00:00.000Z')
const ids = (rows) => rows.map((row) => row.id).sort()

async function workspace(t) {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const root = fs.mkdtempSync(join(tmpdir(), 'storybench-consumed-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const store = new Store(root)
  const { id, folder } = await store.create({ name: 'Launch', mode: 'video' })
  const add = (name, kind = 'asset') => store.addFile(id, { kind, name }, Readable.from(name))
  const draft = await add('Cut.mp4', 'draft')
  const release = await store.release(id, draft.id)
  const preview = () => store.consumption(id, release.id)
  const approve = (plan, revision = plan.revision) =>
    store.deliverable(
      id,
      release.id,
      {
        consumed: true,
        consumedAt: '2020-01-01',
        cleanupDigest: plan.digest
      },
      'user',
      revision
    )
  const path = (file) => join(store.root, folder, file.path)
  const current = async () => (await store.get(id)).files.find((file) => file.id === release.id)
  const sweep = () => new Store(root).cleanup(true, 'automatic')
  return { store, id, draft, release, add, path, preview, approve, current, sweep }
}

test('Approved cleanup waits 72 hours from marking even for a backdated publication', async (t) => {
  const { store, id, draft, release, add, path, preview, approve, sweep } = await workspace(t)
  await store.configure({ policy: { workDays: 0, automatic: false } })
  const spare = await add('Unused.webp')
  const work = await add('Render.tmp', 'work')
  const footage = await add('Original.mov', 'source')
  const thumbnail = await add('Poster.jpg')
  const captions = await add('Subtitles.srt')
  await store.deliverable(id, release.id, { thumbnailIds: [thumbnail.id], captionId: captions.id })
  const unmanaged = { path: 'Assets/External.png' }
  fs.writeFileSync(path(unmanaged), 'external')
  const plan = await preview()
  assert.ok(!plan.blocked)
  assert.ok(plan.digest)
  assert.deepEqual(ids(plan.items), ids([spare, work]))
  assert.equal(plan.bytes, spare.size + work.size)
  for (const file of [spare, work]) {
    const item = plan.items.find((row) => row.id === file.id)
    assert.equal(item.path, file.path)
    assert.equal(item.size, file.size)
  }
  const { assetCleanup } = await approve(plan)
  assert.equal(Date.parse(assetCleanup.scheduledAt), start)
  assert.equal(Date.parse(assetCleanup.dueAt), start + 72 * hour)
  assert.deepEqual(ids(assetCleanup.items), ids(plan.items))
  // Even the separate zero-day work policy must respect this grace period.
  assert.deepEqual((await store.cleanup(true)).items, [])
  t.mock.timers.tick(72 * hour - 1)
  const later = await add('New.png')
  const laterWork = await add('Later.tmp', 'work')
  await sweep()
  for (const file of [spare, work]) assert.ok(fs.existsSync(path(file)))
  t.mock.timers.tick(1)
  const removed = await sweep()
  assert.equal(removed.bytes, plan.bytes)
  for (const file of [spare, work]) assert.ok(!fs.existsSync(path(file)))
  for (const file of [draft, release, footage, thumbnail, captions, unmanaged, later, laterWork])
    assert.ok(fs.existsSync(path(file)), file.path)
  const project = await store.get(id)
  assert.ok(!project.files.find((f) => f.id === release.id).assetCleanup)
  assert.ok(!project.files.some((f) => f.id === spare.id || f.id === work.id))
  assert.equal((await sweep()).bytes, 0)
})

test('The sweep rechecks edits, hardlinks, pins and newly shared assets', async (t) => {
  const { store, id, add, path, preview, approve, sweep } = await workspace(t)
  const edited = await add('Edited.png')
  const linked = await add('Linked.jpg')
  const pinned = await add('Pinned.tmp', 'work')
  const shared = await add('Shared.txt')
  const removable = await add('Remove.png')
  const plan = await preview()
  assert.deepEqual(ids(plan.items), ids([edited, linked, pinned, shared, removable]))
  await approve(plan)
  t.mock.timers.tick(hour)
  fs.writeFileSync(path(edited), 'new content')
  const duplicate = path({ path: 'Source/Duplicate.jpg' })
  fs.linkSync(path(linked), duplicate)
  await store.pin(id, pinned.id, true)
  await store.update(id, { beats: [{ title: 'Reuse', assets: [shared.id] }] })
  t.mock.timers.tick(71 * hour)
  await sweep()
  assert.equal(fs.readFileSync(path(edited), 'utf8'), 'new content')
  assert.equal(fs.readFileSync(duplicate, 'utf8'), linked.name)
  for (const file of [linked, pinned, shared])
    assert.equal(fs.readFileSync(path(file), 'utf8'), file.name)
  assert.ok(!fs.existsSync(path(removable)))
  assert.deepEqual((await store.get(id)).beats[0].assets, [shared.id])
})

test('Other staged releases block both approval and previously scheduled cleanup', async (t) => {
  const { store, id, draft, add, path, preview, approve, sweep } = await workspace(t)
  const asset = await add('Shared.png')
  await store.deliverable(id, draft.id, { retired: false })
  const other = await store.release(id, draft.id)
  const blocked = await preview()
  assert.ok(blocked.blocked)
  assert.deepEqual(blocked.items, [])
  await store.deliverable(id, other.id, { consumed: true })
  const plan = await preview()
  assert.deepEqual(ids(plan.items), [asset.id])
  await approve(plan)
  await store.deliverable(id, other.id, { consumed: false })
  t.mock.timers.tick(72 * hour)
  await sweep()
  assert.ok(fs.existsSync(path(asset)))
})

test('Replacing the consumed video invalidates cleanup of its earlier assets', async (t) => {
  const { release, add, path, preview, approve, current, sweep } = await workspace(t)
  const file = await add('Keep.png')
  await approve(await preview())
  fs.writeFileSync(path(release), 'Replacement video')
  t.mock.timers.tick(72 * hour)
  assert.equal((await sweep()).bytes, 0)
  assert.ok(!(await current()).assetCleanup)
  assert.ok(fs.existsSync(path(file)))
})

for (const patch of [{ consumed: true, cleanupDigest: '' }, { consumed: false }]) {
  test((patch.consumed ? 'Cancelling cleanup' : 'Restaging') + ' revokes the approval', async (t) => {
    const { store, id, release, add, path, preview, approve, current, sweep } = await workspace(t)
    const file = await add('Keep.txt')
    await approve(await preview())
    t.mock.timers.tick(hour)
    await store.deliverable(id, release.id, patch, 'user', (await store.get(id)).revision)
    const saved = await current()
    assert.equal(saved.consumed, patch.consumed)
    assert.ok(!saved.assetCleanup)
    t.mock.timers.tick(72 * hour)
    await sweep()
    assert.ok(fs.existsSync(path(file)))
  })
}

test('Ordinary consumption and editing an older publication never opt into deletion', async (t) => {
  const { store, id, release, add, path, current, sweep, preview } = await workspace(t)
  const file = await add('Keep.png')
  await store.deliverable(id, release.id, { consumed: true, consumedAt: '2020-01-01' })
  assert.ok(!(await current()).assetCleanup)
  await assert.rejects(preview(), /staged/)
  t.mock.timers.tick(100 * hour)
  await sweep()
  await new Store(store.root).deliverable(id, release.id, {
    consumed: true,
    url: 'https://example.test/'
  })
  assert.ok(!(await current()).assetCleanup)
  t.mock.timers.tick(100 * hour)
  await sweep()
  assert.ok(fs.existsSync(path(file)))
})

test('Neither a stale revision nor a stale list of files can authorize deletion', async (t) => {
  const { store, id, add, path, preview, approve, current, sweep } = await workspace(t)
  const first = await add('First.png')
  const plan = await preview()
  await store.update(id, { brief: 'New brief' })
  await assert.rejects(approve(plan), { status: 409 })
  const second = await add('Second.png')
  const fresh = await preview()
  assert.notEqual(fresh.digest, plan.digest)
  await assert.rejects(approve(plan, fresh.revision), { status: 409 })
  const saved = await current()
  assert.ok(!saved.consumed && !saved.assetCleanup)
  t.mock.timers.tick(72 * hour)
  await sweep()
  for (const file of [first, second]) assert.ok(fs.existsSync(path(file)))
})

test('Editing the saved schedule cannot expand the approved list', async (t) => {
  const { release, add, path, preview, approve, sweep, current } = await workspace(t)
  const first = await add('Approved.png')
  const { assetCleanup } = await approve(await preview())
  for (const item of assetCleanup.items) assert.deepEqual(Object.keys(item), ['id'])
  const later = await add('Later.png')
  const manifest = path({ path: '.storybench.json' })
  const data = JSON.parse(fs.readFileSync(manifest, 'utf8'))
  const schedule = data.files.find((f) => f.id === release.id).assetCleanup
  const { id, stamp } = data.files.find((f) => f.id === later.id)
  schedule.items.push({ id, stamp })
  fs.writeFileSync(manifest, JSON.stringify(data))
  t.mock.timers.tick(72 * hour)
  assert.equal((await sweep()).bytes, 0)
  assert.ok(!(await current()).assetCleanup)
  for (const file of [first, later]) assert.equal(fs.readFileSync(path(file), 'utf8'), file.name)
})

test('Starting a Short cancels the previous deadline even if later retired', async (t) => {
  const { store, id, add, path, preview, approve, current, sweep } = await workspace(t)
  const shared = await add('Logo.png')
  await approve(await preview())
  t.mock.timers.tick(60 * hour)
  const short = await add('Short.mp4', 'draft')
  assert.ok(!(await current()).assetCleanup)
  await store.deliverable(id, short.id, { retired: true })
  t.mock.timers.tick(12 * hour)
  await sweep()
  assert.ok(fs.existsSync(path(shared)))
})

test('Independent Work retention cannot cut short the promised 72 hours', async (t) => {
  const { store, add, path, preview, approve, sweep } = await workspace(t)
  await store.configure({ policy: { automatic: true, workDays: 0 } })
  const work = await add('Temporary.txt', 'work')
  await approve(await preview())
  t.mock.timers.tick(hour)
  assert.equal((await store.cleanup()).items.length, 0)
  assert.equal((await sweep()).items.length, 0)
  assert.ok(fs.existsSync(path(work)))
  t.mock.timers.tick(71 * hour)
  assert.equal((await sweep()).items.length, 1)
  assert.ok(!fs.existsSync(path(work)))
})
