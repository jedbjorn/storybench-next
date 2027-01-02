'use strict'
// Invoked only by the two server CLIs, from the isolated tool directory.
const assert = require('node:assert/strict')
const { createServer } = require('node:http')
const { basename, join } = require('node:path')
const { existsSync, readFileSync, writeFileSync } = require('node:fs')
const { createInterface } = require('node:readline')
const dir = process.env.PARITY_DIR
const id = basename(process.argv[1])
const args = process.argv.slice(2)
const send = (body) => console.log(JSON.stringify(body))
const read = (file) => JSON.parse(readFileSync(file, 'utf8'))
assert(process.env.HOME.startsWith(dir + '/'))
assert.equal(process.env.PATH.split(':')[0], join(dir, 'bin'))

if (args[0] === '--version') {
  console.log({ codex: 'codex-cli 1.2.3', claude: '2.1.12 (Claude Code)', opencode: '2.1.0' }[id])
} else if (args[0] === '--help') {
  console.log('Offline fixture')
} else if (args[0] === 'plugin') {
  plugins()
} else if (id === 'codex') {
  assert.deepEqual(args.slice(0, 2), ['app-server', '--stdio'])
  if (args.includes('features.plugins=false') && !args.includes('features.apps=false')) connector()
  else require(join(dir, 'app-server.cjs'))
} else if (id === 'claude') {
  assert(args.includes('stream-json') && args.includes('--strict-mcp-config'))
  const models = read(join(dir, 'claude.json')).map((m) => ({
    value: m.id,
    displayName: m.name,
    isDefault: m.default,
    supportedEffortLevels: m.efforts
  }))
  createInterface({ input: process.stdin }).on('line', (line) => {
    const { type, request, request_id } = JSON.parse(line)
    assert.equal(type, 'control_request')
    assert.equal(request.subtype, 'initialize')
    send({
      type: 'control_response',
      response: { request_id, subtype: 'success', response: { models } }
    })
  })
} else {
  assert.equal(id, 'opencode')
  openCode()
}

async function plugins() {
  // Retain the original plugin-setup test double's maps across CLI invocations.
  const cli = require(join(dir, 'plugin.cjs'))(() => join(process.env.HOME, '.' + id), id)
  const state = join(dir, id + '-plugins.json')
  if (existsSync(state)) {
    const { markets, rows } = read(state)
    for (const [k, v] of markets) cli.markets.set(k, v)
    for (const [k, v] of rows) cli.rows.set(k, v)
  }
  const { stdout } = await cli.execute(process.argv[1], args)
  writeFileSync(state, JSON.stringify({ markets: [...cli.markets], rows: [...cli.rows] }))
  console.log(stdout)
}

function connector() {
  const connectorId = 'connector_68df33b1a2d081918778431a9cfca8ba'
  const threadId = 'synthetic-connector'
  const tool = {
    name: 'canva.read-design',
    _meta: { connector_id: connectorId },
    inputSchema: { type: 'object' }
  }
  createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, method, params } = JSON.parse(line)
    const reply = (result) => send({ id, result })
    switch (method) {
      case 'initialize':
        assert.equal(params.capabilities.experimentalApi, true)
        return reply({ userAgent: 'test' })
      case 'initialized':
        return
      case 'config/read':
        return reply({ config: {} })
      case 'thread/start':
        assert.equal(params.ephemeral, true)
        assert.deepEqual(params.config.mcp_servers, {})
        return reply({ thread: { id: threadId } })
      case 'app/installed':
        assert.equal(params.threadId, threadId)
        return reply({
          apps: existsSync(join(dir, 'connected'))
            ? [{ id: connectorId, enabled: true, callable: true }]
            : []
        })
      case 'mcpServerStatus/list':
        assert.deepEqual(params, { threadId, serverName: 'codex_apps', connectorId })
        return reply({ data: [{ name: 'codex_apps', tools: { [tool.name]: tool } }] })
      default:
        assert.fail('Unexpected connector request ' + method)
    }
  })
}

function openCode() {
  assert.deepEqual(args, ['serve', '--hostname=127.0.0.1', '--port=0'])
  const parent = process.ppid
  setInterval(() => {
    if (parent !== process.ppid) process.exit(0)
  }, 100).unref()
  const authorization =
    'Basic ' + Buffer.from('opencode:' + process.env.OPENCODE_SERVER_PASSWORD).toString('base64')
  const models = read(join(dir, 'opencode.json')).map((m) => ({
    id: m.id,
    providerID: m.id,
    modelID: m.id,
    name: m.name,
    type: 'chat',
    enabled: true,
    status: 'active',
    variants: m.efforts.map((id) => ({ id, settings: {} }))
  }))
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    assert.equal(req.method, 'GET')
    assert.equal(req.headers.authorization, authorization)
    if (url.pathname === '/api/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const type of ['server.connected', 'model.updated'])
        res.write('data: ' + JSON.stringify({ id: type, type, data: {} }) + '\n\n')
      return
    }
    assert(['/api/model', '/api/model/default'].includes(url.pathname))
    assert.equal(url.searchParams.get('location[directory]'), process.env.PWD)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        location: { directory: process.env.PWD },
        data: url.pathname.endsWith('default') ? models[0] : models
      })
    )
  })
  server.listen(0, '127.0.0.1', () =>
    console.log('server listening on http://127.0.0.1:' + server.address().port)
  )
}
