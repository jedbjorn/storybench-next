import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  mkdtempSync,
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
  symlinkSync,
  realpathSync,
  unlinkSync,
  readdirSync
} from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { pluginSetup, refreshInstalledPlugins } from '../lib/plugin-setup.js'
import { nativePlugin } from '../lib/agents.js'
import { directoryLink, windows } from './test-platform.js'

const open = { id: 'opencode', name: 'OpenCode', executable: process.execPath }
const names = ['storybench-video', 'storybench-slides']
const nativeMarket = 'storybench-native'
const oldMarket = 'storybench-local'
const oldNames = ['video-pipeline', 'presentation-pipeline']
const oldVersion = '1.0.0-sb.001122334455'
const sha = (data) => createHash('sha256').update(data).digest('hex')
const read = (file) => JSON.parse(readFileSync(file, 'utf8'))
function write(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, value)
}

function make(t, clients = [open], options = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "Storybench owner's plugins ")))
  t.after(() => rmSync(home, { force: true, recursive: true }))
  const root = join(home, 'My library')
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: home,
    CODEX_HOME: join(home, '.codex'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local/share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_STATE_HOME: join(home, '.local/state'),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    HTTP_PROXY: 'http://127.0.0.1:1',
    ALL_PROXY: 'http://127.0.0.1:1',
    ...(windows
      ? {
          SystemRoot: process.env.SystemRoot,
          USERPROFILE: home,
          LOCALAPPDATA: join(home, 'AppData/Local'),
          APPDATA: join(home, 'AppData/Roaming'),
          TEMP: home,
          TMP: home
        }
      : {})
  }
  for (const path of [env.CODEX_HOME, env.CLAUDE_CONFIG_DIR, root]) mkdirSync(path)
  const config = { home, root, env, clients, ...options }
  const call = (data) => pluginSetup(config, data)
  const refresh = () => refreshInstalledPlugins(config)
  const run = (action) => call({ action, providers: clients.map((c) => c.id) })
  return { env, home, root, base: join(home, '.local/share/storybench-next'), run, call, refresh }
}

function inventory(root) {
  const files = {}
  function visit(relative) {
    for (const entry of readdirSync(join(root, relative), { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : 1
    )) {
      const file = join(relative, entry.name)
      if (entry.isDirectory()) visit(file)
      else files[file] = sha(readFileSync(join(root, file)))
    }
  }
  visit('')
  return files
}

function fakeCLI(profile, id) {
  const rows = new Map()
  const markets = new Map()
  const calls = []
  const codex = id === 'codex'
  const cli = {
    rows,
    markets,
    calls,
    async execute(_file, [_plugin, command, arg, path]) {
      calls.push([command, arg, path])
      const reply = (value) => ({ stdout: JSON.stringify(value) })
      switch (command) {
        case 'marketplace':
          if (arg === 'list') {
            const marketplaces = [...markets].map(([name, root]) => ({ name, root }))
            return reply(codex ? { marketplaces } : marketplaces)
          }
          if (arg === 'add') {
            const { name } = read(join(path, '.claude-plugin/marketplace.json'))
            markets.set(name, path)
          }
          if (arg === 'remove') markets.delete(path)
          return reply({})
        case 'list':
          if (codex) {
            assert.equal(arg, '--marketplace')
            assert.notEqual(path, 'personal-tools', 'Setup never queries a foreign catalog.')
            return reply({
              installed: [...rows.values()].filter((row) => row.pluginId.endsWith('@' + path))
            })
          }
          return reply([...rows.values()])
        case 'add':
        case 'install':
        case 'update': {
          if (cli.fail === arg) throw Error('Fixture CLI failure')
          const [name, market] = arg.split('@')
          const source = join(markets.get(market), name)
          const { version } = read(join(source, '.claude-plugin/plugin.json'))
          const destination = join(profile(), 'plugins/cache', market, name, version)
          cpSync(source, destination, { recursive: true, force: false })
          rows.set(arg, { id: arg, pluginId: arg, enabled: true, scope: 'user', version })
          return reply({})
        }
        case 'remove':
        case 'uninstall':
          rows.delete(arg)
          return reply({})
        default:
          throw Error('Unexpected CLI command: ' + command)
      }
    }
  }
  return cli
}

function fakeSetup(t, id = 'codex', options = {}) {
  const client = { id, name: id, executable: process.execPath }
  let profile
  const cli = fakeCLI(() => profile, id)
  const setup = make(t, [client], { execute: cli.execute, ...options })
  profile = id === 'codex' ? setup.env.CODEX_HOME : setup.env.CLAUDE_CONFIG_DIR
  return { ...setup, profile, cli, catalog: join(setup.base, 'marketplace', id + '-native') }
}

function legacyInstall(fixture, id) {
  const { base, profile, cli } = fixture
  const catalog = join(base, 'marketplace', id)
  const state = { market: true, owned: {} }
  for (const name of oldNames) {
    const source = join(catalog, name)
    const target = join(profile, 'plugins/cache', oldMarket, name, oldVersion)
    write(join(source, 'skills/setup/SKILL.md'), 'Old managed skill for ' + name)
    cpSync(source, target, { recursive: true })
    state.owned[name] = { version: oldVersion, files: inventory(target) }
    const key = name + '@' + oldMarket
    cli.rows.set(key, { id: key, pluginId: key, enabled: true, scope: 'user', version: oldVersion })
  }
  write(catalog + '.sha256', sha(JSON.stringify(inventory(catalog))))
  write(join(base, id + '-' + sha(profile) + '.json'), JSON.stringify(state))
  cli.markets.set(oldMarket, catalog)
  const external = join(fixture.home, 'Personal marketplace')
  const personal = 'video-pipeline@personal-tools'
  write(join(external, 'video-pipeline/skills/setup/SKILL.md'), 'Personal video skill')
  cli.markets.set('personal-tools', external)
  cli.rows.set(personal, {
    id: personal,
    pluginId: personal,
    enabled: true,
    scope: 'user',
    version: oldVersion
  })
  return { catalog, external, personal }
}

test('bundled setup needs neither a checkout nor a download consent flag', async (t) => {
  const { home, call, run, env } = make(t)
  env.STORYBENCH_PLUGINS = join(home, 'Absent legacy checkout')
  assert.equal((await run('status')).ready, true)
  assert.equal(
    (await call({ action: 'install', providers: ['opencode'], download: true })).providers[0].installed,
    true
  )
  assert.equal(existsSync(join(home, 'Repos')), false)
  await assert.rejects(call({ action: 'install', providers: [] }))
  await assert.rejects(call({ action: 'install', providers: ['bad'] }))
  await assert.rejects(call({ action: 'install', providers: ['opencode'], command: 'run' }))
})

test('incomplete bundled packages do not touch client profiles', async (t) => {
  let home
  const fixture = make(t, [open], { packagePath: (name) => join(home, name) })
  home = fixture.home
  const result = await fixture.run('install')
  assert.equal(result.ready, false)
  assert.match(result.error, /Incomplete bundled Storybench plugin/)
  assert.equal(existsSync(join(fixture.root, '.opencode')), false)
})

function checkEntryGuide(file) {
  const guide = readFileSync(file, 'utf8')
  assert.match(guide, /^description: .*interactive HTML assets/m)
  assert.match(guide, /^description: .*archive and restore/m)
  assert.match(guide, /workspace_admin[\s\S]*discover[\s\S]*includeArchived/)
  assert.match(guide, /create_productions[\s\S]*sourceId/)
  assert.match(
    guide,
    /edit_production with productionId and revision[\s\S]*archived=true.*archived=false/
  )
  assert.match(guide, /Omit productionId.*revision from project_context/)
  assert.match(guide, /whole-project retirement[\s\S]*schedules deletion/)
  assert.match(guide, /project_context scope html/)
  assert.match(guide, /relative URLs for offline/)
  assert.match(guide, /register_artifact once for Assets\/<name>\/index\.html/)
}

test('OpenCode upgrades managed entry skills for HTML assets and production management', async (t) => {
  const { root, base, run } = make(t)
  const file = (name) => join(root, '.opencode/skills', name, 'SKILL.md')
  const owned = {}
  for (const name of names) {
    const previous = 'Earlier managed ' + name
    write(file(name), previous)
    owned[name] = sha(previous)
  }
  write(join(base, 'opencode-' + sha(root) + '.json'), JSON.stringify({ owned }))
  assert((await run('status')).providers[0].updateAvailable)
  assert((await run('install')).providers[0].installed)
  for (const name of names) checkEntryGuide(file(name))
  assert(!(await run('status')).providers[0].updateAvailable)
})

test('OpenCode repairs managed guides and preserves customized or linked paths', async (t) => {
  const { home, root, run } = make(t)
  const external = join(home, 'external')
  mkdirSync(external)
  symlinkSync(external, join(root, '.opencode'), directoryLink)
  assert((await run('install')).providers[0].error)
  assert.deepEqual(readdirSync(external), [])
  unlinkSync(join(root, '.opencode'))
  const video = join(root, '.opencode/skills/storybench-video/SKILL.md')
  const slides = join(root, '.opencode/skills/storybench-slides/SKILL.md')
  assert((await run('install')).providers[0].installed)
  unlinkSync(video)
  assert(!(await run('status')).providers[0].installed)
  assert((await run('install')).providers[0].installed)
  writeFileSync(slides, 'customized')
  assert(!(await run('install')).providers[0].installed)
  const after = await run('remove')
  assert.match(after.providers[0].detail, /custom/)
  assert.equal(readFileSync(slides, 'utf8'), 'customized')
  assert(!existsSync(video))
  write(video, readFileSync(join(nativePlugin(names[0]), 'SKILL.md')))
  assert(existsSync(video))
  await run('remove')
  assert(existsSync(video), 'An identical guide outside the ownership record is preserved.')
})

for (const id of ['codex', 'claude']) {
  test(id + ' installs native IDs before retiring unchanged legacy plugins', async (t) => {
    const fixture = fakeSetup(t, id)
    const { cli, run, profile, catalog } = fixture
    const old = legacyInstall(fixture, id)
    const customized = join(
      profile,
      'plugins/cache',
      oldMarket,
      oldNames[1],
      oldVersion,
      'skills/setup/SKILL.md'
    )
    const oldVideoKey = oldNames[0] + '@' + oldMarket
    const oldSlidesKey = oldNames[1] + '@' + oldMarket
    const oldHash = readFileSync(old.catalog + '.sha256', 'utf8')
    assert(!(await run('status')).providers[0].installed)
    cli.fail = names[1] + '@' + nativeMarket
    assert((await run('install')).providers[0].error)
    assert(
      cli.rows.has(oldVideoKey) && cli.rows.has(oldSlidesKey),
      'Failed native install leaves the old plugins in place.'
    )
    cli.fail = undefined
    writeFileSync(customized, 'locally customized legacy plugin')
    const upgraded = (await run('install')).providers[0]
    assert(upgraded.installed && upgraded.managed && !upgraded.error, JSON.stringify(upgraded))
    assert(!cli.rows.has(oldVideoKey))
    assert(cli.rows.has(oldSlidesKey))
    assert(cli.rows.has(old.personal))
    assert.equal(readFileSync(customized, 'utf8'), 'locally customized legacy plugin')
    assert.equal(sha(JSON.stringify(inventory(old.catalog))), oldHash)
    assert.equal(
      readFileSync(join(old.external, 'video-pipeline/skills/setup/SKILL.md'), 'utf8'),
      'Personal video skill'
    )
    for (const name of names) {
      assert(cli.rows.has(name + '@' + nativeMarket))
      assert.deepEqual(readdirSync(join(catalog, name, 'skills')), [name])
      assert(existsSync(join(catalog, name, 'resources/steps/setup/SKILL.md')))
      assert(existsSync(join(catalog, name, 'NOTICE')))
      assert(existsSync(join(catalog, name, 'LICENSE')))
      const manifest = read(join(catalog, name, '.' + id + '-plugin/plugin.json'))
      assert(!manifest.mcpServers)
      assert.match(manifest.description, /interactive HTML assets/)
      assert.match(manifest.description, /archive and restore/)
      checkEntryGuide(
        join(profile, 'plugins/cache', nativeMarket, name, manifest.version, 'skills', name, 'SKILL.md')
      )
    }
    const removed = (await run('remove')).providers[0]
    assert(!removed.installed && !removed.managed && !removed.error, JSON.stringify(removed))
    assert(cli.rows.has(oldSlidesKey) && cli.rows.has(old.personal))
  })
}

test('a bundled change updates just its matching, unchanged native cache', async (t) => {
  let home
  const packagePath = (name) => join(home, 'Bundled fixture', name)
  const fixture = fakeSetup(t, 'codex', { packagePath })
  const { catalog, cli, profile, run } = fixture
  home = fixture.home
  for (const name of names) {
    for (const file of ['SKILL.md', 'skills/setup/SKILL.md', 'delegation.md', 'LICENSE', 'NOTICE'])
      write(join(packagePath(name), file), name)
    write(join(packagePath(name), '.mcp.json'), 'Untrusted connector declaration')
  }
  assert((await run('install')).providers[0].installed)
  const video = names[0] + '@' + nativeMarket
  const slides = names[1] + '@' + nativeMarket
  const first = cli.rows.get(video).version
  const slidesFirst = cli.rows.get(slides).version
  assert(!existsSync(join(catalog, names[0], '.mcp.json')))
  const managed = join(
    profile,
    'plugins/cache',
    nativeMarket,
    names[0],
    first,
    'resources/steps/setup/SKILL.md'
  )
  unlinkSync(managed)
  assert(!(await run('status')).providers[0].installed)
  assert((await run('install')).providers[0].installed)
  const original = readFileSync(managed)
  writeFileSync(managed, 'my changes')
  writeFileSync(join(packagePath(names[0]), 'skills/setup/SKILL.md'), 'updated bundled skill')
  assert((await run('status')).providers[0].updateAvailable)
  assert(!(await run('install')).providers[0].installed)
  assert.equal(cli.rows.get(video).version, first)
  assert((await run('remove')).providers[0].error)
  assert.equal(readFileSync(managed, 'utf8'), 'my changes')
  writeFileSync(managed, original)
  assert((await run('install')).providers[0].installed)
  assert.notEqual(cli.rows.get(video).version, first)
  assert.equal(cli.rows.get(slides).version, slidesFirst)
  assert.equal(
    readFileSync(join(catalog, names[0], 'resources/steps/setup/SKILL.md'), 'utf8'),
    'updated bundled skill'
  )
})

test('a fully managed legacy marketplace is retired without touching standalone plugins', async (t) => {
  const fixture = fakeSetup(t)
  const { cli, run } = fixture
  const { personal } = legacyInstall(fixture, 'codex')
  assert((await run('install')).providers[0].installed)
  assert.equal(cli.markets.has(oldMarket), false)
  assert(cli.markets.has('personal-tools'))
  assert(cli.rows.has(personal))
})

for (const id of ['codex', 'claude']) {
  const executable = process.env['STORYBENCH_TEST_' + id.toUpperCase()]
  test(
    id + ' loads bundled Storybench plugins in an empty native profile',
    {
      skip: !executable && 'Set STORYBENCH_TEST_' + id.toUpperCase()
    },
    async (t) => {
      const packagePath = (name) => join(base, 'fixture-bundle', name)
      const { base, env, run, refresh } = make(t, [{ id, name: id, executable }], { packagePath })
      for (const name of names) cpSync(nativePlugin(name), packagePath(name), { recursive: true })
      const catalog = join(base, 'marketplace', id + '-native')
      const profile = id === 'codex' ? env.CODEX_HOME : env.CLAUDE_CONFIG_DIR
      const installed = (await run('install')).providers[0]
      assert(installed.installed && installed.managed && !installed.error, JSON.stringify(installed))
      for (const name of names) {
        const { version } = read(join(catalog, name, '.claude-plugin/plugin.json'))
        const target = join(profile, 'plugins/cache', nativeMarket, name, version)
        assert.deepEqual(readdirSync(join(target, 'skills')), [name])
        assert.deepEqual(
          readFileSync(join(target, 'skills', name, 'SKILL.md')),
          readFileSync(join(nativePlugin(name), 'SKILL.md'))
        )
        assert(existsSync(join(target, 'resources/steps/setup/SKILL.md')))
      }
      assert((await run('install')).providers[0].installed)
      const guide = join(packagePath(names[0]), 'SKILL.md')
      writeFileSync(guide, readFileSync(guide, 'utf8') + '\nUpdated guide.\n')
      assert.deepEqual(await refresh(), [])
      const refreshed = (await run('status')).providers[0]
      assert(refreshed.installed && !refreshed.updateAvailable, JSON.stringify(refreshed))
      assert.notEqual(refreshed.versions, installed.versions)
      const removed = (await run('remove')).providers[0]
      assert(!removed.installed && !removed.managed && !removed.error, JSON.stringify(removed))
    }
  )
}

for (const id of ['codex', 'claude']) {
  test(id + ' automatic refresh only updates enabled, unchanged, managed plugins', async (t) => {
    let home
    const packagePath = (name) => join(home, 'bundle', name)
    const fixture = fakeSetup(t, id, { packagePath })
    home = fixture.home
    const { cli, run, refresh, profile } = fixture
    for (const name of names)
      for (const file of ['SKILL.md', 'skills/setup/SKILL.md', 'delegation.md', 'LICENSE', 'NOTICE'])
        write(join(packagePath(name), file), name)
    assert.deepEqual(await refresh(), [])
    assert.deepEqual(cli.calls, [])
    assert((await run('install')).providers[0].installed)
    cli.calls.length = 0
    await refresh()
    assert.deepEqual(cli.calls, [])
    const [video, slides] = names.map((name) => name + '@' + nativeMarket)
    const before = cli.rows.get(video).version
    const other = cli.rows.get(slides)
    other.enabled = false
    for (const name of names) write(join(packagePath(name), 'SKILL.md'), 'new ' + name)
    cli.fail = video
    assert.match((await refresh())[0], /Could not run/)
    assert.equal(cli.rows.get(video).version, before)
    cli.fail = undefined
    assert.deepEqual(await refresh(), [])
    const updated = cli.rows.get(video).version
    assert.notEqual(updated, before)
    assert.equal(cli.rows.get(slides), other)
    assert.equal(other.enabled, false)
    cli.rows.delete(slides)
    const guide = join(
      profile,
      'plugins/cache',
      nativeMarket,
      names[0],
      updated,
      'skills',
      names[0],
      'SKILL.md'
    )
    write(guide, 'my edits')
    write(join(packagePath(names[0]), 'SKILL.md'), 'newer')
    await refresh()
    assert.equal(readFileSync(guide, 'utf8'), 'my edits')
    assert.equal(cli.rows.get(video).version, updated)
    assert(!cli.rows.has(slides))
  })
}

test('OpenCode automatic refresh skips removed or edited skills while updating managed guides', async (t) => {
  const { root, base, refresh } = make(t)
  const file = (name) => join(root, '.opencode/skills', name, 'SKILL.md')
  const owned = Object.fromEntries(names.map((name) => [name, sha('previous')]))
  write(join(base, 'opencode-' + sha(root) + '.json'), JSON.stringify({ owned }))
  write(file(names[0]), 'previous')
  assert.deepEqual(await refresh(), [])
  checkEntryGuide(file(names[0]))
  assert(!existsSync(file(names[1])))
  write(file(names[1]), 'custom')
  await refresh()
  assert.equal(readFileSync(file(names[1]), 'utf8'), 'custom')
})
