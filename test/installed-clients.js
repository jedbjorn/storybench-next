// Opt in on a test seat. All registrations and projects use a disposable profile.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, relative } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { nativeClientFixture, startNativeClientServer } from './native-client-fixture.js'
import { windows } from './test-platform.js'

const macBinary = 'Storybench Next.app/Contents/MacOS/storybench'
const macLauncher = '.local/bin/storybench-next'
const macLauncherEntry = 'scripts/macos/cli'

function managedCurrent(home) {
  return join(home, '.local/share/storybench-next/current')
}

function managedPath(home, platform = process.platform) {
  return join(managedCurrent(home), platform === 'darwin' ? macBinary : 'storybench')
}

export function installedBinary(platform, home, env) {
  return (
    env.STORYBENCH_BIN ||
    (platform === 'win32'
      ? join(env.LOCALAPPDATA, 'Programs', 'Storybench Next', 'app', 'storybench.exe')
      : managedPath(home, platform))
  )
}

export async function prepareMacClient(sourceHome, home, running) {
  const release = await realpath(managedCurrent(sourceHome)).catch((error) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!release || running !== join(release, macBinary)) {
    // A dragged app is registered directly, with Resources beside MacOS.
    return { command: running, target: running }
  }

  const target = join(release, macLauncherEntry)
  assert.equal(await realpath(join(sourceHome, macLauncher)), target)
  const current = managedCurrent(home)
  const command = join(home, macLauncher)
  await mkdir(dirname(current), { recursive: true })
  await mkdir(dirname(command), { recursive: true })
  // Keep the entire release visible so the packaged launcher can find its runtime
  // path and execute the CLI from the same bundle as the packaged resources.
  await symlink(release, current)
  await symlink(join(current, macLauncherEntry), command)
  return { command, target }
}

if (import.meta.main) await run()

async function run() {
  const options = process.argv.slice(2)
  assert(
    options.length === 0 || (options.length === 1 && options[0] === '--server-only'),
    'Use node test/installed-clients.js [--server-only]'
  )
  const serverOnly = options.includes('--server-only')
  const providers = serverOnly ? [] : ['codex', 'claude', 'opencode']
  const sourceHome = homedir()
  const binary = installedBinary(process.platform, sourceHome, process.env)
  const fixture = await nativeClientFixture(providers, {
    libraryName: "Creator's Library",
    clientPath: [join(sourceHome, '.local/bin'), ...(process.env.PATH || '').split(delimiter)].filter(
      isAbsolute
    )
  })
  const { clis, env, home, root } = fixture
  const commandOptions = { cwd: root, env, encoding: 'utf8', timeout: 30000 }
  let app
  try {
    const running = await realpath(binary)
    const macos = process.platform === 'darwin'
    const { command, target } = macos
      ? await prepareMacClient(sourceHome, home, running)
      : { command: windows ? running : managedPath(home), target: running }
    if (!macos && !windows) {
      // Exercise the stable managed registration with an alias owned by this trial.
      await mkdir(dirname(command), { recursive: true })
      await symlink(running, command)
    }
    app = await startNativeClientServer(fixture, running)
    const { connections } = await app.request('state')
    assert.deepEqual(connections.map(({ id }) => id).sort(), ['claude', 'codex', 'desktop', 'opencode'])
    const config = JSON.parse(connections.find((entry) => entry.id === 'desktop').config).mcpServers
      .storybench
    if (!windows) assert.equal(config.command, command)
    assert.deepEqual(config.args, ['mcp', '--root', root])
    assert.equal(await realpath(config.command), target)

    const client = new Client({ name: 'install-check', version: '1' })
    try {
      await client.connect(
        new StdioClientTransport({ ...config, cwd: root, env: { ...env, ...config.env } })
      )
      const call = async (name, args = {}) => {
        const result = await client.callTool({ name, arguments: args })
        assert.ok(!result.isError, result.content[0].text)
        return JSON.parse(result.content[0].text)
      }
      const overview = await call('workspace_overview')
      assert.equal(await realpath(overview.root), root)
      const project = await call('create_project', { name: 'Local handoff', template: 'walkthrough' })
      const state = await app.request('state')
      assert.ok(state.projects.some(({ id }) => id === project.id))
      if (macos) assert.equal(overview.pipelinesAvailable, true)
      if (overview.pipelinesAvailable) {
        for (const mode of ['video', 'slides']) {
          const plan = await call('pipeline_skill', { projectId: project.id, mode, step: 'setup' })
          if (macos) {
            assert.equal(
              relative(dirname(dirname(running)), await realpath(plan.skill)),
              `Resources/plugins/storybench-${mode}/skills/setup/SKILL.md`
            )
          }
        }
      }
      console.log(
        'PASS installed native server, desktop MCP and project readback. Pipelines available:',
        overview.pipelinesAvailable
      )
    } finally {
      await client.close()
    }

    for (const id of providers) {
      const entry = connections.find((item) => item.id === id)
      try {
        if (windows && id === 'opencode') {
          const directory = join(env.XDG_CONFIG_HOME, 'opencode')
          await mkdir(directory, { recursive: true })
          await writeFile(join(directory, 'opencode.json'), entry.config)
          execFileSync(running, ['skills', '--root', root], commandOptions)
        } else if (windows) {
          const powershell = join(env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
          execFileSync(
            powershell,
            ['-NoProfile', '-NonInteractive', '-Command', entry.config + '\nexit $LASTEXITCODE'],
            commandOptions
          )
        } else {
          execFileSync('/bin/sh', ['-ec', entry.config], commandOptions)
        }
        const args = id === 'opencode' ? ['mcp', 'list'] : ['mcp', 'get', 'storybench']
        const list = execFileSync(clis[id], args, commandOptions)
        assert.match(list, /storybench/i)
        assert.doesNotMatch(list, /failed to connect|disconnected|invalid configuration/i)
        console.log(
          'PASS',
          entry.name,
          'registration',
          /\bconnected\b/i.test(list) ? 'and connection' : ''
        )
      } catch (error) {
        console.error(entry.name, error.message.slice(0, 600))
        process.exitCode = 1
      }
    }
  } finally {
    try {
      await app?.stop()
    } finally {
      await fixture.dispose()
    }
  }
}
