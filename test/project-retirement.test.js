import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { Store } from '../lib/store.js'
import { start } from '../lib/server.js'
import { stageInbox } from '../lib/inbox.js'
import { chatService } from '../lib/chat.js'

const grace = 72 * 3600000
async function setup(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const home = fs.mkdtempSync(join(tmpdir(), 'storybench-retire-'))
  const store = new Store(join(home, 'Library'))
  const { root } = store
  t.after(() => {
    store.close()
    fs.rmSync(home, { recursive: true, force: true })
  })
  const owner = await store.create({ name: 'Guide', projectOnly: true, brief: 'Voice' })
  const video = await store.createOutput(owner.id, { name: 'Tour', mode: 'video' })
  await store.update(video.id, { archived: true })
  const other = await store.create({ name: 'Guide - unrelated' })
  const change = async (value) =>
    store.retireProject(owner.id, value, (await store.get(owner.id)).revision)
  return { home, root, store, owner, video, other, change }
}

test('Retirement is revision checked, reversible and separate from archiving', async (t) => {
  const { store, owner, video, change } = await setup(t)
  await assert.rejects(store.retireProject(owner.id, true, owner.revision), { status: 409 })
  await assert.rejects(store.retireProject(owner.id, true), { status: 409 })
  await assert.rejects(
    store.retireProject(video.id, true, (await store.get(video.id)).revision),
    /project/
  )
  await assert.rejects(store.update(owner.id, { retired: true }, 'agent'), /production/)
  const { revision } = await store.get(owner.id)
  await assert.rejects(store.retireProject(owner.id, true, revision, [video.id]), /Stop/)
  const retired = await change(true)
  assert.equal(Date.parse(retired.retirementDueAt), Date.now() + grace)
  assert.equal(retired.retirement, undefined)
  await assert.rejects(store.retireProject(owner.id, false, revision), { status: 409 })
  const restored = await change(false)
  assert.equal(restored.retired, false)
  assert.equal(restored.retirementDueAt, undefined)
  t.mock.timers.tick(grace)
  await store.cleanup(true, 'automatic')
  assert.equal((await store.get(video.id)).archived, true)
  assert.equal((await store.projectBrief(owner.id)).brief, 'Voice')
  const again = await change(true)
  assert.equal(Date.parse(again.retirementDueAt), Date.now() + grace)
})

test('Search excludes retired projects before limiting results, with and without SQLite', async (t) => {
  const { store, root, video, other, change } = await setup(t)
  const add = (p, name) => fs.writeFileSync(join(root, p.folder, 'Assets', name), 'original')
  add(other, 'guide.txt')
  await store.catalog()
  for (let i = 0; i < 32; i++) add(video, 'guide-' + i + '.txt')
  await store.get(video.id)
  assert.equal((await store.search('guide')).total, 33)
  const retired = await change(true)
  const rows = (await store.catalog()).projects
  assert.equal(rows.find((p) => p.id === video.id).production.retired, true)
  assert.equal(rows.find((p) => p.id === retired.id).retirementDueAt, retired.retirementDueAt)
  for (const term of ['guide', 'gu']) {
    const result = await store.search(term)
    assert.equal(result.total, 1)
    assert.equal(result.items[0].projectId, other.id)
  }
  store.close()
  const index = join(root, '.storybench', 'index.sqlite')
  fs.renameSync(index, index + '.bak')
  fs.mkdirSync(index)
  assert.equal((await store.search('guide')).total, 1)
  await change(false)
  assert.equal((await store.search('guide')).total, 33)
})

test('Only automatic cleanup removes the entire retired group after 72 hours', async (t) => {
  const { root, store, owner, video, other, change } = await setup(t)
  const deck = await store.createOutput(owner.id, { name: 'Talk', mode: 'slides' })
  for (const kind of ['source', 'draft', 'work', 'release', 'asset']) {
    const file = await store.addFile(
      video.id,
      { kind, name: kind + '.mp4', mode: 'video' },
      Readable.from(kind)
    )
    await store.pin(video.id, file.id, true)
  }
  await store.addFile(deck.id, { kind: 'work', name: 'work.txt' }, Readable.from('work'))
  await store.configure({ policy: { automatic: true, workDays: 0 } })
  const shared = store.projectFolder(owner.id)
  fs.mkdirSync(join(shared, '.storybench-postures'))
  fs.writeFileSync(join(shared, '.storybench-postures', 'state.json'), 'hidden')
  const outside = join(store.projectFolder(other.id), 'Assets', 'source.txt')
  fs.writeFileSync(outside, 'original')
  if (process.platform !== 'win32') fs.symlinkSync(store.projectFolder(other.id), join(shared, 'linked'))
  await change(true)
  t.mock.timers.tick(grace - 1)
  const sweep = () => new Store(root).cleanup(true, 'automatic')
  await sweep()
  assert.equal((await store.get(deck.id)).files.length, 1)
  t.mock.timers.tick(1)
  await store.cleanup(true)
  await store.cleanup(true, 'automatic', false)
  for (const p of [owner, video, deck]) assert.ok(fs.existsSync(join(root, p.folder)))
  assert.deepEqual((await sweep()).warnings, [])
  for (const p of [owner, video, deck]) assert.ok(!fs.existsSync(join(root, p.folder)))
  assert.equal(fs.readFileSync(outside, 'utf8'), 'original')
  assert.deepEqual(
    (await store.catalog()).projects.map((p) => p.id),
    [other.id]
  )
})

for (const reason of [
  'edited file',
  'hidden addition',
  'forged deadline',
  'missing production',
  'missing key'
]) {
  test('Project deletion pauses for ' + reason, async (t) => {
    const { store, root, owner, video, change } = await setup(t)
    const source = join(root, video.folder, 'Source', 'original.txt')
    fs.writeFileSync(source, 'original')
    await change(true)
    if (reason === 'edited file') fs.writeFileSync(source, 'changed')
    if (reason === 'hidden addition') fs.writeFileSync(join(root, owner.folder, '.new'), 'new')
    if (reason === 'missing key') fs.unlinkSync(join(root, '.storybench', 'cleanup.key'))
    if (reason === 'missing production') fs.renameSync(join(root, video.folder), join(root, '.moved'))
    if (reason === 'forged deadline') {
      const path = join(root, owner.folder, '.storybench.json')
      const data = JSON.parse(fs.readFileSync(path))
      data.retirement.dueAt = new Date().toISOString()
      fs.writeFileSync(path, JSON.stringify(data))
    } else t.mock.timers.tick(grace)
    const plan = await store.cleanup(true, 'automatic', () => assert.fail('Must not purge chat'))
    assert.equal(plan.warnings.length, 1)
    const paused = await store.get(owner.id)
    assert.equal(paused.retired, true)
    assert.equal(paused.retirementDueAt, undefined)
    if (reason !== 'missing production') assert.ok(fs.existsSync(source))
    await change(false)
  })
}

for (const single of [false, true])
  test(
    'Startup purges local chat and inbox data only for the retired ' +
      (single ? 'production' : 'project'),
    async (t) => {
      const { store, root, home, owner, video, other, change } = await setup(t)
      const options = { home, env: { HOME: home, PATH: home } }
      const chat = chatService(store, options)
      await chat.action('library', { action: 'set-permissions', toolPermissions: 'ask' })
      chat.close()
      const db = new DatabaseSync(join(home, '.local/state/storybench-next/chats.sqlite'))
      try {
        for (const id of [owner.id, video.id, other.id, 'library', 'elsewhere']) {
          db.prepare(
            "INSERT INTO chats(id,library,project,folder,provider,model,title,updated) VALUES(?,?,?,'','','','',0)"
          ).run(id, id === 'elsewhere' ? 'other' : root, id === 'elsewhere' ? owner.id : id)
          db.prepare("INSERT INTO turns(id,chat,message,context) VALUES(?,?,'','')").run(id, id)
        }
        if (single) await store.retireProduction(video.id, true, (await store.get(video.id)).revision)
        else await change(true)
        t.mock.timers.tick(grace)
        const attachment = await stageInbox(store, video.id, 'notes.txt', Readable.from('text'))
        const { server } = await start(root, 0, options)
        try {
          assert.deepEqual(
            db
              .prepare('SELECT id FROM turns')
              .all()
              .map((row) => row.id)
              .sort(),
            [other.id, 'library', 'elsewhere', ...(single ? [owner.id] : [])].sort()
          )
          assert.ok(!fs.existsSync(join(root, '.storybench', 'inbox', attachment.id + '.data')))
          assert.ok(!fs.existsSync(join(root, video.folder)))
          assert.equal(fs.existsSync(join(root, owner.folder)), single)
        } finally {
          await new Promise((resolve) => server.close(resolve))
        }
      } finally {
        db.close()
      }
    }
  )

test(
  'A directory replaced by a link during the sweep cannot redirect deletion',
  {
    skip: process.platform === 'win32'
  },
  async (t) => {
    const { store, root, owner, other, change } = await setup(t)
    const folder = join(root, owner.folder, 'Assets')
    const outside = join(root, other.folder, 'Assets')
    for (const path of [folder, outside]) fs.writeFileSync(join(path, 'same.txt'), 'keep')
    await change(true)
    t.mock.timers.tick(grace)
    const access = fs.accessSync
    let swapped = false
    t.mock.method(fs, 'accessSync', (file, mode) => {
      if (file === folder && !swapped) {
        fs.renameSync(folder, folder + '.moved')
        fs.symlinkSync(outside, folder)
        swapped = true
      }
      access(file, mode)
    })
    let purged = false
    const plan = await store.cleanup(true, 'automatic', () => {
      purged = true
    })
    assert.equal(swapped, true)
    assert.equal(purged, false)
    assert.match(plan.warnings[0], /folder changed/)
    assert.equal(fs.readFileSync(join(outside, 'same.txt'), 'utf8'), 'keep')
  }
)

test('Empty and legacy projects retire independently', async (t) => {
  const { store, root, owner, other } = await setup(t)
  const empty = await store.create({ name: 'Empty', projectOnly: true })
  const companion = await store.createOutput(other.id, { name: 'Second' })
  for (const p of [empty, other]) await store.retireProject(p.id, true, (await store.get(p.id)).revision)
  t.mock.timers.tick(grace)
  assert.deepEqual((await store.cleanup(true, 'automatic')).warnings, [])
  for (const p of [empty, other, companion]) assert.ok(!fs.existsSync(join(root, p.folder)))
  assert.ok(fs.existsSync(join(root, owner.folder)))
})

test('Retire a single archived production, restore it, then auto-clean only that folder', async (t) => {
  const { store, owner, video, root, change } = await setup(t)
  const sibling = await store.createOutput(owner.id, { name: 'Talk', mode: 'slides' })
  const folder = join(root, video.folder)
  const shared = join(root, owner.folder, 'Source', 'keep.txt')
  fs.writeFileSync(shared, 'keep')
  fs.writeFileSync(join(folder, '.hidden'), 'hidden')
  const clip = await store.addFile(
    video.id,
    { kind: 'source', name: 'needle.mp4' },
    Readable.from('clip')
  )
  await store.pin(video.id, clip.id, true)
  const revision = (await store.get(video.id)).revision
  await assert.rejects(
    store.retireProduction(owner.id, true, (await store.get(owner.id)).revision),
    /production/
  )
  await assert.rejects(store.retireProduction(video.id, true), { status: 409 })
  await assert.rejects(store.retireProduction(video.id, true, revision - 1), { status: 409 })
  for (const id of [owner.id, video.id])
    await assert.rejects(store.retireProduction(video.id, true, revision, [id]), /Stop/)
  const retired = await store.retireProduction(video.id, true, revision)
  assert.equal(Date.parse(retired.retirementDueAt), Date.now() + grace)
  assert.equal((await store.search('needle')).total, 0)
  assert.deepEqual(
    (await store.catalog()).projects.find((p) => p.id === owner.id).production.outputs.map((p) => p.id),
    [sibling.id]
  )
  await assert.rejects(change(true), /Restore retired productions/)
  const restored = await store.retireProduction(video.id, false, retired.revision)
  assert.equal(restored.archived, true)
  assert.equal(restored.retirementDueAt, undefined)
  t.mock.timers.tick(grace)
  await store.cleanup(true, 'automatic')
  assert.equal((await store.search('needle')).total, 1)
  await store.retireProduction(video.id, true, restored.revision)
  await store.update(owner.id, { name: 'Updated guide' })
  await store.update(sibling.id, { brief: 'Keep editing' })
  t.mock.timers.tick(grace - 1)
  await store.cleanup(true, 'automatic')
  t.mock.timers.tick(1)
  await store.cleanup(true)
  await store.cleanup(true, 'automatic', false)
  assert.ok(fs.existsSync(folder))
  const removed = []
  assert.deepEqual((await store.cleanup(true, 'automatic', (ids) => removed.push(...ids))).warnings, [])
  assert.deepEqual(removed, [video.id])
  assert.ok(!fs.existsSync(folder))
  assert.equal(fs.readFileSync(shared, 'utf8'), 'keep')
  assert.equal((await store.get(sibling.id)).brief, 'Keep editing')
  assert.deepEqual((await store.get(owner.id)).outputIds, [sibling.id])
  assert.deepEqual((await store.catalog()).warnings, [])
  await store.createOutput(owner.id, { name: video.name, mode: video.mode })
})

test('Independent production schedules pause on changed hidden files and missing parents', async (t) => {
  const { store, owner, video, root } = await setup(t)
  const deck = await store.createOutput(owner.id, { name: 'Deck', mode: 'slides' })
  const spare = await store.createOutput(owner.id, { name: 'Spare', mode: 'video' })
  for (const p of [video, deck, spare])
    await store.retireProduction(p.id, true, (await store.get(p.id)).revision)
  fs.writeFileSync(join(root, deck.folder, '.new'), 'keep')
  t.mock.timers.tick(grace)
  assert.equal((await store.cleanup(true, 'automatic')).warnings.length, 1)
  assert.deepEqual((await store.get(owner.id)).outputIds, [deck.id])
  const paused = await store.get(deck.id)
  assert.equal(paused.retired, true)
  assert.equal(paused.retirementDueAt, undefined)
  const restored = await store.retireProduction(deck.id, false, paused.revision)
  await store.retireProduction(deck.id, true, restored.revision)
  fs.renameSync(join(root, owner.folder), join(root, '.disconnected'))
  t.mock.timers.tick(grace)
  assert.equal((await store.cleanup(true, 'automatic')).warnings.length, 1)
  assert.ok(fs.existsSync(join(root, deck.folder, '.new')))
})
