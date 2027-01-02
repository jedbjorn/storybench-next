import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { EventEmitter, once } from 'node:events'
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { gzipSync } from 'node:zlib'
import { asset, current, index, manifest } from './prepare.mjs'

const exec = promisify(execFile)
const { SB_PRESENTATIONS_DIR: dir, SB_PRESENTATIONS_BIN: binary } = process.env
assert(dir && binary, 'Run via presentations/run.mjs')

// The real Linux staging path extracts this archive and invokes the installer.
// The fixture installer checks its inputs and writes a receipt in the trial home.
export async function releaseArchive(version) {
  const folder = join(dir, 'release')
  await mkdir(folder)
  await writeFile(join(folder, 'package.json'), JSON.stringify({
    name: 'storybench-next',
    version: version.slice(1)
  }))
  await writeFile(join(folder, 'sample.txt'), 'sample update\n')
  await writeFile(join(folder, 'install.sh'), [
    'set -eu',
    '[ "$#" -eq 1 ]',
    '[ "$1" = --no-open ]',
    '[ "$STORYBENCH_STAGE_UPDATE" = 1 ]',
    'IFS= read -r payload < sample.txt',
    '[ "$payload" = "sample update" ]',
    'printf "%s\\n" "$payload" >> "$HOME/update-installs"'
  ].join('\n') + '\n')
  const { stdout } = await exec('tar', ['-cf', '-', '-C', folder, 'package.json', 'install.sh', 'sample.txt'],
    { encoding: 'buffer' })
  return gzipSync(stdout)
}

async function optionalRead(path, encoding) {
  try {
    return await readFile(path, encoding)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

async function releaseServer(options, home) {
  assert.equal(options.current, current)
  assert.equal(options.platform, 'linux')
  const staging = join(home, '.local/share/storybench-next')
  await mkdir(staging, { recursive: true })
  await symlink(dirname(binary), join(staging, 'current'), 'dir')
  const bytes = join(dir, 'verified-update')
  const receipts = join(home, 'update-installs')
  const requests = []
  const failures = []
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, 'GET')
      assert.equal(req.headers['user-agent'], 'Storybench-Desktop')
      const name = req.url === index ? index : /^\/download\/v[\w.-]+\/([^/]+)$/.exec(req.url)?.[1]
      assert([index, manifest, asset].includes(name), 'Unexpected release fixture request ' + req.url)
      requests.push(name)
      const response = await options.get(origin + req.url)
      res.end(response)
    } catch (error) {
      if (req.url === index && requests.length === 1 && error.message === 'Offline') {
        res.writeHead(503, { 'x-storybench-fixture-error': 'Offline' }).end()
      } else {
        failures.push(error)
        res.writeHead(500).end()
      }
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  let observed = 0
  return {
    env: {
      SB_PRESENTATIONS_RELEASES: origin,
      SB_PRESENTATIONS_KEY: options.key.export({ type: 'spki', format: 'der' }).toString('base64'),
      SB_PRESENTATIONS_INSTALL_BYTES: bytes
    },
    async observeInstall() {
      const receipt = await optionalRead(receipts, 'utf8')
      const verified = await optionalRead(bytes)
      if (receipt === undefined) {
        assert.equal(verified, undefined)
        assert.deepEqual(requests, [index, index, manifest])
        return
      }
      assert.equal(receipt, 'sample update\n')
      assert.deepEqual(requests, [index, index, manifest, index, manifest, asset])
      assert(verified, 'Missing the native installer input receipt')
      if (observed++ === 0) await options.install(verified)
    },
    async close() {
      const closed = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await closed
      assert.equal(failures.length, 0, failures.map(String).join('\n'))
    }
  }
}

function storeClient(url) {
  async function api(route, input) {
    const options = { signal: AbortSignal.timeout(10000) }
    if (input !== undefined) {
      Object.assign(options, {
        method: 'POST',
        headers: { Origin: url, 'X-Storybench': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify(input)
      })
    }
    const response = await fetch(url + '/api/' + route, options)
    const result = await response.json()
    assert(response.ok, route + ' returned ' + response.status + ' ' + JSON.stringify(result))
    return result
  }
  return {
    list: () => api('state'),
    async get(id) {
      const project = (await api('state?project=' + encodeURIComponent(id))).projects.find((item) => item.id === id)
      assert(project, 'Missing native project ' + id)
      return project
    },
    create: (data) => api('create', data),
    update: (id, patch) => api('update/' + encodeURIComponent(id), { patch })
  }
}

const cleanup = new Set()
export async function stopNative() {
  const results = await Promise.allSettled([...cleanup].map((close) => close()))
  const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason)
  if (errors.length) throw new AggregateError(errors, 'Native fixture cleanup failed')
}

export async function start(root, port, { home }, updates) {
  assert(root.startsWith(dir + '/') && home.startsWith(dir + '/'))
  assert.equal(port, 0)
  const update = updates && await releaseServer(updates, home)
  const log = join(dir, 'main-requests')
  await writeFile(log, '')
  const env = {
    ...process.env,
    HOME: home,
    SB_PRESENTATIONS_REQUESTS: log,
    ...update?.env
  }
  const child = spawn(binary, ['serve', '--root', root, '--port', '0'], {
    env,
    stdio: ['ignore', 'pipe', 'inherit']
  })
  const exited = new Promise((resolve) => {
    child.once('error', (error) => resolve({ error }))
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  let closing, requestedStop = false
  function close() {
    closing ??= (async () => {
      if (child.exitCode === null && child.signalCode === null && child.pid) {
        requestedStop = child.kill('SIGTERM')
      }
      const kill = setTimeout(() => child.kill('SIGKILL'), 5000)
      try {
        const { code, signal, error } = await exited
        if (error) throw error
        assert(code === 0 || (requestedStop && signal === 'SIGTERM'),
          'Native server exited ' + (signal ?? code))
      } finally {
        clearTimeout(kill)
        await update?.close()
      }
    })()
    return closing
  }
  cleanup.add(close)
  // The archived teardown calls Node's synchronous server close methods.
  // execute.mjs awaits this same close promise before reporting completion.
  const requestClose = () => { close().catch(() => {}) }
  const server = Object.assign(new EventEmitter(), {
    close: requestClose,
    closeAllConnections: requestClose,
    observeInstall: update?.observeInstall
  })
  let observedBytes = 0
  server.flushRequests = async () => {
    const content = await readFile(log, 'utf8')
    for (const url of content.slice(observedBytes).split('\n').filter(Boolean))
      server.emit('request', { url })
    observedBytes = content.length
  }
  const output = createInterface({ input: child.stdout })
  const ready = Promise.withResolvers()
  output.on('line', (line) => {
    const url = /^Storybench • (http:\/\/127\.0\.0\.1:\d+)$/.exec(line)?.[1]
    if (url) ready.resolve(url)
    else console.log(line)
  })
  const timeout = setTimeout(() => ready.reject(Error('Native server did not announce an origin')), 20000)
  exited.then((status) => ready.reject(Error('Native server exited before ready ' + JSON.stringify(status))))
  const url = await ready.promise.finally(() => clearTimeout(timeout))
  const identity = await fetch(url + '/api/identity', { signal: AbortSignal.timeout(10000) })
  assert(identity.ok)
  assert.deepEqual(await identity.json(), { app: 'storybench-next', root })
  const csp = identity.headers.get('content-security-policy')
  const origins = csp?.match(/frame-src\s+(http:\/\/127\.0\.0\.1:\d+)\s+(http:\/\/127\.0\.0\.1:\d+)/)
  assert(origins, 'Missing native preview origins in ' + csp)
  const [, deckOrigin, htmlOrigin] = origins
  assert.equal(new Set([url, deckOrigin, htmlOrigin]).size, 3)
  if (!updates) {
    // Prove the observer sees a real main-listener request before the assertion
    // starts collecting probe attempts made by the native poster renderer.
    const observed = []
    const probe = (req) => observed.push(req.url)
    server.on('request', probe)
    const response = await fetch(url + '/poster-probe', { signal: AbortSignal.timeout(10000) })
    assert.equal(response.status, 404)
    await response.arrayBuffer()
    await server.flushRequests()
    assert.deepEqual(observed, ['/poster-probe'])
    server.off('request', probe)
  }
  return { url, deckOrigin, server, store: storeClient(url) }
}
