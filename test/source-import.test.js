import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Store } from '../lib/store.js'

function temp(t, parent = tmpdir()) {
  const dir = fs.mkdtempSync(path.join(parent, 'storybench-import-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

async function workspace(t) {
  const store = new Store(path.join(temp(t), 'Library'))
  const { id, folder } = await store.create({ name: 'Field guide', mode: 'video' })
  return { store, id, folder: path.join(store.root, folder), outside: temp(t) }
}

const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  return file
}
const hidden = (dir) => fs.readdirSync(dir).filter((name) => name.startsWith('.'))

test('Importing on the same filesystem moves the file into Source and lists it once', async (t) => {
  const { store, id, folder, outside } = await workspace(t)
  const before = await store.get(id)
  const original = write(path.join(outside, 'Take 1.mp4'), 'take one')
  const result = await store.importSource(id, { paths: [original], folder: 'recordings' })
  assert.equal(result.files.length, 1)
  const [file] = result.files
  assert.equal(file.path, 'Source/recordings/Take 1.mp4')
  assert.equal(file.kind, 'source')
  assert.equal(file.method, 'moved')
  assert.equal(file.originalRemoved, true)
  assert.equal(result.bytes, 8)
  assert.equal(result.revision, before.revision + 1)
  assert.equal(fs.existsSync(original), false)
  const target = path.join(folder, 'Source/recordings/Take 1.mp4')
  assert.equal(fs.readFileSync(target, 'utf8'), 'take one')
  assert.equal(fs.statSync(target).nlink, 1)
  assert.deepEqual(hidden(path.join(folder, 'Source/recordings')), [])
  const after = await store.get(id)
  assert.equal(after.revision, result.revision)
  assert.deepEqual(
    after.files.filter((f) => f.kind === 'source').map((f) => [f.id, f.path]),
    [[file.id, file.path]]
  )
})

test('A copy across filesystems is verified before the original is removed', async (t) => {
  const { store, id, folder, outside } = await workspace(t)
  const shm = fs.existsSync('/dev/shm') && fs.statSync('/dev/shm').dev !== fs.statSync(folder).dev
  const away = shm ? temp(t, '/dev/shm') : outside
  const original = write(path.join(away, 'Screen.mkv'), 'screen capture')
  const result = await store.importSource(id, { paths: [original] }, 'user', { copyOnly: !shm })
  assert.equal(result.files[0].method, 'copied')
  assert.equal(result.files[0].originalRemoved, true)
  assert.equal(fs.existsSync(original), false)
  assert.equal(fs.readFileSync(path.join(folder, 'Source/Screen.mkv'), 'utf8'), 'screen capture')
})

test('A failed copy keeps the original and leaves no partial file', async (t) => {
  const { store, id, folder, outside } = await workspace(t)
  const original = write(path.join(outside, 'Interview.mov'), 'interview')
  const before = await store.get(id)
  await assert.rejects(
    store.importSource(id, { paths: [original] }, 'user', {
      copyOnly: true,
      afterCopy: (tmp) => fs.writeFileSync(tmp, 'interviex')
    }),
    /does not match the original/
  )
  assert.equal(fs.readFileSync(original, 'utf8'), 'interview')
  assert.deepEqual(fs.readdirSync(path.join(folder, 'Source')), [])
  assert.equal((await store.get(id)).revision, before.revision)
})

test('Name collisions are numbered and nothing is overwritten', async (t) => {
  const { store, id, folder, outside } = await workspace(t)
  write(path.join(folder, 'Source/Take.mp4'), 'existing')
  const original = write(path.join(outside, 'Take.mp4'), 'new take')
  const [file] = (await store.importSource(id, { paths: [original] })).files
  assert.equal(file.path, 'Source/Take (2).mp4')
  assert.equal(fs.readFileSync(path.join(folder, 'Source/Take.mp4'), 'utf8'), 'existing')
  assert.equal(fs.readFileSync(path.join(folder, 'Source/Take (2).mp4'), 'utf8'), 'new take')
})

test('A folder keeps its layout and is removed once emptied, hidden files stay', async (t) => {
  const { store, id, folder, outside } = await workspace(t)
  const shoot = path.join(outside, 'Shoot')
  write(path.join(shoot, 'a.mp4'), 'a')
  write(path.join(shoot, 'day 2/b.mp4'), 'b')
  const kept = path.join(outside, 'Kept')
  write(path.join(kept, 'c.wav'), 'c')
  write(path.join(kept, '.DS_Store'), 'x')
  const result = await store.importSource(id, { paths: [shoot, kept] })
  assert.deepEqual(result.files.map((f) => f.path).sort(), [
    'Source/Kept/c.wav',
    'Source/Shoot/a.mp4',
    'Source/Shoot/day 2/b.mp4'
  ])
  assert.equal(fs.existsSync(shoot), false)
  assert.deepEqual(fs.readdirSync(kept), ['.DS_Store'])
  assert.equal(fs.readFileSync(path.join(folder, 'Source/Shoot/day 2/b.mp4'), 'utf8'), 'b')
})

test('Import refuses workspace files, links, relative paths and unsafe names', async (t) => {
  const { store, id, folder, outside } = await workspace(t)
  const inside = write(path.join(folder, 'Assets/clip.mp4'), 'inside')
  await assert.rejects(store.importSource(id, { paths: [inside] }), /outside the workspace/)
  await assert.rejects(
    store.importSource(id, { paths: [path.dirname(store.root)] }),
    /outside the workspace/
  )
  const real = write(path.join(outside, 'real.mp4'), 'real')
  const link = path.join(outside, 'link.mp4')
  fs.symlinkSync(real, link)
  await assert.rejects(store.importSource(id, { paths: [link] }), /symbolic link/)
  const twin = path.join(outside, 'twin.mp4')
  fs.linkSync(real, twin)
  await assert.rejects(store.importSource(id, { paths: [real] }), /other hard links/)
  fs.unlinkSync(twin)
  await assert.rejects(store.importSource(id, { paths: ['real.mp4'] }), /absolute local paths/)
  await assert.rejects(
    store.importSource(id, { paths: [path.join(outside, 'missing.mp4')] }),
    /Not found/
  )
  const dotted = write(path.join(outside, 'clip.mp4.'), 'x')
  await assert.rejects(store.importSource(id, { paths: [dotted] }), /plain file name/)
  await assert.rejects(
    store.importSource(id, { paths: [real], folder: '../x' }),
    /Invalid workspace path/
  )
  await assert.rejects(store.importSource(id, { paths: [real, real] }), /each file once/)
  assert.equal(fs.readFileSync(real, 'utf8'), 'real')
  assert.deepEqual(fs.readdirSync(path.join(folder, 'Source')), [])
})

test('Sources can be imported into a shared project', async (t) => {
  const { store, outside } = await workspace(t)
  const shared = await store.create({ name: 'Series', projectOnly: true })
  const original = write(path.join(outside, 'b-roll.mp4'), 'b-roll')
  const [file] = (await store.importSource(shared.id, { paths: [original] })).files
  assert.equal(file.path, 'Source/b-roll.mp4')
  assert.equal(fs.existsSync(original), false)
})

test(
  'The desktop picker reads kdialog or zenity output and treats cancel as empty',
  { skip: process.platform === 'win32' },
  async (t) => {
    const { pickFiles } = await import('../lib/platform.js')
    const bin = temp(t)
    const fake = (name, body) => {
      fs.writeFileSync(path.join(bin, name), '#!/bin/sh\n' + body + '\n', { mode: 0o755 })
    }
    const env = { PATH: bin, HOME: bin }
    await assert.rejects(pickFiles({ platform: 'linux', env }), /No file picker found/)
    fake('zenity', 'printf "/tmp/a b.mp4\\n/tmp/c.mov\\n"')
    assert.deepEqual(await pickFiles({ platform: 'linux', env }), ['/tmp/a b.mp4', '/tmp/c.mov'])
    fake('kdialog', 'exit 1')
    assert.deepEqual(await pickFiles({ platform: 'linux', env }), [])
    fake('kdialog', 'printf "/tmp/take.mkv\\nrelative.mp4\\n"')
    assert.deepEqual(await pickFiles({ platform: 'linux', env }), ['/tmp/take.mkv'])
  }
)

test('Import refuses hidden paths and the home folder itself', async (t) => {
  const { store, id, outside } = await workspace(t)
  const secret = write(path.join(outside, '.config/app/settings.mp4'), 'x')
  await assert.rejects(store.importSource(id, { paths: [secret] }), /hidden path/)
  // Point HOME at a throwaway folder so a failing guard can only touch test files.
  const home = path.join(outside, 'home')
  const take = write(path.join(home, 'Videos/take.mp4'), 'take')
  const saved = process.env.HOME
  process.env.HOME = home
  t.after(() => (process.env.HOME = saved))
  await assert.rejects(store.importSource(id, { paths: [home] }), /not your home folder/)
  await assert.rejects(store.importSource(id, { paths: [outside] }), /not your home folder/)
  assert.equal(fs.readFileSync(take, 'utf8'), 'take')
  const [file] = (await store.importSource(id, { paths: [path.join(home, 'Videos')] })).files
  assert.equal(file.path, 'Source/Videos/take.mp4')
})
