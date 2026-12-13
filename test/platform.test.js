import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { chromiumExecutable, runtimeEnv } from '../lib/platform.js'
import { Store } from '../lib/store.js'

test('desktop media tools inherit PATH and both Homebrew locations, native first', () => {
  const env = { PATH: '/custom:/usr/bin', LANG: 'en_US.UTF-8' }
  assert.deepEqual(runtimeEnv(env, 'darwin', 'arm64'), {
    ...env,
    PATH: '/custom:/usr/bin:/opt/homebrew/bin:/usr/local/bin'
  })
  assert.equal(
    runtimeEnv(env, 'darwin', 'x64').PATH,
    '/custom:/usr/bin:/usr/local/bin:/opt/homebrew/bin'
  )
  assert.equal(
    runtimeEnv({ PATH: '/usr/local/bin:/custom' }, 'darwin', 'arm64').PATH,
    '/usr/local/bin:/custom:/opt/homebrew/bin'
  )
  assert.equal(runtimeEnv(env, 'linux'), env)
  assert.equal(env.PATH, '/custom:/usr/bin')
})

test('Chromium selection supports macOS apps, custom browser paths and Playwright installs', () => {
  const base = {
    platform: 'darwin',
    env: { PATH: '/usr/bin' },
    home: '/Users/Reviewer',
    bundled: '/cache/playwright/chrome'
  }
  for (const path of [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Users/Reviewer/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/opt/homebrew/bin/chromium',
    '/usr/local/bin/chromium',
    base.bundled
  ])
    assert.equal(chromiumExecutable({ ...base, available: (file) => file === path }), path)
  assert.equal(chromiumExecutable({ ...base, available: () => false }), undefined)
  assert.equal(
    chromiumExecutable({ ...base, platform: 'linux', available: () => true }),
    '/usr/bin/chromium'
  )
  assert.equal(
    chromiumExecutable({ ...base, env: { CHROMIUM: '/custom/Chrome' }, available: () => true }),
    '/custom/Chrome'
  )
})

test('uploads retain IDs through a library alias and avoid case and Unicode equivalent names', async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), 'storybench-platform-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const library = join(tmp, 'Library')
  const alias = join(tmp, 'Library alias')
  const store = new Store(library)
  await symlink(library, alias, 'dir')
  const { id } = await store.create({ name: 'Café', template: 'walkthrough' })
  const viaAlias = new Store(alias)
  const add = (name) => viaAlias.addFile(id, { kind: 'asset', name }, Readable.from(['demo']))
  const first = await add('Café.png')
  const other = await add('CAFE\u0301.png')
  assert.equal(other.name.normalize('NFC'), 'CAFÉ (2).png')
  const project = await store.get(id)
  assert.deepEqual(
    project.files.map((file) => file.id),
    [first.id, other.id]
  )
})
