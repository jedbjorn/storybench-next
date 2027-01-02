import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { constants } from 'node:fs'
import { chmod, copyFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createServer as createSocketServer } from 'node:net'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { nativeClientFixture } from './native-client-fixture.js'

const host = '127.0.0.1'
const model = 'ollama-cloud/deepseek-v4.1-flash:latest'
const [provider, id] = model.split('/')
const account = 'Existing account'
const managed = 'Managed catalog'
const config = { model, share: 'disabled', providers: { unrelated: { name: 'Keep this provider' } } }
const endpoint = 'opencode/keys'
const prompt = 'Describe the local fixture.'
const timeout = () => AbortSignal.timeout(15000)

// Keep the whole output for leak checks, including early startup and shutdown.
// Never attach the output (or response bodies) to a test failure.
async function start({ dir, root, env }, inspect) {
  const child = spawn(
    env.STORYBENCH_BIN,
    ['serve', '--root', root, '--port', '0', '--no-open', '--shutdown-on-stdin-close'],
    { cwd: dir, env, stdio: 'pipe' }
  )
  const ready = Promise.withResolvers()
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', (part) => {
    stdout += part
    const url = stdout.match(/http:\/\/127\.0\.0\.1:[1-9]\d*(?=\s)/)
    if (url) ready.resolve(url[0])
  })
  child.stderr.setEncoding('utf8').on('data', (part) => {
    stderr += part
  })
  child.stdin.on('error', ready.reject)
  const closed = once(child, 'close')
  closed.then(() => ready.reject(Error('Native server stopped before startup')), ready.reject)
  const timer = setTimeout(() => ready.reject(Error('Native server startup timed out')), 15000)
  async function stop() {
    child.stdin.end()
    const kill = setTimeout(() => child.kill('SIGKILL'), 5000)
    try {
      const [code] = await closed
      inspect(stdout, 'server stdout')
      inspect(stderr, 'server stderr')
      assert.equal(code, 0, 'Native server exit')
    } finally {
      clearTimeout(kill)
    }
  }
  try {
    const origin = await ready.promise
    async function api(route, body, status = 200) {
      const response = await fetch(origin + '/api/' + route, {
        signal: timeout(),
        redirect: 'error',
        ...(body !== undefined && {
          method: 'POST',
          headers: { origin, 'X-Storybench': '1', 'content-type': 'application/json' },
          body: JSON.stringify(body)
        })
      })
      const raw = await response.text()
      inspect(JSON.stringify([...response.headers]) + raw, route)
      assert.equal(response.status, status, route + ' ' + (body?.action ?? ''))
      if (route === endpoint) assert.equal(response.headers.get('cache-control'), 'no-store')
      return JSON.parse(raw)
    }
    const identity = await api('identity')
    assert.equal(identity.app, 'storybench-next')
    assert.equal(identity.root, root)
    return { api, stop }
  } catch (error) {
    await stop()
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function setup({ dir, env }) {
  // Pin one inode for all launches, even if a concurrent cargo build replaces the binary.
  const source = process.env.STORYBENCH_BIN
  assert(
    source && isAbsolute(source),
    'Set STORYBENCH_BIN to the absolute path of the native executable'
  )
  env.STORYBENCH_BIN = join(dir, 'storybench')
  await copyFile(source, env.STORYBENCH_BIN, constants.COPYFILE_FICLONE)
  env.PATH = join(dir, 'bin')
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify(config)
  env.SB_TEST_WIRE = 'storybench-' + randomUUID()
  const cli = join(env.PATH, 'opencode')
  await copyFile(join(import.meta.dirname, 'keys/opencode.cjs'), cli)
  await chmod(cli, 0o700)

  const files = [
    [
      join(env.XDG_DATA_HOME, 'opencode'),
      'auth.json',
      { [provider]: { type: 'oauth', access: 'synthetic-account' } }
    ],
    [
      join(env.XDG_CONFIG_HOME, 'opencode'),
      'opencode.json',
      { providers: { [provider]: { models: { [id]: { name: account } } } } }
    ]
  ]
  for (const [folder, name, value] of files) {
    await mkdir(folder, { recursive: true })
    await writeFile(join(folder, name), JSON.stringify(value))
  }
  return async () => {
    for (const [folder, name, value] of files) {
      assert((await readFile(join(folder, name), 'utf8')) === JSON.stringify(value), name + ' changed')
    }
  }
}

function providerServer() {
  const calls = []
  let finish
  let fail = false
  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const part of req) raw += part
    const { authorization } = req.headers
    calls.push({ path: req.method + ' ' + req.url, authorization, raw })
    if (fail) {
      fail = false
      // An upstream error can echo its own authorization. It must end here.
      res.writeHead(401, { 'x-upstream': authorization }).end(JSON.stringify({ error: authorization }))
    } else if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id, object: 'model', name: managed }] }))
    } else if (req.method === 'POST' && req.url === '/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const chunk = (delta, reason = null) => {
        const choices = [{ index: 0, delta, finish_reason: reason }]
        res.write(
          'data: ' +
            JSON.stringify({ id: 'local', object: 'chat.completion.chunk', model: id, choices }) +
            '\n\n'
        )
      }
      chunk({ role: 'assistant', content: 'First' })
      // Do not finish until the partial reply has reached the real chat API.
      finish = () => {
        chunk({ content: ' second.' })
        chunk({}, 'stop')
        res.end('data: [DONE]\n\n')
      }
    } else res.writeHead(404).end()
  })
  return {
    server,
    calls,
    finish: () => finish(),
    failNext: () => {
      fail = true
    }
  }
}

async function waitForTurn(chat, expected, { streaming = false, current } = {}) {
  if (!current) {
    const surface = { mode: 'video', page: 'story' }
    const sent = await chat({ action: 'send', text: prompt, surface })
    current = sent.current
  }
  const deadline = Date.now() + 12000
  while (Date.now() < deadline) {
    const state = await chat({ action: 'read', id: current })
    const turn = state.turns.at(-1)
    if (!state.live || (streaming && turn?.reply === expected)) {
      assert(!turn.error, 'OpenCode turn failed')
      assert.equal(
        !!state.live,
        streaming,
        'Expected a live partial reply before the provider completed'
      )
      assert.equal(turn.reply, expected)
      return current
    }
    await delay(25)
  }
  throw Error('Timed out waiting for the OpenCode reply')
}

test(
  'OpenCode managed keys stay in Rust for discovery and streamed turns',
  {
    skip:
      process.platform !== 'linux' && 'Requires isolated Linux CLI discovery and abstract Unix sockets',
    timeout: 90000
  },
  async (t) => {
    const fixture = await nativeClientFixture([])
    const { dir, home, env } = fixture
    const mock = providerServer()
    const tokens = new Set()
    const launches = []
    const messages = []
    const sockets = new Set()
    const wire = createSocketServer((socket) => {
      sockets.add(socket)
      socket.on('close', () => sockets.delete(socket))
      createInterface({ input: socket }).on('line', (raw) => {
        messages.push(raw)
        const launch = JSON.parse(raw)
        if (launch.argv?.[2] === 'serve') {
          const token = launch.env.STORYBENCH_OPENCODE_PROXY_TOKEN_0
          if (token) tokens.add(token)
          launches.push(launch.env)
        }
      })
    })
    t.after(async () => {
      wire.close()
      for (const socket of sockets) socket.destroy()
      mock.server.close()
      mock.server.closeAllConnections()
      await fixture.dispose()
      await assert.rejects(stat(dir), { code: 'ENOENT' })
    })
    const checkAccount = await setup(fixture)
    wire.listen('\0' + env.SB_TEST_WIRE)
    await once(wire, 'listening')
    mock.server.listen(0, host)
    await once(mock.server, 'listening')
    const baseUrl = 'http://' + host + ':' + mock.server.address().port + '/v1'
    const metadata = { provider, baseUrl }
    const listed = { keys: [metadata] }
    const empty = { keys: [] }
    const first = 'dummy-first-' + randomUUID()
    const second = 'dummy-next-' + randomUUID()
    const used = new Set()
    const vault = join(env.XDG_STATE_HOME, 'storybench-next/opencode-keys-v1.json')
    function inspect(bytes, label) {
      for (const value of [first, second, ...tokens]) {
        assert(!bytes.includes(value), 'Credential exposed in ' + label)
      }
    }

    async function checkFiles(saved) {
      await checkAccount()
      // Include the library, user state, SQLite WAL, OpenCode files and temp.
      for (const file of await readdir(dir, { recursive: true, withFileTypes: true })) {
        const path = join(file.parentPath, file.name)
        if (file.isFile() && path !== env.STORYBENCH_BIN) {
          inspect(await readFile(path), 'disposable application data')
        }
      }
      if (saved) {
        const envelope = JSON.parse(await readFile(vault, 'utf8'))
        assert(
          envelope.sealed === 1 && envelope.ciphertext && envelope.nonce,
          'Expected a sealed record'
        )
        assert.equal((await stat(vault)).mode & 0o777, 0o600)
        assert.equal((await stat(join(home, '.storybench-next-keys/local-v1.key'))).mode & 0o777, 0o600)
      }
    }

    function launch(isManaged) {
      const child = launches.shift()
      assert(child, 'Expected a fresh OpenCode serve launch')
      const { STORYBENCH_OPENCODE_PROXY_TOKEN_0: token, ...rest } = child
      inspect(JSON.stringify(rest), 'OpenCode settings or shared environment')
      if (isManaged) {
        assert(token && !used.has(token), 'Each launch needs a different temporary token')
        used.add(token)
      }
      const settings = JSON.parse(child.OPENCODE_CONFIG_CONTENT)
      assert.equal(settings.model, model)
      assert.equal(settings.share, config.share)
      assert.deepEqual(settings.providers.unrelated, config.providers.unrelated)
      assert(!JSON.stringify(child).includes(baseUrl), 'Child was given the upstream target')
      const keys = Object.keys(child).filter((key) => key.startsWith('STORYBENCH_OPENCODE_PROXY_'))
      if (!isManaged) {
        assert.deepEqual(keys, [])
        assert.deepEqual(settings.providers, config.providers)
        return
      }
      const url = child.STORYBENCH_OPENCODE_PROXY_URL_0
      assert(/^http:\/\/127\.0\.0\.1:\d+\//.test(url))
      assert.equal(keys.length, 2)
      const overlay = settings.providers[provider]
      assert.equal(overlay.settings.apiKey, '{env:STORYBENCH_OPENCODE_PROXY_TOKEN_0}')
      assert.equal(overlay.settings.baseURL, '{env:STORYBENCH_OPENCODE_PROXY_URL_0}')
      assert(Object.hasOwn(overlay.models, id))
      return { token, url }
    }

    function received(path, key) {
      const call = mock.calls.shift()
      assert(call, 'Expected a local provider request')
      assert.equal(call.path, path)
      assert(call.authorization === 'Bearer ' + key, 'Unexpected provider authorization')
      inspect(call.raw, 'upstream body')
      return call.raw
    }

    async function probe({ token, url }, status) {
      const response = await fetch(url + '/models', {
        headers: { authorization: 'Bearer ' + token, connection: 'close' },
        redirect: 'error',
        signal: timeout()
      })
      inspect(JSON.stringify([...response.headers]) + (await response.text()), 'proxy response')
      assert.equal(response.status, status)
    }

    const expired = (proxy) =>
      assert.rejects(
        probe(proxy, 200),
        (error) => ['ECONNREFUSED', 'ECONNRESET'].includes(error.cause?.code),
        'The private listener should close with its OpenCode process'
      )

    let app = await start(fixture, inspect)
    try {
      const api = (...args) => app.api(...args)
      async function createChat() {
        const project = await api('create', { name: 'Local OpenCode test', template: 'walkthrough' })
        return (body) => api('chat/' + project.id, body)
      }
      let chat = await createChat()
      const state = await chat({ action: 'read' })
      assert.equal(state.toolPermissions, 'allow')
      assert.deepEqual(
        state.providers.filter((p) => p.executable).map((p) => p.executable),
        [join(env.PATH, 'opencode')]
      )

      async function catalog(key) {
        // No forced refresh. Saving or removing a key must invalidate discovery.
        const result = await chat({ action: 'catalog', provider: 'opencode' })
        assert.equal(result.version, '2.1.0')
        assert.deepEqual(
          result.models.map((m) => [m.id, m.name]),
          [[model, key ? managed : account]]
        )
        const proxy = launch(!!key)
        if (proxy) {
          received('GET /v1/models', key)
          await expired(proxy)
        }
        return proxy
      }

      assert.deepEqual(await api(endpoint), empty)
      await catalog()
      const preset = await api('delegation', {
        action: 'save',
        preset: 'balanced',
        roles: [
          { id: 'lead', label: 'Main chat', choices: [{ provider: 'opencode', model, effort: '' }] }
        ]
      })
      await waitForTurn(chat, account)
      launch(false)
      assert.equal(mock.calls.length, 0)
      await assert.rejects(stat(join(home, '.storybench-next-keys')), { code: 'ENOENT' })
      await assert.rejects(stat(vault), { code: 'ENOENT' })

      const invalid = await api(
        endpoint,
        { provider, baseUrl: baseUrl + '?key=' + first, key: first },
        400
      )
      assert.equal(typeof invalid.error, 'string')
      assert.deepEqual(await api(endpoint), empty)
      assert.deepEqual(await api(endpoint, { ...metadata, key: first }), listed)
      assert.deepEqual(await api(endpoint), listed)
      assert.equal(mock.calls.length, 0, 'Saving a key must not contact the provider')
      await checkFiles(true)
      const discovery = await catalog(first)

      async function partial(key) {
        const current = await waitForTurn(chat, 'First', { streaming: true })
        const proxy = launch(true)
        const body = JSON.parse(received('POST /v1/chat/completions', key))
        assert.equal(body.stream, true)
        assert.equal(body.model, id)
        assert(body.messages.some((m) => m.role === 'user' && m.content.includes(prompt)))
        return {
          proxy,
          async finish() {
            mock.finish()
            await waitForTurn(chat, 'First second.', { current })
            await expired(proxy)
          }
        }
      }

      const initial = await partial(first)
      await probe({ ...initial.proxy, token: discovery.token }, 401)
      assert.equal(mock.calls.length, 0)
      mock.failNext()
      await probe(initial.proxy, 401)
      received('GET /v1/models', first)
      assert.deepEqual(await api(endpoint, { ...metadata, key: second }), listed)
      await probe(initial.proxy, 200)
      received('GET /v1/models', second)
      await catalog(second)
      const moved = { provider, baseUrl: baseUrl + '/other' }
      assert.deepEqual(await api(endpoint, { ...moved, key: second }), { keys: [moved] })
      await probe(initial.proxy, 424)
      assert.equal(mock.calls.length, 0, 'An existing launch cannot be redirected by a key edit')
      assert.deepEqual(await api(endpoint, { ...metadata, key: second }), listed)
      await initial.finish()
      await checkFiles(true)

      // A fresh process in another library must use the same OS user's saved key.
      await app.stop()
      app = null
      const root = join(dir, 'Second library')
      await mkdir(root)
      app = await start({ ...fixture, root }, inspect)
      assert.deepEqual(await api(endpoint), listed)
      chat = await createChat()
      await catalog(second)
      const rotated = await partial(second)
      assert.deepEqual(await api(endpoint, { provider, remove: true }), empty)
      assert.deepEqual(await api(endpoint), empty)
      await probe(rotated.proxy, 424)
      assert.equal(mock.calls.length, 0)
      await rotated.finish()
      await catalog()
      await waitForTurn(chat, account)
      launch(false)
      assert.equal((await chat({ action: 'read' })).toolPermissions, 'allow')
      assert.deepEqual((await api('delegation', { action: 'read' })).roles, preset.roles)
      assert.equal(mock.calls.length, 0)
      assert.equal(launches.length, 0)
    } finally {
      await app?.stop()
      for (const raw of messages) {
        assert(!raw.includes(first) && !raw.includes(second), 'Managed key reached OpenCode')
        const { argv } = JSON.parse(raw)
        if (argv?.[2] !== 'serve') inspect(raw, 'OpenCode helper or session')
        else inspect(JSON.stringify(argv), 'OpenCode arguments')
      }
      await checkFiles()
    }
  }
)
