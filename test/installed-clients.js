// Opt in only on a test seat with a local Storybench install and the three clients.
// Keep registrations, session state and the test library in disposable directories.
import { strict as assert } from 'node:assert'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, rmSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const home = homedir()
const { connections } = await import(
  pathToFileURL(join(home, '.local/share/storybench-next/current/lib/agents.js'))
)
const cwd = mkdtempSync(join(tmpdir(), 'storybench-clients-'))
const library = join(cwd, "Creator's Library")
const env = {
  HOME: cwd,
  PATH: join(home, '.local/bin') + ':' + process.env.PATH,
  LANG: 'en_US.UTF-8',
  TERM: 'dumb',
  NO_COLOR: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  OPENCODE_DISABLE_AUTOUPDATE: 'true',
  OPENCODE_DISABLE_MODELS_FETCH: 'true'
}
for (const key of [
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'XDG_CONFIG_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME'
]) {
  env[key] = join(cwd, key)
  mkdirSync(env[key])
}
const run = (command) => {
  const result = spawnSync('/bin/sh', ['-ec', command], { cwd, env, encoding: 'utf8', timeout: 30000 })
  const out = result.stdout + result.stderr
  assert.equal(result.status, 0, out.slice(-600))
  return out
}
try {
  mkdirSync(library)
  const clients = connections(library)
  const config = JSON.parse(clients.find((c) => c.id === 'desktop').config).mcpServers.storybench
  assert.ok([config.command, ...config.args].includes(join(home, '.local/bin/storybench-next')))
  const client = new Client({ name: 'install-check', version: '1' })
  try {
    await client.connect(
      new StdioClientTransport({ ...config, env: { ...config.env, HOME: home, PATH: '/usr/bin:/bin' } })
    )
    const call = async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args })
      assert.ok(!result.isError, result.content[0].text)
      return JSON.parse(result.content[0].text)
    }
    const overview = await call('workspace_overview')
    assert.equal(realpathSync(overview.root), realpathSync(library))
    const project = await call('create_project', { name: 'Local handoff', template: 'walkthrough' })
    if (overview.pipelinesAvailable)
      for (const mode of ['video', 'slides'])
        await call('pipeline_skill', { projectId: project.id, mode, step: 'setup' })
    console.log(
      'PASS installed desktop MCP, isolated library, pipelines available:',
      overview.pipelinesAvailable
    )
  } finally {
    await client.close()
  }
  for (const entry of clients.filter((c) => c.id !== 'desktop')) {
    try {
      run(entry.config)
      const list = run(entry.id + ' mcp ' + (entry.id === 'opencode' ? 'list' : 'get storybench'))
      assert.match(list, /storybench/i)
      assert.doesNotMatch(list, /failed to connect|disconnected|invalid configuration/i)
      console.log('PASS', entry.name, 'registration', /connected/i.test(list) ? 'and connection' : '')
    } catch (error) {
      console.error(entry.name, error.message.slice(0, 600))
      process.exitCode = 1
    }
  }
} finally {
  rmSync(cwd, { recursive: true, force: true })
}
