import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { planImport, removeOriginal } from '../lib/source-import.js'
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
const stages = (store) => {
  const dir = path.join(store.root, '.storybench/import')
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []
}
const posix = process.platform !== 'win32'
const unprivileged = posix && process.getuid() !== 0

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
  assert.deepEqual(stages(store), [])
  // The listed stamp matches the file after the original is unlinked, so a
  // refresh records no edit and keeps the revision.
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

test('A read-only original copies into Source with an ordinary mode', async (t) => {
  const { store, id, folder, outside } = await workspace(t)
  const original = write(path.join(outside, 'Card.mp4'), 'card footage')
  fs.chmodSync(original, 0o444)
  const result = await store.importSource(id, { paths: [original] }, 'user', { copyOnly: true })
  assert.equal(result.files[0].method, 'copied')
  const target = path.join(folder, 'Source/Card.mp4')
  assert.equal(fs.readFileSync(target, 'utf8'), 'card footage')
  if (process.platform !== 'win32') assert.equal(fs.statSync(target).mode & 0o777, 0o644)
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
  assert.deepEqual(stages(store), [])
  assert.equal((await store.get(id)).revision, before.revision)
  const [file] = (await store.importSource(id, { paths: [original] }, 'user', { copyOnly: true })).files
  assert.equal(file.originalRemoved, true)
  assert.equal(fs.existsSync(original), false)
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

test('A folder keeps its layout and lists what it skipped', async (t) => {
  const { store, id, folder, outside } = await workspace(t)
  const shoot = path.join(outside, 'Shoot')
  write(path.join(shoot, 'a.mp4'), 'a')
  write(path.join(shoot, 'day 2/b.mp4'), 'b')
  const kept = path.join(outside, 'Kept')
  write(path.join(kept, 'c.wav'), 'c')
  write(path.join(kept, '.DS_Store'), 'x')
  fs.symlinkSync(path.join(kept, 'c.wav'), path.join(shoot, 'alias.wav'))
  const result = await store.importSource(id, { paths: [shoot, kept] })
  assert.deepEqual(result.files.map((f) => f.path).sort(), [
    'Source/Kept/c.wav',
    'Source/Shoot/a.mp4',
    'Source/Shoot/day 2/b.mp4'
  ])
  // The chosen folder stays. Only folders emptied by the move go.
  assert.deepEqual(fs.readdirSync(shoot), ['alias.wav'])
  assert.deepEqual(fs.readdirSync(kept), ['.DS_Store'])
  assert.deepEqual(
    result.skipped.map((row) => [path.basename(row.from), row.reason]),
    [
      ['alias.wav', 'link'],
      ['.DS_Store', 'hidden']
    ]
  )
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
  // Windows rejects the trailing dot as a workspace path before the name check.
  await assert.rejects(
    store.importSource(id, { paths: [dotted] }),
    /plain file name|Invalid workspace path/
  )
  await assert.rejects(
    store.importSource(id, { paths: [real], folder: '../x' }),
    /Invalid workspace path/
  )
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
  // os.homedir() reads USERPROFILE on Windows and HOME elsewhere.
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  process.env.HOME = home
  process.env.USERPROFILE = home
  t.after(() => {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
  })
  await assert.rejects(store.importSource(id, { paths: [home] }), /not your home folder/)
  await assert.rejects(store.importSource(id, { paths: [outside] }), /not your home folder/)
  assert.equal(fs.readFileSync(take, 'utf8'), 'take')
  const [file] = (await store.importSource(id, { paths: [path.join(home, 'Videos')] })).files
  assert.equal(file.path, 'Source/Videos/take.mp4')
})

test('Pre-existing empty folders and the chosen folder stay after a folder import', async (t) => {
  const { store, id, outside } = await workspace(t)
  const shoot = path.join(outside, 'Shoot')
  write(path.join(shoot, 'a.mp4'), 'a')
  fs.mkdirSync(path.join(shoot, 'empty'))
  write(path.join(shoot, 'deep/inner/b.mp4'), 'b')
  fs.mkdirSync(path.join(shoot, 'deep/spare'))
  await store.importSource(id, { paths: [shoot] })
  assert.deepEqual(fs.readdirSync(shoot).sort(), ['deep', 'empty'])
  assert.deepEqual(fs.readdirSync(path.join(shoot, 'deep')), ['spare'])
})

test('The same file listed twice, or inside a listed folder, imports once', async (t) => {
  const { store, id, outside } = await workspace(t)
  const shoot = path.join(outside, 'Shoot')
  const take = write(path.join(shoot, 'take.mp4'), 'take')
  const result = await store.importSource(id, { paths: [take, shoot, take] })
  assert.deepEqual(
    result.files.map((f) => f.path),
    ['Source/take.mp4']
  )
  assert.equal(fs.existsSync(take), false)
})

test('Planning stops at the file limit while walking', async (t) => {
  const { store, outside } = await workspace(t)
  for (const name of ['a', 'b', 'c']) write(path.join(outside, 'Many', name + '.mp4'), name)
  assert.throws(() => planImport(store.root, [path.join(outside, 'Many')], 2), /up to 2 files/)
  assert.equal(planImport(store.root, [path.join(outside, 'Many')], 3).items.length, 3)
})

test(
  'A failed manifest write unlists the copies and keeps every original',
  { skip: !unprivileged },
  async (t) => {
    for (const copyOnly of [false, true]) {
      const { store, id, folder, outside } = await workspace(t)
      const before = await store.get(id)
      const first = write(path.join(outside, 'one.mp4'), 'one')
      const second = write(path.join(outside, 'two.mp4'), 'two')
      // The manifest is replaced inside the production folder. Source itself
      // stays writable, so publishing succeeds and only the commit fails.
      fs.chmodSync(folder, 0o555)
      try {
        await assert.rejects(
          store.importSource(id, { paths: [first, second], folder: 'new/day 1' }, 'user', {
            copyOnly
          })
        )
      } finally {
        fs.chmodSync(folder, 0o755)
      }
      assert.equal(fs.readFileSync(first, 'utf8'), 'one')
      assert.equal(fs.readFileSync(second, 'utf8'), 'two')
      assert.equal(fs.statSync(first).nlink, 1)
      assert.deepEqual(fs.readdirSync(path.join(folder, 'Source')), [])
      assert.deepEqual(stages(store), [])
      assert.equal((await store.get(id)).revision, before.revision)
    }
  }
)

test('Old staging leftovers are swept, a concurrent stage is left alone and a retry works', async (t) => {
  const { store, id, folder, outside } = await workspace(t)
  const base = path.join(store.root, '.storybench/import')
  write(path.join(base, 'stage-old/0'), 'orphan')
  write(path.join(base, 'stage-busy/0'), 'in progress')
  const hoursAgo = new Date(Date.now() - 7 * 3600000)
  fs.utimesSync(path.join(base, 'stage-old'), hoursAgo, hoursAgo)
  const original = write(path.join(outside, 'retry.mp4'), 'retry')
  await assert.rejects(
    store.importSource(id, { paths: [original] }, 'user', {
      copyOnly: true,
      afterCopy: (tmp) => fs.truncateSync(tmp, 1)
    }),
    /incomplete/
  )
  assert.deepEqual(stages(store), ['stage-busy'])
  assert.equal(fs.readFileSync(original, 'utf8'), 'retry')
  const [file] = (await store.importSource(id, { paths: [original] })).files
  assert.equal(file.originalRemoved, true)
  assert.equal(fs.readFileSync(path.join(folder, 'Source/retry.mp4'), 'utf8'), 'retry')
  assert.deepEqual(stages(store), ['stage-busy'])
})

test(
  'Folders others can write without the sticky bit are refused or skipped',
  { skip: !unprivileged },
  async (t) => {
    const { store, id, outside } = await workspace(t)
    const open = path.join(outside, 'Open')
    const take = write(path.join(open, 'take.mp4'), 'take')
    fs.chmodSync(open, 0o777)
    await assert.rejects(
      store.importSource(id, { paths: [take] }),
      /Unsafe folder .* writable by others/
    )
    await assert.rejects(store.importSource(id, { paths: [open] }), /Unsafe folder/)
    fs.chmodSync(open, 0o1777)
    const shoot = path.join(outside, 'Shoot')
    write(path.join(shoot, 'ok.mp4'), 'ok')
    write(path.join(shoot, 'shared/risky.mp4'), 'risky')
    fs.chmodSync(path.join(shoot, 'shared'), 0o777)
    const result = await store.importSource(id, { paths: [shoot, take] })
    assert.deepEqual(result.files.map((f) => f.path).sort(), ['Source/Shoot/ok.mp4', 'Source/take.mp4'])
    assert.deepEqual(result.skipped, [
      { from: path.join(shoot, 'shared'), reason: 'folder writable by others' }
    ])
    assert.equal(fs.readFileSync(path.join(shoot, 'shared/risky.mp4'), 'utf8'), 'risky')
  }
)

test('An agent request moves nothing until the creator approves it once', async (t) => {
  const { store, id, folder, outside } = await workspace(t)
  const shoot = path.join(outside, 'Shoot')
  const take = write(path.join(shoot, 'take.mp4'), 'take')
  const request = await store.requestImport(id, { paths: [shoot], folder: 'recordings' })
  assert.deepEqual(request.files, [{ from: take, name: 'Shoot/take.mp4', size: 4 }])
  assert.equal(fs.existsSync(take), true)
  assert.deepEqual(fs.readdirSync(path.join(folder, 'Source')), [])
  assert.deepEqual(
    (await store.importRequests(id)).map((row) => row.id),
    [request.id]
  )
  const other = await store.create({ name: 'Other', mode: 'video' })
  assert.deepEqual(await store.importRequests(other.id), [])
  await assert.rejects(store.decideImport(other.id, request.id, true), /not found/)

  const result = await store.decideImport(id, request.id, true)
  assert.equal(result.files[0].path, 'Source/recordings/Shoot/take.mp4')
  assert.equal(fs.existsSync(take), false)
  assert.deepEqual(await store.importRequests(id), [])
  await assert.rejects(store.decideImport(id, request.id, true), /not found/)

  const later = write(path.join(outside, 'later.mp4'), 'later')
  const dismissed = await store.requestImport(id, { paths: [later] })
  assert.deepEqual(await store.decideImport(id, dismissed.id, false), { dismissed: true })
  assert.equal(fs.readFileSync(later, 'utf8'), 'later')
  assert.deepEqual(await store.importRequests(id), [])
})

test('Approval refuses files that changed after the request, and requests expire', async (t) => {
  const { store, id, outside } = await workspace(t)
  const shoot = path.join(outside, 'Shoot')
  const take = write(path.join(shoot, 'take.mp4'), 'take')
  const request = await store.requestImport(id, { paths: [shoot] })
  const extra = write(path.join(shoot, 'extra.mp4'), 'extra')
  await assert.rejects(store.decideImport(id, request.id, true), /Files changed since the agent asked/)
  assert.equal(fs.existsSync(take) && fs.existsSync(extra), true)

  const stale = await store.requestImport(id, { paths: [take] })
  const file = path.join(store.root, '.storybench/import-requests', stale.id + '.json')
  const data = JSON.parse(fs.readFileSync(file, 'utf8'))
  data.createdAt = new Date(Date.now() - 25 * 3600000).toISOString()
  fs.writeFileSync(file, JSON.stringify(data))
  assert.deepEqual(await store.importRequests(id), [])
  assert.equal(fs.existsSync(file), false)
  assert.equal(fs.readFileSync(take, 'utf8'), 'take')
})

test('An original that is already gone is reported as already moved', (t) => {
  const source = path.join(temp(t), 'gone.mp4')
  for (const method of ['moved', 'copied'])
    assert.deepEqual(removeOriginal({ source, method, target: source }), {
      removed: true,
      warning: 'Original already moved'
    })
})

test(
  'A group-writable folder is accepted only for the user private group',
  { skip: !unprivileged },
  async (t) => {
    const { store, id, outside } = await workspace(t)
    const shared = path.join(outside, 'Team')
    const take = write(path.join(shared, 'take.mp4'), 'take')
    fs.chmodSync(shared, 0o775)
    assert.equal(fs.statSync(shared).gid, process.getgid())
    if (process.getgid() === process.getuid()) {
      const [file] = (await store.importSource(id, { paths: [take] })).files
      assert.equal(file.originalRemoved, true)
    } else {
      await assert.rejects(store.importSource(id, { paths: [take] }), /writable by its group/)
      assert.equal(fs.readFileSync(take, 'utf8'), 'take')
    }
  }
)

test(
  'An original in a read-only folder is copied and kept, never linked',
  { skip: !unprivileged },
  async (t) => {
    const { store, id, folder, outside } = await workspace(t)
    const locked = path.join(outside, 'Card')
    const take = write(path.join(locked, 'take.mp4'), 'take')
    fs.chmodSync(locked, 0o555)
    let file
    try {
      ;[file] = (await store.importSource(id, { paths: [take] })).files
    } finally {
      fs.chmodSync(locked, 0o755)
    }
    assert.equal(file.method, 'copied')
    assert.equal(file.originalRemoved, false)
    assert.match(file.warning, /Original kept · its folder is read-only/)
    assert.equal(fs.readFileSync(take, 'utf8'), 'take')
    const copy = path.join(folder, 'Source/take.mp4')
    assert.equal(fs.readFileSync(copy, 'utf8'), 'take')
    assert.notEqual(fs.statSync(copy).ino, fs.statSync(take).ino)
    assert.equal(fs.statSync(copy).nlink, 1)
  }
)
