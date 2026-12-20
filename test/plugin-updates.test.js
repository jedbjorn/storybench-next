import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import {
  activePlugins,
  installPlugins,
  pluginBundle,
  pluginHighWater,
  pluginHome,
  pluginManifest,
  readBundle
} from '../lib/plugin-updates.js'
import { latestPlugins, updateService } from '../lib/updates.js'

const repository = 'jedbjorn/storybench-next'
const current = 'v3.12.1'
const version = 'plugins-v3.12.1.2'
const index = 'https://api.github.com/repos/' + repository + '/releases?per_page=100'
const releases = 'https://github.com/' + repository + '/releases'
const base = releases + '/download/' + version + '/'
const { privateKey, publicKey } = generateKeyPairSync('ed25519')

const minimal = {
  'storybench-video/SKILL.md': 'video guide',
  'storybench-video/delegation.md': 'video delegation',
  'storybench-video/skills/setup/SKILL.md': 'video setup',
  'storybench-video/tools/channel.py': 'print("channel")',
  'storybench-video/tools/thumbnail.py': 'print("portrait")',
  'storybench-slides/SKILL.md': 'slides guide',
  'storybench-slides/delegation.md': 'slides delegation',
  'storybench-slides/skills/setup/SKILL.md': 'slides setup',
  'storybench-slides/tools/deck.py': 'print("deck")'
}
function bundle(files = minimal, tag = version, extra = {}) {
  const encoded = Object.fromEntries(
    Object.entries(files).map(([path, body]) => [path, Buffer.from(body).toString('base64')])
  )
  return gzipSync(JSON.stringify({ format: 1, version: tag, files: encoded, ...extra }))
}
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
function signed(fields = {}, bytes = bundle()) {
  const manifest = JSON.stringify({
    repository,
    kind: 'plugins',
    version,
    app: '3.12.1',
    assets: { [pluginBundle]: sha(bytes) },
    ...fields
  })
  return JSON.stringify({
    manifest,
    signature: sign(null, Buffer.from(manifest), privateKey).toString('base64')
  })
}
function home(t) {
  const dir = mkdtempSync(join(tmpdir(), 'storybench plugins α '))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function fixture(options = {}) {
  const assets = [pluginManifest, pluginBundle].map((name) => ({ name }))
  const calls = [],
    installs = []
  let busy = false
  const responses = {
    [index]: JSON.stringify([
      { tag_name: 'plugins-v3.12.1.1', assets },
      { tag_name: version, assets },
      { tag_name: 'plugins-v3.12.2.9', assets },
      { tag_name: 'plugins-v3.12.1.7', draft: true, assets },
      { tag_name: current, assets: [] }
    ]),
    [base + pluginManifest]: signed(),
    [base + pluginBundle]: bundle()
  }
  const update = updateService({
    current,
    key: publicKey,
    platform: 'linux',
    install: null,
    busy: () => busy,
    plugins: () => 'plugins-v3.12.1.1',
    highWater: () => 1,
    async get(url, limit) {
      calls.push([url, limit])
      assert.ok(Object.hasOwn(responses, url), url)
      const body = responses[url]
      if (body instanceof Error) throw body
      return body
    },
    installPluginFiles: (...args) => installs.push(args),
    ...options
  })
  return {
    responses,
    calls,
    installs,
    busy: (value) => (busy = value),
    check: () => update({ action: 'check' }),
    install: (fields) => update({ action: 'install-plugins', version, confirm: true, ...fields })
  }
}

test('plugin releases target exactly the running app version and a newer revision', () => {
  const list = [
    { tag_name: 'plugins-v3.12.1.1' },
    { tag_name: 'plugins-v3.12.1.4' },
    { tag_name: 'plugins-v3.12.1.9', draft: true },
    { tag_name: 'plugins-v3.12.1.8', prerelease: true },
    { tag_name: 'plugins-v3.12.2.1' },
    { tag_name: 'plugins-v3.12.1.05' },
    { tag_name: 'plugins-v3.12.1.0' },
    { tag_name: 'v3.12.2' }
  ]
  assert.equal(latestPlugins(list, current, null).tag_name, 'plugins-v3.12.1.4')
  assert.equal(latestPlugins(list, current, 'plugins-v3.12.1.4'), undefined)
  assert.equal(latestPlugins(list, 'v3.12.0', null), undefined)
  // After a fallback to the bundled plugins, offer the installed revision again but never an older one.
  assert.equal(latestPlugins(list, current, null, 4).tag_name, 'plugins-v3.12.1.4')
  assert.equal(latestPlugins([list[0]], current, null, 4), undefined)
})

test('a signed plugin release installs only after confirmation and verification', async () => {
  const f = fixture()
  await assert.rejects(f.install(), /confirm/)
  const status = await f.check()
  assert.deepEqual(status, {
    current,
    plugins: {
      current: 'plugins-v3.12.1.1',
      version,
      url: releases + '/tag/' + version,
      ready: true
    }
  })
  await assert.rejects(f.install({ confirm: 'yes' }), /confirm/)
  await assert.rejects(f.install({ version: 'plugins-v3.12.1.1' }), /confirm/)
  assert.deepEqual(await f.install(), { plugins: version })
  assert.equal(f.installs.length, 1)
  const [files, tag] = f.installs[0]
  assert.equal(tag, version)
  assert.equal(files.get('storybench-video/tools/thumbnail.py').toString(), 'print("portrait")')
  await assert.rejects(f.install(), /confirm/)
  assert.deepEqual(f.calls, [
    [index, 4_000_000],
    [base + pluginManifest, 16384],
    [base + pluginBundle, 16_000_000]
  ])
})

test('tampered, replayed or mismatched plugin manifests are reported without blocking app updates', async () => {
  const f = fixture()
  const tampered = JSON.parse(signed())
  tampered.manifest += ' '
  const appManifest = JSON.stringify({ repository, version, assets: { [pluginBundle]: sha(bundle()) } })
  const replay = JSON.stringify({
    manifest: appManifest,
    signature: sign(null, Buffer.from(appManifest), privateKey).toString('base64')
  })
  for (const [body, error] of [
    [JSON.stringify(tampered), /plugin signature/],
    [replay, /plugin manifest/],
    [signed({ kind: undefined }), /plugin manifest/],
    [signed({ app: '3.12.0' }), /plugin manifest/],
    [signed({ version: 'plugins-v3.12.1.1' }), /plugin manifest/],
    [signed({ repository: 'someone/else' }), /plugin manifest/],
    [signed({ assets: { [pluginBundle]: 'nope' } }), /plugin manifest/]
  ]) {
    f.responses[base + pluginManifest] = body
    const status = await f.check()
    assert.equal(status.current, current)
    assert.match(status.plugins.error, error)
    await assert.rejects(f.install(), /confirm/)
  }
  assert.deepEqual(f.installs, [])
})

test('corrupt downloads, busy work and source checkouts never install plugins', async () => {
  const f = fixture()
  await f.check()
  f.responses[base + pluginBundle] = Buffer.from('damaged')
  await assert.rejects(f.install(), /checksum mismatch/)
  f.responses[base + pluginBundle] = bundle()
  f.busy(true)
  await assert.rejects(f.install(), /active work/)
  f.busy(false)
  const forged = bundle({ ...minimal, 'storybench-video/../escape.py': 'x' })
  f.responses[base + pluginManifest] = signed({}, forged)
  f.responses[base + pluginBundle] = forged
  await f.check()
  await assert.rejects(f.install(), /Invalid plugin bundle path/)
  assert.deepEqual(f.installs, [])
  const checkout = fixture({ installPluginFiles: null })
  const status = await checkout.check()
  assert.equal(status.plugins.ready, false)
  await assert.rejects(checkout.install(), /confirm/)
})

test('bundles reject unsafe paths, other plugins, wrong versions and missing entry files', () => {
  assert.equal(readBundle(bundle(), version).size, Object.keys(minimal).length)
  for (const path of [
    '../escape.py',
    '/etc/passwd',
    'storybench-video/../../x',
    'storybench-video/./x',
    'storybench-video\\..\\x',
    'storybench-video/.hidden',
    'storybench-video/trailing.',
    'other-plugin/tool.py',
    'storybench-video',
    'storybench-video//x',
    'STORYBENCH-VIDEO/SKILL.md',
    'storybench-video/tools/nul',
    'storybench-video/tools/COM1.py',
    'storybench-video/tools/__pycache__/kit.cpython-314.pyc',
    'storybench-video/tools/kit.pyc'
  ])
    assert.throws(
      () => readBundle(bundle({ ...minimal, [path]: 'x' }), version),
      /Invalid plugin bundle/,
      path
    )
  assert.throws(
    () => readBundle(bundle({ ...minimal, 'storybench-video/Tools/Channel.py': 'x' }), version),
    /Invalid plugin bundle path/
  )
  const { ['storybench-slides/tools/deck.py']: _, ...missing } = minimal
  assert.throws(() => readBundle(bundle(missing), version), /Incomplete plugin bundle/)
  assert.throws(() => readBundle(bundle(), 'plugins-v3.12.1.3'), /Invalid plugin bundle/)
  assert.throws(
    () => readBundle(bundle(minimal, version, { format: 2 }), version),
    /Invalid plugin bundle/
  )
  assert.throws(() => readBundle(Buffer.from('not gzip'), version), /Could not read/)
})

test('stale staging from an interrupted install is removed on the next install', (t) => {
  const dir = home(t)
  const base = pluginHome(dir)
  mkdirSync(join(base, '.stage-old'), { recursive: true })
  writeFileSync(join(base, '.active.json-99'), '{}')
  const old = new Date(Date.now() - 2 * 3600_000)
  utimesSync(join(base, '.stage-old'), old, old)
  utimesSync(join(base, '.active.json-99'), old, old)
  mkdirSync(join(base, '.stage-recent'))
  installPlugins(readBundle(bundle(), version), version, { home: dir })
  assert.equal(existsSync(join(base, '.stage-old')), false)
  assert.equal(existsSync(join(base, '.active.json-99')), false)
  assert.equal(existsSync(join(base, '.stage-recent')), true)
})

test('installed bundles activate for the matching installed app and fall back when changed', (t) => {
  const dir = home(t)
  const app = join(dir, 'app')
  mkdirSync(app)
  const options = { home: dir, version: '3.12.1', source: app }
  assert.equal(activePlugins(options), null)
  installPlugins(
    readBundle(bundle(minimal, 'plugins-v3.12.1.1'), 'plugins-v3.12.1.1'),
    'plugins-v3.12.1.1',
    {
      home: dir
    }
  )
  const first = activePlugins(options)
  assert.equal(first.version, 'plugins-v3.12.1.1')
  assert.equal(
    readFileSync(join(first.root, 'storybench-video/tools/thumbnail.py'), 'utf8'),
    'print("portrait")'
  )
  for (const tag of ['plugins-v3.12.1.2', 'plugins-v3.12.1.3'])
    installPlugins(readBundle(bundle(minimal, tag), tag), tag, { home: dir })
  assert.equal(activePlugins(options).version, 'plugins-v3.12.1.3')
  // Keep the previous bundle for sessions that already read its paths.
  assert.equal(existsSync(join(pluginHome(dir), 'plugins-v3.12.1.2')), true)
  assert.equal(existsSync(join(pluginHome(dir), 'plugins-v3.12.1.1')), false)
  assert.equal(activePlugins({ ...options, version: '3.12.2' }), null)
  // Running a tool writes bytecode beside it. That is not a change to the release.
  const tools = join(pluginHome(dir), 'plugins-v3.12.1.3', 'storybench-video', 'tools')
  mkdirSync(join(tools, '__pycache__'))
  writeFileSync(join(tools, '__pycache__', 'channel.cpython-314.pyc'), 'bytecode')
  writeFileSync(join(tools, '.DS_Store'), 'finder')
  assert.equal(activePlugins(options).version, 'plugins-v3.12.1.3')
  assert.equal(pluginHighWater('3.12.1', { home: dir }), 3)
  assert.equal(pluginHighWater('3.12.2', { home: dir }), 0)
  // A reinstall of an older revision keeps the high-water mark.
  installPlugins(
    readBundle(bundle(minimal, 'plugins-v3.12.1.2'), 'plugins-v3.12.1.2'),
    'plugins-v3.12.1.2',
    {
      home: dir
    }
  )
  assert.equal(pluginHighWater('3.12.1', { home: dir }), 3)
  installPlugins(
    readBundle(bundle(minimal, 'plugins-v3.12.1.3'), 'plugins-v3.12.1.3'),
    'plugins-v3.12.1.3',
    {
      home: dir
    }
  )
  writeFileSync(join(app, '.git'), 'gitdir: elsewhere')
  assert.equal(activePlugins(options), null)
  rmSync(join(app, '.git'))
  writeFileSync(join(pluginHome(dir), 'plugins-v3.12.1.3', 'storybench-video', 'SKILL.md'), 'edited')
  assert.equal(activePlugins(options), null)
  writeFileSync(join(pluginHome(dir), 'active.json'), '{')
  assert.equal(activePlugins(options), null)
})

test('only an activated plugin bundle refreshes clients and client failures leave the bundle active', async () => {
  const events = []
  const f = fixture({
    installPluginFiles: () => events.push('activated'),
    refreshPlugins: () => {
      events.push('refreshed')
      return ['Client unavailable']
    }
  })
  await f.check()
  assert.deepEqual(events, [])
  assert.deepEqual(await f.install(), { plugins: version, warnings: ['Client unavailable'] })
  assert.deepEqual(events, ['activated', 'refreshed'])
})
