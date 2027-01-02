import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { command, connect, prefix, start as launch } from '../app.mjs'
import { loopbackCanva } from './canva.mjs'

const { PARITY_SUITE: suite, PARITY_DIR: dir, PARITY_SNAPSHOT: frozen, PATH: bin } = process.env
const read = (file) => readFileSync(file, 'utf8')
const clients = ['codex', 'claude', 'opencode']

async function installClients(listModels) {
  // The shared harness creates a Codex stdio relay. Preserve it for all model
  // and chat calls, routing only the additional connector and plugin commands.
  renameSync(join(bin, 'codex'), join(dir, 'app-server.cjs'))
  const source = '#!' + process.execPath + '\n' + read(new URL('./client.cjs', import.meta.url))
  const catalogs = {}
  for (const id of suite === 'delegation' ? clients : ['codex']) {
    const executable = join(bin, id)
    writeFileSync(executable, source, { mode: 0o700 })
    catalogs[id] = await listModels({ executable })
    writeFileSync(join(dir, id + '.json'), JSON.stringify(catalogs[id]))
  }
  if (suite !== 'delegation') return catalogs
  const fixture = read(join(frozen, 'test/plugin-setup.test.js'))
  const code = fixture.match(/function fakeCLI\(profile, id\) \{[\s\S]*?\n\}/)
  assert(code)
  writeFileSync(
    join(dir, 'plugin.cjs'),
    [
      "const assert = require('node:assert/strict')",
      "const {cpSync,readFileSync} = require('node:fs')",
      "const {join} = require('node:path')",
      "const read = file => JSON.parse(readFileSync(file,'utf8'))",
      code[0],
      'module.exports = fakeCLI'
    ].join('\n')
  )
  return catalogs
}

// The original script deliberately routes two sets of UI-only test states.
// Exercise their real server counterparts separately, before opening the page.
async function integration({ url, store }, home, catalogs) {
  async function post(route, body, ok = true) {
    const result = await fetch(url + '/api/' + route, {
      method: 'POST',
      headers: { Origin: url, 'X-Storybench': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    })
    const value = await result.json()
    assert.equal(result.ok, ok, route + ' ' + JSON.stringify(value))
    return value
  }
  const plan = await post('delegation', { action: 'read' })
  assert.deepEqual(
    plan.catalogs.map((c) => c.id),
    clients
  )
  for (const { id, models } of plan.catalogs) {
    const expected = catalogs[id].map((m) => (id === 'opencode' ? { ...m, id: m.id + '/' + m.id } : m))
    assert.deepEqual(models, expected, id + ' model catalog: ' + JSON.stringify(models))
  }
  async function plugins(action, installed, update = false) {
    const data = await post('plugins', action === 'status' ? { action } : { action, providers: clients })
    assert(data.ready, data.error)
    assert.deepEqual(
      data.providers.map((p) => p.id),
      clients
    )
    for (const p of data.providers) {
      assert(!p.error, p.error)
      assert(p.available, p.id)
      assert.equal(p.installed, installed, p.id + ' ' + p.detail)
      assert.equal(p.managed, installed, p.id)
      assert.equal(p.updateAvailable, update && p.id !== 'opencode', p.id)
      if (installed) assert.match(p.versions, /^Video .+ · Slides .+$/)
    }
    return data.providers.map((p) => p.versions)
  }
  await plugins('status', false)
  // Seed the previous catalog with one extra text fixture. Returning to the
  // archived package should update only Video, leaving the entry guides intact.
  const prior = join(frozen, 'plugins/storybench-video/skills/fixture.md')
  writeFileSync(prior, 'Old bundled documentation', { flag: 'wx' })
  let before
  try {
    before = await plugins('install', true)
  } finally {
    unlinkSync(prior)
  }
  assert.deepEqual(await plugins('status', true, true), before)
  const updated = await plugins('install', true)
  for (const i of [0, 1]) {
    assert.notEqual(updated[i].split(' · ')[0], before[i].split(' · ')[0])
    assert.equal(updated[i].split(' · ')[1], before[i].split(' · ')[1])
  }
  assert.equal(updated[2], before[2])
  assert.deepEqual(await plugins('status', true), updated)
  await plugins('remove', false)
  const canva = (action, ok) => post('canva', { action }, ok)
  const flag = join(dir, 'connected')
  writeFileSync(flag, '')
  const connected = await canva('connect')
  assert(connected.codex && connected.connected)
  assert.equal((await canva('status')).codex, true)
  unlinkSync(flag)
  assert.match((await canva('check', false)).error, /Canva/)
  writeFileSync(flag, '')
  assert.equal((await canva('check')).connected, true)
  assert.equal((await canva('disconnect')).connected, false)
  unlinkSync(flag)
  const hash = createHash('sha256').update(store.root).digest('hex')
  const settings = join(home, '.local/state/storybench-next', 'canva-' + hash + '.json')
  writeFileSync(settings, '{}', { flag: 'wx' })
  const invalid = await canva('status')
  assert.equal(invalid.invalid, true)
  assert.equal(invalid.message, 'Cannot read the saved Canva connection. Disconnect and try again.')
  assert.equal((await canva('disconnect')).connected, false)
  console.log(
    'PASS real model catalogs, plugin install/status/update/removal, Codex Canva connection, retry and invalid settings'
  )
}

function releases(app, turn) {
  const { store, url } = app
  store.addFile = async (id, opts, stream) => {
    const response = await fetch(url + '/api/add/' + id + '?' + new URLSearchParams(opts), {
      method: 'POST',
      headers: { Origin: url, 'X-Storybench': '1' },
      body: stream,
      duplex: 'half'
    })
    const value = await response.json()
    assert(response.ok, value.error)
    return value
  }
  const writes = []
  let otherWrites = 0
  store.updateRelease = async (projectId, fileId, patch, revision) => {
    const args = { projectId, fileId, patch, revision }
    const mcp = turn.getStore()
    if (!mcp) {
      // The script's two out-of-band edits race the creator's browser state.
      const other = await connect(store.root, projectId)
      try {
        const result = await other.call('update_release', args)
        otherWrites++
        return result
      } finally {
        await other.client.close()
      }
    }
    assert.equal(mcp.command, command)
    assert.deepEqual(mcp.args, [...prefix, 'mcp', '--root', store.root, '--project', projectId])
    assert.equal(mcp.env.STORYBENCH_CHAT_PAGE, 'release')
    assert(mcp.env.STORYBENCH_TURN)
    assert.equal(mcp.env.STORYBENCH_PORT, new URL(url).port)
    const connected = mcp.env.STORYBENCH_CANVA === '1'
    const client = new Client({ name: 'creative-fixture', version: '1' })
    try {
      await client.connect(new StdioClientTransport({ ...mcp, env: { ...process.env, ...mcp.env } }))
      async function tool(name, input) {
        const response = await client.callTool({ name, arguments: input })
        assert(!response.isError, response.content[0].text)
        return JSON.parse(response.content[0].text)
      }
      const { tools } = await client.listTools()
      assert.equal(
        tools.some((t) => t.name === 'canva'),
        connected
      )
      assert(tools.some((t) => t.name === 'update_release'))
      if (connected) {
        const ops = await tool('canva', { projectId })
        assert(ops.includes('read-design') && ops.includes('save-page'))
        assert(!ops.includes('generate-image'))
        const result = await tool('canva', {
          projectId,
          operation: 'read-design',
          parameters: { design_id: patch.canvaUrl?.endsWith('/Lighting') ? 'Lighting' : 'StudioTour' }
        })
        assert.equal(result.content[0].text, 'Studio tour')
      }
      const result = await tool('update_release', args)
      writes.push(connected)
      return result
    } finally {
      await client.close()
    }
  }
  return () => {
    assert.deepEqual(writes, [true, true, false, true])
    assert.equal(otherWrites, 2)
    console.log('Verified four lead and two independent update_release calls over MCP')
  }
}

export async function start(root, port, { canvaFetch, home, listModels, runAgent }) {
  const canva = await loopbackCanva(canvaFetch)
  const turn = new AsyncLocalStorage()
  const app = await launch(root, port, {
    home,
    listModels,
    runAgent: (input) => {
      assert(runAgent, 'Delegation must not send a model turn')
      return turn.run(input.mcp, () => runAgent(input))
    }
  })
  try {
    const catalogs = await installClients(listModels)
    if (suite === 'delegation') await integration(app, home, catalogs)
    const verify = suite === 'deliverables' ? releases(app, turn) : undefined
    process.once('exit', (code) => {
      if (code === 0) {
        canva.verify(suite)
        verify?.()
      }
    })
    const close = app.server.close
    app.server.close = (done) => close(done).finally(() => canva.close())
    return app
  } catch (error) {
    await app.server.close()
    canva.close()
    throw error
  }
}
