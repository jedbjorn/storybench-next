import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { chromiumExecutable, runtimeEnv } from '../lib/platform.js'
import { Store } from '../lib/store.js'
import { discover } from '../lib/chat.js'
import { directoryLink, fixtureClient, windows } from './test-platform.js'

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

test('Windows media tools preserve desktop PATH entries and use the bundled runtime first', () => {
  const env = {
    Path: '"C:\\User tools";C:\\Storybench\\Runtime;relative;C:\\Windows\\System32',
    TEMP: 'C:\\Temp'
  }
  const isolated = runtimeEnv(env, 'win32', 'x64', 'C:\\storybench\\runtime\\node.exe')
  assert.deepEqual(isolated, {
    PATH: 'C:\\storybench\\runtime;C:\\User tools;C:\\Windows\\System32',
    TEMP: env.TEMP
  })
  assert.equal(Object.keys(env).includes('PATH'), false)
})

test('Windows Chromium selection supports system-wide Edge and per-user Chrome', () => {
  const env = {
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    LOCALAPPDATA: 'C:\\Users\\Reviewer\\AppData\\Local',
    Path: '"D:\\Browsers"'
  }
  for (const file of [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Users\\Reviewer\\AppData\\Local\\Google\\Chrome\\Application\\chrome.exe',
    'D:\\Browsers\\chrome.exe'
  ]) {
    assert.equal(
      chromiumExecutable({ platform: 'win32', env, available: (candidate) => candidate === file }),
      file
    )
  }
  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  assert.equal(
    chromiumExecutable({
      platform: 'win32',
      env: { SYSTEMROOT: 'C:\\Windows' },
      available: (candidate) => candidate === edge
    }),
    edge
  )
})

test('uploads retain IDs through a library alias and avoid case and Unicode equivalent names', async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), 'storybench-platform-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const library = join(tmp, 'Library')
  const alias = join(tmp, 'Library alias')
  const store = new Store(library)
  await symlink(library, alias, directoryLink)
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

test(
  'Windows rejects path aliases and device names when looking up workspace files',
  { skip: !windows },
  async () => {
    const { relativePath } = await import('../lib/storage-files.js')
    assert.equal(relativePath('Drafts/Video/Review.mp4'), 'Drafts/Video/Review.mp4')
    for (const name of ['Aux.mp4', 'LPT².mp4', 'title.', 'title ']) {
      assert.throws(() => relativePath('Drafts/Video/' + name), /Invalid workspace path/)
    }
  }
)

test(
  'Windows discovers a standalone client and the native npm executables',
  { skip: !windows },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'Storybench Windows agents '))
    t.after(() => rm(home, { recursive: true, force: true }))
    const { arch } = process
    const triple = (arch === 'arm64' ? 'aarch64' : 'x86_64') + '-pc-windows-msvc'
    const commands = await Promise.all(
      [
        [
          'codex',
          join(
            home,
            'node_modules/@openai/codex/node_modules',
            '@openai/codex-win32-' + arch,
            'vendor',
            triple,
            'bin'
          )
        ],
        ['claude', home],
        ['opencode', join(home, 'node_modules', 'opencode-windows-' + arch, 'bin')]
      ].map(async ([id, dir]) => {
        await mkdir(dir, { recursive: true })
        return fixtureClient(dir, id)
      })
    )
    assert.deepEqual(
      discover({ Path: '"' + home + '"' }).map(({ executable }) => executable),
      commands
    )
  }
)
