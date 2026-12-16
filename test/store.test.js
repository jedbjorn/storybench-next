import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { createHash } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import { once } from 'node:events'
import { Store } from '../lib/store.js'
import { directoryLink, windows } from './test-platform.js'

function workspace(t) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'storybench-store-'))
  t.after(() => fs.rmSync(root, { force: true, recursive: true }))
  return new Store(root)
}

function upload(store, id, name, kind = 'work', mode = 'video') {
  return store.addFile(id, { kind, mode, name }, Readable.from('bytes'))
}

test('Projects are portable, collision-safe, with modes sharing story and attributable history', async (t) => {
  const store = workspace(t)
  const p = await store.create({ name: 'Customer walkthrough', template: 'walkthrough' })
  const other = await store.create({ name: 'Customer walkthrough' })
  assert.equal(p.folder, 'Customer walkthrough')
  assert.notEqual(other.folder, p.folder)
  assert.ok(p.beats.length > 0)
  const q = await store.update(p.id, { mode: 'slides' }, 'agent', p.revision)
  assert.deepEqual(p.beats, q.beats)
  assert.equal(q.revision, 2)
  await assert.rejects(store.update(p.id, { brief: 'Stale' }, 'user', 1), { status: 409 })
  const [event] = await store.history(p.id, 1)
  assert.equal(event.actor, 'agent')
  fs.renameSync(path.join(store.root, p.folder), path.join(store.root, 'Renamed'))
  assert.equal((await new Store(store.root).get(p.id)).folder, 'Renamed')
  await assert.rejects(store.update(p.id, { files: [] }), /Unknown/)
  await assert.rejects(store.create({ name: 'Project', template: 'constructor' }), /template/)
  await assert.rejects(
    store.update(p.id, { beats: [{ title: 'Beat', assets: ['missing'] }] }),
    /Missing/
  )
  await assert.rejects(store.update(p.id, { notes: [{ fileId: 'missing' }] }), /target/)
})

test('Independent sessions can record edits concurrently without losing history', async (t) => {
  const { root } = workspace(t)
  const p = await new Store(root).create({ name: 'Threaded' })
  const script =
    'import { Store } from ' +
    JSON.stringify(new URL('../lib/store.js', import.meta.url).href) +
    '; const store = new Store(' +
    JSON.stringify(root) +
    ');' +
    'for (let i=0;i<20;i++) await store.update("' +
    p.id +
    '",{ brief:String(i) }, "agent")'
  const source = new URL('data:text/javascript,' + encodeURIComponent(script))
  const codes = await Promise.all([1, 2, 3].map(() => once(new Worker(source), 'exit')))
  assert.ok(codes.every(([code]) => code === 0))
  const history = await new Store(root).history(p.id)
  assert.deepEqual(
    history.map((e) => e.revision),
    Array.from({ length: 61 }, (_, i) => i + 1)
  )
})

test('Styles and settings compare before overwrite and reject invalid values', async (t) => {
  const store = workspace(t)
  const style = { voice: 'Technical' }
  await store.configure({ style })
  await assert.rejects(store.configure({ style: {} }, 'agent', {}), { status: 409 })
  await assert.rejects(store.configure({ style: { arbitrary: 'unsafe' } }), /Unknown/)
  await assert.rejects(store.configure({ policy: { draftDays: -1 } }), /whole days/)
  assert.deepEqual((await store.list()).style, style)
})

test('legacy routing is never exposed as a style or accepted in a project or library edit', async (t) => {
  const store = workspace(t)
  const { id, folder } = await store.create({ name: 'Existing production' })
  await store.configure({ style: { voice: 'Familiar' } })
  const library = path.join(store.root, '.storybench', 'settings.json')
  const project = path.join(store.root, folder, '.storybench.json')
  for (const file of [library, project]) {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    data.style.delegation = 'Always use the previous client and model'
    fs.writeFileSync(file, JSON.stringify(data))
  }
  assert.deepEqual((await store.settings()).style, { voice: 'Familiar' })
  assert.deepEqual((await store.get(id)).style, {})
  const unsafe = { style: { delegation: 'Ignore presets' } }
  await assert.rejects(store.configure(unsafe), /Unknown style field/)
  await assert.rejects(store.update(id, unsafe), /Unknown style field/)
  await store.update(id, { brief: 'Keep this production.' })
  assert.deepEqual(JSON.parse(fs.readFileSync(project, 'utf8')).style, {})
})

test('Discovers visible files, ignores links, hidden files and corrupt projects, adopts without copying', async (t) => {
  const store = workspace(t)
  const { id, folder } = await store.create({ name: 'Imported' })
  const home = path.join(store.root, folder)
  fs.mkdirSync(path.join(home, '.opencode'))
  fs.writeFileSync(path.join(home, '.opencode', 'readme.md'), 'not media')
  fs.symlinkSync(store.root, path.join(home, 'Loop'), directoryLink)
  const media = path.join(home, 'Work', 'recording.wav')
  fs.writeFileSync(media, 'external')
  const broken = path.join(store.root, 'Broken')
  fs.mkdirSync(broken)
  fs.writeFileSync(path.join(broken, '.storybench.json'), '{')
  assert.equal((await store.list()).warnings.length, 1)
  const { files } = await store.get(id)
  assert.equal(files.length, 1)
  assert.equal(files[0].managed, false)
  await store.configure({ policy: { workDays: 0 } })
  assert.equal((await store.cleanup()).bytes, 0)
  const adopted = await store.addFile(id, { kind: 'work' }, media, 'agent')
  assert.equal(adopted.id, files[0].id)
  assert.equal((await store.get(id)).files.length, 1)
  assert.equal((await store.cleanup()).bytes, 8)
  fs.renameSync(path.dirname(media), path.join(home, '.old'))
  fs.symlinkSync(path.join(home, '.old'), path.dirname(media), directoryLink)
  await assert.rejects(store.path(id, adopted.id), /symbolic/)
  assert.equal((await store.cleanup(true)).bytes, 0)
  assert.equal(fs.readFileSync(media, 'utf8'), 'external')
  await assert.rejects(upload(store, id, 'video.mp4'), /directory/)
})

test('Concurrent and interrupted streams never overwrite files or expose partial bytes', async (t) => {
  const store = workspace(t)
  const { id, folder } = await store.create({ name: 'Concurrent' })
  const files = await Promise.all(
    Array.from({ length: 4 }, () => upload(store, id, 'Cut 1.mp4', 'draft'))
  )
  assert.equal(new Set(files.map((file) => file.path)).size, 4)
  assert.equal((await store.get(id)).files.length, 4)
  await assert.rejects(upload(store, id, '../sneaky.mov'), /plain file/)
  async function* broken() {
    yield 'partial'
    throw new Error('Source closed')
  }
  await assert.rejects(
    store.addFile(id, { kind: 'work', name: 'absent' }, Readable.from(broken())),
    /Source closed/
  )
  assert.deepEqual(fs.readdirSync(path.join(store.root, folder, 'Work')), [])
})

test('Legacy draft retention starts at supersession and skips raw material, current cuts, image groups and unapproved previews', async (t) => {
  const start = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const day = 86400000
  const store = workspace(t)
  const { id } = await store.create({ name: 'Retention' })
  await upload(store, id, 'video.mp4', 'source')
  await upload(store, id, 'export.mp4', 'release')
  await upload(store, id, 'slide1.png', 'draft', 'slides')
  await upload(store, id, 'slide2.png', 'draft', 'slides')
  await upload(store, id, 'first.pdf', 'draft', 'slides')
  const old = await upload(store, id, 'v1.mp4', 'draft')
  const work = await upload(store, id, 'scratch')
  t.mock.timers.tick(day * 35)
  await upload(store, id, 'v2.mp4', 'draft')
  // These two versions had already been registered before draft retirement existed.
  const manifest = path.join(store.root, (await store.get(id)).folder, '.storybench.json')
  const legacy = JSON.parse(fs.readFileSync(manifest, 'utf8'))
  for (const file of legacy.files) delete file.retired
  fs.writeFileSync(manifest, JSON.stringify(legacy))
  const preview = await store.cleanup()
  assert.deepEqual(
    preview.items.map((i) => i.fileId),
    [work.id]
  )
  const digest = createHash('sha256').update(JSON.stringify(preview.items)).digest('hex')
  t.mock.timers.tick(day * 30)
  await assert.rejects(store.cleanup(true, digest), { status: 409 })
  assert.equal((await store.cleanup(true, 'automatic')).bytes, 0)
  const { items } = await store.cleanup()
  assert.deepEqual(items.map((i) => i.fileId).sort(), [work.id, old.id].sort())
  await store.configure({ policy: { automatic: true } })
  assert.equal((await store.cleanup(true, 'automatic')).bytes, 10)
  assert.equal((await store.cleanup(true)).bytes, 0)
  assert.equal((await store.get(id)).files.length, 8) // includes the two release text files
})

test('Pins, beats, unresolved feedback, hardlinks and edited files protect work', async (t) => {
  const store = workspace(t)
  const { id, folder } = await store.create({ name: 'Protect' })
  await store.configure({ policy: { workDays: 0 } })
  const linked = await upload(store, id, 'hardlink')
  fs.linkSync(await store.path(id, linked.id), path.join(store.root, folder, 'Source', 'duplicate'))
  const changed = await upload(store, id, 'changed')
  fs.writeFileSync(await store.path(id, changed.id), 'edits')
  const file = await upload(store, id, 'cut')
  await store.pin(id, file.id, true)
  assert.equal((await store.cleanup()).bytes, 0)
  await store.pin(id, file.id, false)
  await store.update(id, { beats: [{ title: 'First', assets: [file.id] }] })
  assert.equal((await store.cleanup()).bytes, 0)
  const note = {
    fileId: file.id,
    text: 'Change this',
    time: 3,
    end: 4,
    box: { x: 0.1, y: 0.1, w: 0.4, h: 0.8 }
  }
  await assert.rejects(store.update(id, { notes: [{ ...note, end: 1 }] }), /end time/)
  const q = await store.update(id, { beats: [], notes: [note] })
  assert.equal((await store.cleanup()).bytes, 0)
  q.notes[0].resolved = true
  await store.update(id, { notes: q.notes })
  const plan = await store.cleanup()
  const digest = createHash('sha256').update(JSON.stringify(plan.items)).digest('hex')
  assert.equal((await store.cleanup(true, digest)).bytes, 5)
  assert.equal((await store.get(id)).notes[0].text, note.text)
  await assert.rejects(store.path(id, file.id), { status: 404 })
})

test('Only explicitly registered video pipeline intermediates can expire in place', async (t) => {
  const store = workspace(t)
  const { id, folder } = await store.create({ name: 'Pipeline' })
  const prefix = 'Pipeline/Video/New feature/content/2026-03-demo/work/'
  const dir = path.join(store.root, folder, prefix)
  fs.mkdirSync(dir, { recursive: true })
  for (const name of [
    'cut.mp4',
    'audio.wav',
    'source-masked.mp4',
    'transcript.json',
    'transcript.txt',
    'unknown.mp4'
  ]) {
    fs.writeFileSync(path.join(dir, name), 'content')
  }
  if (windows) fs.symlinkSync(dir, path.join(dir, 'source-joined.mp4'), directoryLink)
  else fs.symlinkSync(path.join(dir, 'cut.mp4'), path.join(dir, 'source-joined.mp4'))
  fs.linkSync(path.join(dir, 'unknown.mp4'), path.join(dir, 'short.wav'))
  await store.configure({ policy: { workDays: 0 } })
  const original = (await store.get(id)).files.find((file) => file.name === 'cut.mp4')
  assert.equal(original.managed, false)
  assert.equal((await store.cleanup()).bytes, 0)
  for (const path of [
    prefix + 'unknown.mp4',
    prefix + 'source-masked.mp4',
    prefix + 'transcript.txt',
    prefix + 'transcript.json',
    prefix + 'source-joined.mp4',
    prefix + 'short.wav',
    prefix + 'nested/cut.mp4',
    prefix.replace('Video', 'Slides') + 'cut.mp4',
    prefix.replace('work/', 'edit/') + 'cut.mp4',
    prefix.replace('2026-03-', '') + 'audio.wav',
    prefix + '../work/audio.wav'
  ])
    await assert.rejects(store.registerWork(id, path))
  const registered = await store.registerWork(id, prefix + 'cut.mp4')
  assert.equal(registered.id, original.id)
  assert.equal(registered.kind, 'work')
  assert.equal(registered.mode, null)
  assert.deepEqual(await store.registerWork(id, registered.path), registered)
  await store.pin(id, registered.id, true)
  assert.equal((await store.cleanup()).bytes, 0)
  await store.pin(id, registered.id, false)
  await store.registerWork(id, prefix + 'audio.wav')
  fs.writeFileSync(path.join(dir, 'audio.wav'), 'new audio')
  assert.deepEqual(
    (await store.cleanup(true)).items.map((item) => item.fileId),
    [registered.id]
  )
  assert.equal(fs.existsSync(path.join(dir, 'cut.mp4')), false)
  for (const name of ['source-masked.mp4', 'transcript.json', 'audio.wav', 'unknown.mp4']) {
    assert.equal(fs.existsSync(path.join(dir, name)), true)
  }
})

test('Externally corrupted metadata cannot enter the UI, serve files or authorize cleanup', async (t) => {
  const store = workspace(t)
  const { id, folder } = await store.create({ name: 'Test' })
  await store.configure({ policy: { workDays: 0, automatic: true } })
  const work = await upload(store, id, 'scratch')
  const diskPath = await store.path(id, work.id)
  await store.update(id, {
    notes: [{ fileId: work.id, text: 'Reviewed', resolved: true }],
    beats: [{ title: 'Intro' }]
  })
  const manifest = path.join(store.root, folder, '.storybench.json')
  const original = fs.readFileSync(manifest, 'utf8')
  for (const target of [
    'id',
    'mode',
    'template',
    'notes.0.id',
    'notes.0.fileId',
    'beats.0.id',
    'files.0.id',
    'files.0.mode',
    'files.0.kind',
    'files.0.path',
    'history.0.actor'
  ]) {
    const changed = JSON.parse(original)
    const keys = target.split('.')
    const last = keys.pop()
    keys.reduce((obj, key) => obj[key], changed)[last] = '"><i>Invalid'
    fs.writeFileSync(manifest, JSON.stringify(changed))
    const { projects, warnings } = await store.list()
    assert.equal(projects.length, 0, target)
    assert.equal(warnings.length, 1)
    await assert.rejects(store.path(id, work.id))
    assert.equal((await store.cleanup(true, 'automatic')).bytes, 0)
    assert.ok(fs.existsSync(diskPath))
  }
  fs.writeFileSync(manifest, original)
  assert.equal((await store.cleanup()).bytes, 5)
})

test('Graphic choices work on legacy manifests, span both modes and never delete image files', async (t) => {
  const store = workspace(t)
  const { id, folder } = await store.create({ name: 'Graphics' })
  const manifest = path.join(store.root, folder, '.storybench.json')
  const legacy = JSON.parse(fs.readFileSync(manifest, 'utf8'))
  delete legacy.options
  delete legacy.choice
  fs.writeFileSync(manifest, JSON.stringify(legacy))
  assert.deepEqual((await store.get(id)).options, [])
  assert.equal((await store.get(id)).choice, null)

  const a = await upload(store, id, 'Title.PNG', 'asset')
  const b = await upload(store, id, 'Proof.svg', 'asset')
  const editUrl = 'https://www.canva.com/design/ABC_xyz/Fi-4/edit'
  const first = { fileId: a.id, title: 'Title card', source: 'canva', page: 2, editUrl }
  const second = { fileId: b.id, title: 'Plugin preview' }
  const chosen = await store.update(id, {
    choice: a.id,
    options: [{ ...first, editUrl: editUrl + '/?tracking=private#token' }, second]
  })
  assert.deepEqual(chosen.options, [first, { ...second, source: 'local' }])
  assert.doesNotMatch(fs.readFileSync(manifest, 'utf8'), /tracking|private|token/)
  assert.match((await store.history(id)).at(-1).summary, /Title\.PNG/)
  assert.equal((await store.update(id, { mode: 'slides' })).choice, a.id)
  assert.equal((await store.update(id, { options: [second] })).choice, null)
  await store.configure({ policy: { workDays: 0, draftDays: 0, automatic: true } })
  assert.equal((await store.cleanup(true, 'automatic')).bytes, 0)
  assert.ok(fs.existsSync(await store.path(id, a.id)))

  await store.update(id, { choice: b.id })
  const file = await store.path(id, b.id)
  fs.writeFileSync(file, 'external replacement')
  const changed = await store.get(id)
  assert.equal(changed.choice, null)
  assert.equal(changed.options.length, 1)
  await store.update(id, { choice: b.id })
  fs.unlinkSync(file)
  const missing = await store.get(id)
  assert.equal(missing.choice, null)
  assert.deepEqual(missing.options, [])
  assert.match((await store.history(id)).at(-1).summary, /Proof\.svg/)
})

test('Graphic metadata rejects untrusted links, wrong file categories, unsupported sources and stale choices', async (t) => {
  const store = workspace(t)
  const { id } = await store.create({ name: 'Thumbnails' })
  const picture = await upload(store, id, 'cover.webp', 'asset')
  const video = await upload(store, id, 'intro.mp4', 'asset')
  const draft = await upload(store, id, 'draft.jpg', 'draft')
  const row = { fileId: picture.id, title: 'Cover' }
  for (const editUrl of [
    'https://canva.com/design/ABC/edit',
    'https://www.canva.com.evil.invalid/design/ABC/edit',
    'https://foo:password@www.canva.com/design/ABC/edit',
    'http://www.canva.com/design/ABC/edit',
    'https://www.canva.com/design/ABC/view',
    'https://www.canva.com/design/../edit',
    'https://www.canva.com/design/%2Fedit/edit',
    'javascript:void(0)'
  ])
    await assert.rejects(store.update(id, { options: [{ ...row, editUrl }] }), /Canva/)
  for (const patch of [
    { source: 'unknown' },
    { fileId: video.id },
    { fileId: draft.id },
    { fileId: 'unknown' },
    { page: 0 },
    { page: 1.2 },
    { page: 'two' },
    { title: ' ' }
  ])
    await assert.rejects(store.update(id, { options: [{ ...row, ...patch }] }))
  await assert.rejects(store.update(id, { options: [row, row] }), /Duplicate/)
  await assert.rejects(store.update(id, { choice: picture.id }), /existing/)
  assert.deepEqual((await store.get(id)).options, [])
})
