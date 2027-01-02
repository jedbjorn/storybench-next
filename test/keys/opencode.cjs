#!/usr/bin/env node
// Installed as the only CLI in the trial. The harness observes the child over
// a private socket so even a failed test never writes a launch token to disk.
const assert = require('node:assert/strict')
const { readFileSync } = require('node:fs')
const { createServer } = require('node:http')
const { createConnection } = require('node:net')
const { join } = require('node:path')
const { createInterface } = require('node:readline')
const { Readable } = require('node:stream')

const { env, argv } = process
if (!env.SB_TEST_WIRE) process.exit(0)
const args = argv.slice(2)
const wire = createConnection('\0' + env.SB_TEST_WIRE)
const report = (data) => wire.write(JSON.stringify(data) + '\n')
wire.on('close', () => process.exit())
wire.once('connect', () => {
  report({ argv, env })
  if (args[0] === '--version') console.log('2.1.0')
  else if (args[0] === 'serve') return serve()
  else assert.deepEqual(args, ['--help'])
  wire.end()
})

function serve() {
  assert.deepEqual(args, ['serve', '--hostname=127.0.0.1', '--port=0'])
  assert(env.OPENCODE_SERVER_PASSWORD)
  const auth = 'Basic ' + Buffer.from('opencode:' + env.OPENCODE_SERVER_PASSWORD).toString('base64')
  const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT.replace(/\{env:(\w+)\}/g, (_, key) => env[key]))
  const [providerID, id] = config.model.split('/')
  const options = config.providers[providerID]?.settings
  const location = { directory: process.cwd() }
  const sessionID = 'ses_local'
  let stream
  function send(type, data = {}) {
    const event = { type, data: { sessionID, assistantMessageID: 'msg_local', ...data } }
    stream.write('data: ' + JSON.stringify(event) + '\n\n')
  }
  const text = (delta) => send('session.text.delta', { ordinal: 0, delta })

  async function upstream(path, body) {
    const url = new URL(options.baseURL + path)
    assert(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port)
    assert(options.apiKey)
    const response = await fetch(url, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer ' + options.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
      redirect: 'error'
    })
    assert(response.ok)
    return response
  }

  async function discover() {
    let name
    if (options) {
      const { data } = await (await upstream('/models')).json()
      name = data.find((row) => row.id === id).name
    } else {
      const local = (dir, file) => JSON.parse(readFileSync(join(dir, 'opencode', file), 'utf8'))
      const login = local(env.XDG_DATA_HOME, 'auth.json')[providerID]
      assert(login.type === 'oauth' && login.access === 'synthetic-account')
      name = local(env.XDG_CONFIG_HOME, 'opencode.json').providers[providerID].models[id].name
    }
    return { id, providerID, name, type: 'chat', enabled: true }
  }

  async function prompt(content) {
    send('session.execution.started')
    send('session.step.started', { model: { id, providerID } })
    if (!options) {
      text((await discover()).name)
    } else {
      const response = await upstream('/chat/completions', {
        model: id,
        stream: true,
        messages: [{ role: 'user', content }]
      })
      assert(response.headers.get('content-type').startsWith('text/event-stream'))
      let done = false
      for await (const line of createInterface({ input: Readable.fromWeb(response.body) })) {
        if (!line.startsWith('data: ')) continue
        if (line === 'data: [DONE]') {
          done = true
          break
        }
        const { delta } = JSON.parse(line.slice(6)).choices[0]
        if (delta.content) text(delta.content)
      }
      assert(done)
    }
    send('session.execution.succeeded')
    send('session.idle')
  }

  let catalog
  const server = createServer(async (req, res) => {
    assert(req.headers.authorization === auth)
    const path = new URL(req.url, 'http://127.0.0.1').pathname
    let raw = ''
    for await (const part of req) raw += part
    report({ path, raw })
    const body = raw && JSON.parse(raw)
    const reply = (data) =>
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ location, data }))
    if (path === '/api/event') {
      stream = res
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      send('server.connected')
      send('model.updated')
    } else if (path === '/api/model' || path === '/api/model/default') {
      catalog ??= discover()
      reply(path.endsWith('default') ? await catalog : [await catalog])
    } else if (path === '/api/session') {
      assert.deepEqual(body.location, location)
      assert.deepEqual(body.model, { providerID, id })
      reply({ id: sessionID, location })
    } else if (path === '/api/session/' + sessionID + '/prompt') {
      reply({ id: 'msg_user', sessionID })
      await prompt(body.text)
    } else {
      res.writeHead(404).end()
    }
  })
  server.listen(0, '127.0.0.1', () =>
    console.log('server listening on http://127.0.0.1:' + server.address().port)
  )
}
