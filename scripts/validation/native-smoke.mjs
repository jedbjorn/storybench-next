import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { delimiter, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

const [executable, resources, scratch, browserExe, deps] = process.argv.slice(2)
assert.ok(executable && resources && scratch && Boolean(browserExe) === Boolean(deps),
  'Usage: node native-smoke.mjs EXE RESOURCES SCRATCH [BROWSER NPM_PROJECT]')
const binary = await realpath(executable)
const payload = await realpath(resources)
const { version } = JSON.parse(await readFile(join(payload, 'package.json'), 'utf8'))
assert.match(version, /^4\.0\.0(?:-|$)/)
for (const path of [
  'web/index.html', 'examples/line-atlas/source/deck.json',
  'plugins/storybench-slides/SKILL.md', 'plugins/storybench-video/SKILL.md',
  'lib/templates.js', 'lib/arc-choice.js', 'node_modules/lucide/dist/umd/lucide.min.js',
  ...['inter', 'manrope'].map(font =>
    `node_modules/@fontsource-variable/${font}/files/${font}-latin-wght-normal.woff2`),
]) await access(join(payload, path))
for (const path of ['bin/storybench.js', 'lib/server.js', 'lib/store.js']) {
  await assert.rejects(access(join(payload, path)), { code: 'ENOENT' })
}

const work = await mkdtemp(join(await realpath(scratch), 'smoke-'))
const home = join(work, 'home')
const temp = join(work, 'tmp')
const root = join(work, 'Sample library')
const windows = process.platform === 'win32'
const system = process.env.SystemRoot ?? 'C:\\Windows'
const env = {
  HOME: home,
  TMPDIR: temp,
  TEMP: temp,
  TMP: temp,
  PATH: (windows ? [join(system, 'System32'), system] : ['/usr/bin', '/bin', '/usr/sbin', '/sbin']).join(delimiter),
}
if (windows) Object.assign(env, {
  SystemRoot: system,
  WINDIR: system,
  USERPROFILE: home,
  APPDATA: join(home, 'AppData', 'Roaming'),
  LOCALAPPDATA: join(home, 'AppData', 'Local'),
})
const children = new Set()
const options = { cwd: work, env, windowsHide: true }
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    for (const { child } of children) child.stdin.end()
    // Let the active check unwind and run its cleanup on interruption.
    interrupted.abort(new Error(`Smoke interrupted by ${signal}`))
  })
}
const interrupted = new AbortController()

function command(args, status = 0) {
  interrupted.signal.throwIfAborted()
  const result = spawnSync(binary, args, { ...options, encoding: 'utf8', timeout: 15000 })
  assert.ifError(result.error)
  assert.equal(result.status, status, result.stderr)
  return result.stdout.trim()
}

function start(args) {
  const child = spawn(binary, args, options)
  const job = { child, stderr: '', lines: createInterface({ input: child.stdout }) }
  child.stderr.setEncoding('utf8').on('data', chunk => {
    job.stderr = (job.stderr + chunk).slice(-4096)
  })
  child.stdin.on('error', () => {}) // The exit status reports early process failures.
  job.closed = once(child, 'close').catch(error => [null, error.message]).then(status => {
    children.delete(job)
    return status
  })
  children.add(job)
  return job
}

async function until(promise, seconds, message) {
  const timer = new AbortController()
  try {
    return await Promise.race([
      promise,
      delay(seconds * 1000, null, { signal: timer.signal, ref: false }).then(() => { throw Error(message) }),
    ])
  } finally {
    timer.abort()
  }
}

async function next(job, lines) {
  interrupted.signal.throwIfAborted()
  const result = await until(lines.next(), 30, `Timed out reading native output. ${job.stderr}`)
  assert.ok(!result.done, `Native output closed early. ${job.stderr}`)
  return result.value
}

async function stop(job) {
  job.child.stdin.end()
  const status = await until(job.closed, 15, 'Native process did not exit on EOF')
  assert.deepEqual(status, [0, null], job.stderr)
}

function normalized(path) {
  return windows ? path.replace(/^\\\\\?\\/, '').replaceAll('/', '\\').toLowerCase() : path
}

async function verifyMcp() {
  const job = start(['mcp', '--root', root])
  const lines = job.lines[Symbol.asyncIterator]()
  const send = request => job.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...request }) + '\n')
  const rpc = async (id, method, params) => {
    send({ id, method, params })
    const reply = JSON.parse(await next(job, lines))
    assert.equal(reply.jsonrpc, '2.0')
    assert.equal(reply.id, id)
    assert.ok(!reply.error, JSON.stringify(reply.error))
    return reply.result
  }
  const initialized = await rpc(1, 'initialize', {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'desktop-smoke', version: '1' },
  })
  assert.deepEqual(initialized.serverInfo, { name: 'storybench', version })
  assert.equal(initialized.protocolVersion, '2025-11-25')
  send({ method: 'notifications/initialized' })
  const { tools } = await rpc(2, 'tools/list', {})
  assert.ok(tools.some(tool => tool.name === 'workspace_overview'))
  const result = await rpc(3, 'tools/call', { name: 'workspace_overview', arguments: {} })
  assert.ok(!result.isError, JSON.stringify(result.content))
  const overview = JSON.parse(result.content[0].text)
  assert.equal(normalized(overview.root), normalized(await realpath(root)))
  assert.ok(overview.total > 0, 'MCP did not see the sample')
  await stop(job)
  console.log('PASS native MCP initialize, tools/list, workspace_overview and EOF')
}

async function browserSample(url) {
  const { chromium } = createRequire(resolve(deps, 'package.json'))('playwright-core')
  const browser = await chromium.launch({ executablePath: resolve(browserExe), env })
  try {
    const context = await browser.newContext()
    await context.route('**/*', route =>
      new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort())
    const page = await context.newPage()
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto(url)
    const button = name => page.getByRole('button', { name, exact: true })
    await button('Try sample deck').click()
    await button('Create sample').click()
    const deck = page.frameLocator('iframe[title="Live deck"]')
    await deck.locator('#departure.is-active').waitFor()
    await button('Next slide').click()
    await deck.locator('#route.is-active').waitFor()
    await button('Next stage').click()
    await deck.locator('#route [data-stage="2"]').waitFor()
    assert.deepEqual(errors, [])
    console.log('PASS isolated Chromium browser, bundled sample and slide controls')
  } finally {
    await browser.close()
  }
}

try {
  await Promise.all([home, temp, root, env.APPDATA, env.LOCALAPPDATA].filter(Boolean)
    .map(dir => mkdir(dir, { recursive: true })))
  const help = command(['help', '--root', root])
  for (const flag of ['serve', 'probe', 'mcp', 'skills', 'frame', '--root', '--port', '--open', root]) {
    assert.ok(help.includes(flag), `Missing ${flag} in native help`)
  }
  console.log(`PASS native help from packaged Storybench ${version}`)

  const server = start(['serve', '--root', root, '--port', '0', '--shutdown-on-stdin-close'])
  const lines = server.lines[Symbol.asyncIterator]()
  const address = (await next(server, lines)).match(/http:\/\/127\.0\.0\.1:(\d+)\b/)
  assert.ok(address, 'Native server did not announce its loopback URL')
  const [url, port] = address
  const probe = (library = root, status = 0) => command(['probe', '--root', library, '--port', port], status)
  async function get(path, options = {}) {
    const response = await fetch(url + path, { ...options, redirect: 'error', signal: AbortSignal.any([
      interrupted.signal, AbortSignal.timeout(15000),
    ]) })
    assert.ok(response.ok, `${path} returned HTTP ${response.status}`)
    return response
  }
  const identity = await (await get('/api/identity')).json()
  assert.equal(identity.app, 'storybench-next')
  assert.equal(normalized(identity.root), normalized(await realpath(root)))
  assert.equal(probe(), 'open')
  probe(home, 1)
  assert.ok(command(['serve', '--root', root, '--port', port, '--shutdown-on-stdin-close']).includes(url))
  assert.equal(probe(), 'open')

  for (const asset of ['/', '/templates.js', '/arc-choice.js', '/lucide.js', '/inter.woff2', '/manrope.woff2']) {
    const response = await get(asset)
    assert.ok((await response.arrayBuffer()).byteLength > 0, asset)
  }
  const state = async () => (await get('/api/state')).json()
  assert.deepEqual((await state()).projects, [])
  if (browserExe) {
    await browserSample(url)
  } else {
    const created = await (await get('/api/sample', {
      method: 'POST', headers: { Origin: url, 'X-Storybench': '1', 'Content-Type': 'application/json' }, body: '{}',
    })).json()
    assert.ok(created.id, 'Sample API did not return a production id')
    console.log('SKIP graphical browser check (no browser specified)')
  }
  const sample = (await state()).projects.find(project => project.name === 'The Tideglass Line')
  assert.ok(sample?.id && sample.mode === 'slides' && !sample.projectOnly, 'Sample production is missing')
  console.log('PASS packaged assets, ephemeral library, sample, startup and instance reuse')
  await stop(server)
  assert.equal(probe(), 'start')
  await verifyMcp()
  console.log('PASS server shutdown and released loopback port')
} finally {
  try {
    for (const job of children) {
      job.child.stdin.end()
      try {
        await until(job.closed, 5, 'Native process did not close during cleanup')
      } catch {
        job.child.kill('SIGKILL')
        await until(job.closed, 5, 'Native process survived termination')
      }
    }
  } finally {
    await rm(work, { recursive: true, force: true, maxRetries: 5 })
  }
}
