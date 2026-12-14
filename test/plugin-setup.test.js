import test from 'node:test'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
  renameSync,
  symlinkSync,
  realpathSync,
  unlinkSync,
  readdirSync
} from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { pluginSetup } from '../lib/plugin-setup.js'
import { pluginDirectory, pluginName } from '../lib/agents.js'
import { directoryLink, shellFixture, windows } from './test-platform.js'

const open = { id: 'opencode', name: 'OpenCode', executable: process.execPath }
function make(t, clients = [open], prepare = async () => {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "Storybench owner's plugins ")))
  t.after(() => rmSync(home, { force: true, recursive: true }))
  const root = join(home, 'My library')
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    TMPDIR: home,
    CODEX_HOME: join(home, '.codex'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    HTTP_PROXY: 'http://127.0.0.1:1',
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
  const call = (data) => pluginSetup({ home, root, env, clients, prepare }, data)
  const run = (action) => call({ action, providers: clients.map((c) => c.id) })
  return { env, home, root, run, call }
}
function fixture(home) {
  const source = join(home, 'Repos', 'ai-plugins')
  const files = [
    join(pluginName('video-pipeline'), 'tools/channel.py'),
    join(pluginName('presentation-pipeline'), 'tools/deck.py')
  ]
  for (const path of files) {
    const file = join(pluginDirectory(source), path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, '# fixture')
  }
}

test('setup requires consent before provisioning and rejects unknown providers or command input', async (t) => {
  const { home, call, run, root } = make(t)
  assert.equal((await call({ action: 'status' })).ready, false)
  assert.match((await run('install')).error, /download/)
  assert(!existsSync(join(home, 'Repos')))
  assert(!existsSync(join(root, '.opencode')))
  await assert.rejects(call({ action: 'install', providers: [] }))
  await assert.rejects(call({ action: 'install', providers: ['bad'] }))
  await assert.rejects(call({ action: 'install', providers: ['opencode'], command: 'run' }))
  mkdirSync(join(home, 'Repos', 'ai-plugins'), { recursive: true })
  const result = await call({ action: 'install', providers: ['opencode'], download: true })
  assert(result.error)
  assert.deepEqual(readdirSync(join(home, 'Repos', 'ai-plugins')), [])
})

test('production dependencies are verified before installation and never on status or removal', async (t) => {
  const calls = []
  const { home, root, run } = make(t, [open], async (tools, env) => {
    calls.push([tools, env.HOME])
    throw Error('Whisper unavailable')
  })
  fixture(home)
  await run('status')
  const result = await run('install')
  assert.equal(result.error, 'Whisper unavailable')
  assert(!existsSync(join(root, '.opencode')))
  await run('remove')
  assert.deepEqual(calls, [[pluginDirectory(join(home, 'Repos', 'ai-plugins')), home]])
})

test('library skills install, repair and remove only unchanged managed copies', async (t) => {
  const { home, root, run } = make(t)
  fixture(home)
  const file = (kind) => join(root, '.opencode/skills/storybench-' + kind + '/SKILL.md')
  const slides = file('slides')
  const video = file('video')
  assert((await run('install')).providers[0].installed)
  assert((await run('status')).providers[0].managed)
  unlinkSync(video)
  assert(!(await run('status')).providers[0].installed)
  assert((await run('install')).providers[0].installed)
  writeFileSync(slides, 'customized')
  assert(!(await run('install')).providers[0].installed)
  const after = await run('remove')
  assert.match(after.providers[0].detail, /custom/)
  assert.equal(readFileSync(slides, 'utf8'), 'customized')
  assert(!existsSync(video))
})
test('unmanaged skills and library symlinks remain untouched', async (t) => {
  const { home, root, run } = make(t)
  fixture(home)
  const external = join(home, 'external')
  mkdirSync(external)
  symlinkSync(external, join(root, '.opencode'), directoryLink)
  assert((await run('install')).providers[0].error)
  assert.deepEqual(readdirSync(external), [])
  unlinkSync(join(root, '.opencode'))
  const video = join(root, '.opencode/skills/storybench-video/SKILL.md')
  mkdirSync(dirname(video), { recursive: true })
  writeFileSync(video, readFileSync('plugins/storybench-video/SKILL.md'))
  assert((await run('install')).providers[0].installed)
  assert(!(await run('remove')).providers[0].managed)
  assert(existsSync(video))
})

const checkout = process.env.STORYBENCH_TEST_PLUGINS
test(
  'Codex checks every local marketplace without waiting for a remote catalog',
  shellFixture,
  async (t) => {
    const client = { id: 'codex', name: 'Codex' }
    const { home, run } = make(t, [client])
    client.executable = join(home, 'codex')
    writeFileSync(
      client.executable,
      `#!/bin/sh
case "$*" in
  'plugin marketplace list --json')
    echo '{"marketplaces":[{"name":"personal"},{"name":"work"}]}' ;;
  'plugin list --marketplace personal --json')
    echo '{"installed":[{"pluginId":"video-pipeline@personal","enabled":true}]}' ;;
  'plugin list --marketplace work --json')
    echo '{"installed":[{"pluginId":"presentation-pipeline@work","enabled":true}]}' ;;
  *) exit 1 ;;
esac`,
      { mode: 0o755 }
    )
    const {
      providers: [result]
    } = await run('status')
    assert.equal(result.error, undefined)
    assert.equal(result.installed, true)
    assert.equal(result.managed, false)
  }
)

for (const id of ['codex', 'claude']) {
  const executable = process.env['STORYBENCH_TEST_' + id.toUpperCase()]
  test(
    id + ' installs and removes both native pipelines in a disposable profile',
    {
      skip:
        checkout && executable
          ? false
          : 'Set STORYBENCH_TEST_PLUGINS and STORYBENCH_TEST_' + id.toUpperCase()
    },
    async (t) => {
      const { env, home, run } = make(t, [{ id, name: id, executable }])
      env.STORYBENCH_PLUGINS = join(home, 'Private checkout')
      const local = pluginDirectory(env.STORYBENCH_PLUGINS)
      cpSync(pluginDirectory(resolve(checkout)), local, { recursive: true })
      const profile = id === 'codex' ? env.CODEX_HOME : env.CLAUDE_CONFIG_DIR
      const catalog = join(home, '.local/share/storybench-next/marketplace', id)
      const version = (name) =>
        JSON.parse(readFileSync(join(catalog, name, '.claude-plugin/plugin.json'), 'utf8')).version
      const cache = join(profile, 'plugins/cache/storybench-local')
      const fresh = await run('install')
      assert(fresh.providers[0].installed, JSON.stringify(fresh))
      assert(fresh.providers[0].managed)
      assert.equal(fresh.providers[0].updateAvailable, false)
      const again = await run('install')
      assert(again.providers[0].installed && !again.providers[0].error, JSON.stringify(again))
      for (const [name, skill] of [
        ['video-pipeline', 'draft'],
        ['presentation-pipeline', 'build']
      ]) {
        const target = join(cache, name, version(name))
        assert(fresh.providers[0].versions.includes(version(name)))
        assert(existsSync(join(target, 'skills', skill, 'SKILL.md')))
        assert(!existsSync(join(target, '.app.json')))
        const guide = name === 'video-pipeline' ? 'storybench-video' : 'storybench-slides'
        assert.deepEqual(
          readFileSync(join(target, 'skills', guide, 'SKILL.md')),
          readFileSync(join('plugins', guide, 'SKILL.md'))
        )
        const manifest = JSON.parse(readFileSync(join(target, '.' + id + '-plugin/plugin.json'), 'utf8'))
        assert.equal(manifest.name, name)
        assert(!manifest.mcpServers)
        assert.deepEqual(
          readFileSync(join(catalog, name, 'skills', skill, 'SKILL.md')),
          readFileSync(join(pluginDirectory(checkout), pluginName(name), 'skills', skill, 'SKILL.md'))
        )
      }
      const skill = join(cache, 'video-pipeline', version('video-pipeline'), 'skills/draft/SKILL.md')
      const original = readFileSync(skill)
      unlinkSync(skill)
      assert(!(await run('status')).providers[0].installed)
      const repaired = await run('install')
      assert(repaired.providers[0].installed && !repaired.providers[0].error, JSON.stringify(repaired))
      assert.deepEqual(readFileSync(skill), original)
      const previous = version('video-pipeline')
      const slidesVersion = version('presentation-pipeline')
      writeFileSync(
        join(local, pluginName('video-pipeline'), 'skills/draft/SKILL.md'),
        original + '\nRevised draft.\n'
      )
      assert((await run('status')).providers[0].updateAvailable)
      writeFileSync(skill, 'user-customized')
      assert(!(await run('install')).providers[0].installed)
      assert((await run('remove')).providers[0].error)
      assert.equal(readFileSync(skill, 'utf8'), 'user-customized')
      assert.equal(version('video-pipeline'), previous)
      writeFileSync(skill, original)
      const update = await run('install')
      assert(
        update.providers[0].installed &&
          !update.providers[0].updateAvailable &&
          !update.providers[0].error,
        JSON.stringify(update)
      )
      assert.notEqual(version('video-pipeline'), previous)
      assert.equal(version('presentation-pipeline'), slidesVersion)
      assert.match(
        readFileSync(
          join(cache, 'video-pipeline', version('video-pipeline'), 'skills/draft/SKILL.md'),
          'utf8'
        ),
        /Revised draft/
      )
      const after = await run('remove')
      assert(!after.providers[0].installed && !after.providers[0].managed, JSON.stringify(after))
      assert(!after.providers[0].error)
      assert(existsSync(join(catalog, 'video-pipeline')))

      // A creator may already have the upstream video plugin with personal edits.
      // Add only slides, then remove just those again.
      const personal = join(home, 'Personal marketplace')
      cpSync(catalog, personal, { recursive: true })
      const ownerVideo = pluginName('video-pipeline')
      if (windows) {
        renameSync(join(personal, 'video-pipeline'), join(personal, ownerVideo))
        for (const kind of ['claude', 'codex']) {
          const manifest = join(personal, ownerVideo, '.' + kind + '-plugin/plugin.json')
          const value = JSON.parse(readFileSync(manifest, 'utf8'))
          writeFileSync(manifest, JSON.stringify({ ...value, name: ownerVideo }))
        }
      }
      for (const path of ['.claude-plugin/marketplace.json', '.agents/plugins/marketplace.json']) {
        const file = join(personal, path)
        const value = JSON.parse(readFileSync(file, 'utf8').replaceAll('video-pipeline', ownerVideo))
        writeFileSync(file, JSON.stringify({ ...value, name: 'personal-tools' }))
      }
      const cli = (...args) =>
        execFileSync(executable, ['plugin', ...args], {
          env,
          cwd: home,
          encoding: 'utf8',
          stdio: 'pipe',
          windowsHide: true
        })
      cli('marketplace', 'add', personal)
      cli(id === 'codex' ? 'add' : 'install', ownerVideo + '@personal-tools')
      const own = join(
        profile,
        'plugins/cache/personal-tools',
        ownerVideo,
        version('video-pipeline'),
        'skills/draft/SKILL.md'
      )
      writeFileSync(own, 'my personal skill')
      const mixed = await run('install')
      assert(mixed.providers[0].installed, JSON.stringify(mixed))
      assert(!cli('list', '--json').includes('video-pipeline@storybench-local'))
      assert(!(await run('remove')).providers[0].error)
      assert(cli('list', '--json').includes(ownerVideo + '@personal-tools'))
      assert.equal(readFileSync(own, 'utf8'), 'my personal skill')
    }
  )
}
