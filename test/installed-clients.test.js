import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, realpath, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { installedBinary, prepareMacClient } from './installed-clients.js'

test('Windows selects the installed Rust CLI alongside the tray', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'storybench-installed-clients-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const localAppData = join(home, 'AppData', 'Local')
  const install = join(localAppData, 'Programs', 'Storybench Next')
  const tray = join(install, 'Storybench.exe')
  const core = join(install, 'app', 'storybench.exe')
  await mkdir(dirname(core), { recursive: true })
  await writeFile(tray, 'tray')
  await writeFile(core, 'core')

  const binary = installedBinary('win32', home, { LOCALAPPDATA: localAppData })
  assert.equal(await realpath(binary), await realpath(core))
})

test('macOS and Linux select the managed CLI', () => {
  const home = join(tmpdir(), 'storybench-home')
  const current = join(home, '.local', 'share', 'storybench-next', 'current')
  assert.equal(
    installedBinary('darwin', home, {}),
    join(current, 'Storybench Next.app', 'Contents', 'MacOS', 'storybench')
  )
  assert.equal(installedBinary('linux', home, {}), join(current, 'storybench'))
})

test('STORYBENCH_BIN takes precedence over the installed layout', () => {
  const home = join(tmpdir(), 'storybench-home')
  const override = join(home, 'custom', 'storybench')
  for (const platform of ['win32', 'darwin', 'linux']) {
    assert.equal(installedBinary(platform, home, { STORYBENCH_BIN: override }), override)
  }
})

const unix = { skip: process.platform === 'win32' }
const bundle = 'Storybench Next.app'
const run = promisify(execFile)

async function mockMacBundle(directory) {
  const contents = join(directory, bundle, 'Contents')
  const binary = join(contents, 'MacOS', 'storybench')
  await mkdir(dirname(binary), { recursive: true })
  await writeFile(
    binary,
    '#!/bin/sh\nset -eu\nprintf "%s\\n" "$@"\ncat "${0%/*}"/../Resources/plugins/storybench-*/skills/setup/SKILL.md\n',
    { mode: 0o755 }
  )
  for (const mode of ['slides', 'video']) {
    const setup = join(contents, 'Resources', 'plugins', 'storybench-' + mode, 'skills', 'setup')
    await mkdir(setup, { recursive: true })
    await writeFile(join(setup, 'SKILL.md'), mode + '\n')
  }
  return realpath(binary)
}

test('a dragged Mac app uses the bundled CLI and its sibling resources', unix, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'storybench-installed-clients-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const sourceHome = join(temp, 'source home')
  const home = join(temp, 'client home')
  const base = join(sourceHome, '.local/share/storybench-next')
  const release = join(base, 'release-4.0.0.test')
  await mockMacBundle(release)
  await symlink('release-4.0.0.test', join(base, 'current'))
  const running = await mockMacBundle(join(sourceHome, 'Applications'))

  const registration = await prepareMacClient(sourceHome, home, running)
  assert.deepEqual(registration, { command: running, target: running })
  await assert.rejects(realpath(home), { code: 'ENOENT' })
  const { stdout } = await run(registration.command, ['mcp'], {
    env: { HOME: home, PATH: '/usr/bin:/bin' }
  })
  assert.equal(stdout, 'mcp\nslides\nvideo\n')
})

test(
  'a managed Mac app registers the installed launcher and retains the complete release',
  unix,
  async (t) => {
    const temp = await mkdtemp(join(tmpdir(), 'storybench-installed-clients-'))
    t.after(() => rm(temp, { recursive: true, force: true }))
    const sourceHome = join(await realpath(temp), 'source home')
    const home = join(temp, 'client home')
    const base = join(sourceHome, '.local/share/storybench-next')
    const release = join(base, 'release-4.0.0.test')
    const running = await mockMacBundle(release)
    const wrapper = join(release, 'scripts/macos/cli')
    const launcher = join(sourceHome, '.local/bin/storybench-next')
    const runtime = join(release, 'runtime tools')
    await mkdir(dirname(wrapper), { recursive: true })
    await copyFile(new URL('../scripts/macos/cli', import.meta.url), wrapper)
    await mkdir(dirname(launcher), { recursive: true })
    await symlink('release-4.0.0.test', join(base, 'current'))
    await symlink(join(base, 'current/scripts/macos/cli'), launcher)
    await mkdir(runtime)
    await writeFile(join(runtime, 'cat'), '#!/bin/sh\necho runtime-path\nexec /bin/cat "$@"\n', {
      mode: 0o755
    })
    await writeFile(join(release, 'runtime-path'), runtime + '\n')

    assert.equal(await realpath(installedBinary('darwin', sourceHome, {})), running)
    const { command, target } = await prepareMacClient(sourceHome, home, running)
    const clientCurrent = join(home, '.local/share/storybench-next/current')
    assert.equal(command, join(home, '.local/bin/storybench-next'))
    assert.equal(await readlink(command), join(clientCurrent, 'scripts/macos/cli'))
    assert.equal(await readlink(clientCurrent), release)
    assert.equal(await realpath(command), wrapper)
    assert.equal(target, wrapper)
    assert.equal(await realpath(installedBinary('darwin', home, {})), running)
    const { stdout } = await run(command, ['mcp', '--root', "Creator's Library"], {
      env: { HOME: home, PATH: '/usr/bin:/bin' }
    })
    assert.equal(stdout, "mcp\n--root\nCreator's Library\nruntime-path\nslides\nvideo\n")
  }
)
