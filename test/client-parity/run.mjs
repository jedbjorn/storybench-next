import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { access, mkdir, mkdtemp, open, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const repo = resolve(import.meta.dirname, '../..')
const revision = 'c5abffbb47078b78bdf1b21f54b0803768b90a78'
const providers = ['codex', 'claude', 'opencode']
const models = { codex: 'fixture-codex', claude: 'fixture-claude', opencode: 'fixture/test' }
const version = { codex: '1.2.3', claude: '2.1.12', opencode: '2.1.0' }
const usage = {
  codex: { input: 20, uncachedInput: 20, cachedInput: 0, output: 4, reasoning: 2, total: 24 },
  claude: { input: 17, uncachedInput: 17, directInput: 15, cachedInput: 0, cacheWrite: 2, output: 4, total: 21 },
  opencode: { input: 22, uncachedInput: 22, directInput: 20, cachedInput: 0, cacheWrite: 2, output: 6, reasoning: 2, total: 28 }
}
const surface = { mode: 'video', page: 'story' }
const intro = 'Starting 🎬. '
const [mode, ...filters] = process.argv.slice(2)
const tasks = filters.length ? [...new Set(filters)] : [...providers, 'worker']
const modes = { control: ['control'], native: ['native'], compare: ['control', 'native'], contracts: ['contracts'] }
assert(Object.hasOwn(modes, mode), 'Use control | native | compare [codex | claude | opencode | worker] or contracts')
assert(process.platform === 'linux', 'The HTTP fixture PATH is isolated on Linux')
assert(tasks.every((task) => providers.includes(task) || task === 'worker') && (mode !== 'contracts' || !filters.length), 'Unknown suite filter')

let nativeBin
if (modes[mode].includes('native')) {
  nativeBin = await realpath(resolve(process.env.STORYBENCH_BIN ?? join(repo, 'target/debug/storybench')))
  await access(nativeBin, constants.X_OK)
  const file = await open(nativeBin)
  try {
    const magic = Buffer.alloc(4)
    await file.read(magic)
    assert.deepEqual(magic, Buffer.from([0x7f, 0x45, 0x4c, 0x46]), 'STORYBENCH_BIN must be the compiled Linux executable')
  } finally {
    await file.close()
  }
}

// Avoid source exclusions and Unix socket limits associated with hidden or long TMPDIRs.
const trial = await mkdtemp('/tmp/sbqa-')
const frozen = join(trial, 'frozen')
const node = await realpath(process.execPath)
const active = new Set()
let interrupted = false
let removedKiB = 0
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => {
  interrupted = true
  for (const child of active) child.kill('SIGTERM')
})

async function removeTrial(path) {
  try {
    removedKiB += Number(execFileSync('du', ['-sk', '--', path], { encoding: 'utf8' }).split(/\s/)[0])
  } finally {
    await rm(path, { recursive: true, force: true, maxRetries: 3 })
  }
}

function childProcess(command, args, options) {
  const child = spawn(command, args, options)
  active.add(child)
  const exited = new Promise((resolve) => {
    child.once('error', (error) => resolve({ error }))
    child.once('close', (code, signal) => resolve({ code, signal }))
  }).finally(() => active.delete(child))
  async function stop() {
    child.kill('SIGTERM')
    const kill = setTimeout(() => child.kill('SIGKILL'), 5000)
    try {
      return await exited
    } finally {
      clearTimeout(kill)
    }
  }
  return { child, exited, stop }
}

async function snapshot() {
  await mkdir(frozen)
  const archive = execFileSync('git', ['archive', revision, 'bin', 'lib', 'web', 'plugins', 'examples', 'test', 'package.json', 'package-lock.json'], { cwd: repo, maxBuffer: 32 << 20 })
  execFileSync('tar', ['-xf', '-', '-C', frozen], { input: archive })
  const { packages } = JSON.parse(await readFile(join(frozen, 'package-lock.json'), 'utf8'))
  for (const name of Object.keys(packages[''].dependencies)) {
    const dependency = join('node_modules', name)
    const installed = JSON.parse(await readFile(join(repo, dependency, 'package.json'), 'utf8'))
    assert.equal(installed.version, packages[dependency].version, `Frozen dependency ${name}`)
  }
  await symlink(join(repo, 'node_modules'), join(frozen, 'node_modules'), 'dir')
}

async function start(fixture) {
  const { command, prefix, cwd, env, root } = fixture
  const process = childProcess(command, [...prefix, 'serve', '--root', root, '--port', '0'], {
    cwd, env, stdio: ['ignore', 'pipe', 'pipe']
  })
  let output = ''
  let errors = ''
  const ready = Promise.withResolvers()
  process.child.stderr.setEncoding('utf8').on('data', (text) => { errors = (errors + text).slice(-6000) })
  process.child.stdout.setEncoding('utf8').on('data', (text) => {
    output = (output + text).slice(-6000)
    const url = output.match(/http:\/\/127\.0\.0\.1:[1-9]\d*(?=[/\s])/)
    if (url) ready.resolve(url[0])
  })
  process.exited.then((status) => ready.reject(Error(`Storybench exited before listening ${JSON.stringify(status)}\n${output}\n${errors}`)))
  const timer = setTimeout(() => ready.reject(Error(`Storybench did not announce a loopback URL\n${output}\n${errors}`)), 12000)
  try {
    const url = await ready.promise
    const identity = await fetch(url + '/api/identity', { signal: AbortSignal.timeout(10000) })
    assert(identity.ok, 'Storybench identity endpoint is unavailable')
    assert.deepEqual(await identity.json(), { app: 'storybench-next', root })
    async function post(path, body) {
      const response = await fetch(url + '/api/' + path, { method: 'POST', headers: {
        origin: url, 'X-Storybench': '1', 'Content-Type': 'application/json'
      }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) })
      const data = await response.json()
      if (!response.ok) throw Object.assign(Error(`${path} ${body.action ?? ''}: ${data.error}`), { status: response.status })
      return data
    }
    return { ...process, post, diagnostics: () => errors }
  } catch (error) {
    await process.stop()
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function fixture(engine, name, binProviders, execute) {
  const dir = await mkdtemp(join(trial, 't-'))
  const home = join(dir, 'home')
  const root = join(dir, 'Library')
  const bin = join(dir, 'bin')
  const tmp = join(dir, 'tmp')
  const wireDir = join(dir, 'wire')
  const rates = join(home, '.local/state/storybench-next')
  const command = engine === 'native' ? nativeBin : node
  const prefix = engine === 'native' ? [] : [join(frozen, 'bin/storybench.js')]
  const cwd = engine === 'native' ? repo : frozen
  let app
  try {
    await Promise.all([home, root, bin, tmp, wireDir].map((path) => mkdir(path)))
    const interpreter = join(bin, 'node')
    await symlink(node, interpreter)
    await mkdir(rates, { recursive: true })
    await writeFile(join(rates, 'rates.json'), JSON.stringify({ models: {}, checked: Date.now(), attempted: Date.now() }))
    const source = await readFile(join(import.meta.dirname, 'fake-client.cjs'), 'utf8')
    await Promise.all(binProviders.map((id) => writeFile(join(bin, id), `#!${interpreter}\n${source}`, { mode: 0o700 })))
    const env = {
      HOME: home, PATH: bin, TMPDIR: tmp, LANG: 'C.UTF-8', TZ: 'UTC',
      XDG_DATA_HOME: join(home, 'data'), XDG_CONFIG_HOME: join(home, 'config'),
      XDG_CACHE_HOME: join(home, 'cache'), XDG_STATE_HOME: join(home, 'state'),
      CODEX_HOME: join(home, '.codex'), CLAUDE_CONFIG_DIR: join(home, '.claude'),
      NODE_USE_ENV_PROXY: '1', HTTP_PROXY: blockedProxy, HTTPS_PROXY: blockedProxy, ALL_PROXY: blockedProxy,
      NO_PROXY: '127.0.0.1,localhost',
      SBQA_WIRE: wireDir, SBQA_APP: command, SBQA_ROOT: root,
      ...(prefix.length ? { SBQA_CLI: prefix[0] } : {})
    }
    async function wire(id) {
      const content = await readFile(join(wireDir, id + '.jsonl'), 'utf8').catch((error) => {
        if (error.code !== 'ENOENT') throw error
        return ''
      })
      return content.split('\n').filter(Boolean).map(JSON.parse)
    }
    async function stop() {
      if (!app) return
      const status = await app.stop()
      assert(status.code === 0 || ['SIGTERM', 'SIGINT'].includes(status.signal), JSON.stringify(status) + app.diagnostics())
    }
    async function restart() {
      await stop()
      app = await start({ command, prefix, cwd, env, root })
    }
    await restart()
    async function releaseSteer(provider) {
      const delivery = await until(async () => (await wire(provider)).findLast(({ kind }) => kind === 'delivered'), 'fixture delivery signal')
      await writeFile(join(wireDir, 'release-' + delivery.pid), '')
    }
    let problem
    try {
      await execute({ post: (...args) => app.post(...args), restart, wire, releaseSteer, bin })
    } catch (error) {
      problem = error
      if (app.diagnostics()) console.error(app.diagnostics())
    } finally {
      await stop()
      for (const provider of binProviders) {
        const trace = await wire(provider)
        const failures = trace.filter((entry) => entry.kind === 'failure')
        if (failures.length) console.error(provider, failures.map((entry) => entry.data).join('\n'))
        // Protocol children have their own process groups. Their parent watcher
        // makes abrupt server exits bounded, even during assertion failures.
        const pids = [...new Set(trace.map((entry) => entry.pid))]
        if (pids.length) await until(async () => {
          for (const pid of pids) {
            const status = await readFile(`/proc/${pid}/stat`, 'utf8').catch((error) => {
              if (error.code !== 'ENOENT') throw error
              return ''
            })
            if (status && !/\) Z /.test(status)) return false
          }
          return true
        }, 'fixture subprocesses to exit', 5000)
        if (failures.length && !problem) problem = Error(`${provider} fixture reported a protocol error`)
      }
    }
    if (problem) throw problem
    console.log(`PASS ${engine} ${name}`)
  } finally {
    await app?.stop()
    await removeTrial(dir)
  }
}

async function until(read, description, ms = 10000) {
  const deadline = Date.now() + ms
  let last
  while (!interrupted && Date.now() < deadline) {
    last = await read()
    if (last) return last
    await delay(25)
  }
  throw Error(`Timed out waiting for ${description}`)
}

function withProject(post, project) {
  return (data) => post('chat/' + project, data)
}

async function configure(fixture, provider, worker = false) {
  const { post, wire, bin } = fixture
  const { id: project } = await post('create', { name: 'Chat parity', template: 'walkthrough' })
  assert.match(project, /^[\da-f-]{36}$/)
  const chat = withProject(post, project)
  const before = await chat({ action: 'read' })
  assert.equal(before.toolPermissions, 'allow')
  assert.deepEqual(before.providers.filter((p) => p.executable).map((p) => [p.id, p.executable]),
    (worker ? ['codex', 'claude'] : [provider]).map((id) => [id, join(bin, id)]))
  for (const id of worker ? ['codex', 'claude'] : [provider]) {
    const catalog = await chat({ action: 'catalog', provider: id })
    assert.equal(catalog.version, version[id])
    assert.deepEqual(catalog.models.map((model) => model.id), id === 'codex' ? [models[id], 'alternate'] : [models[id]])
    assert.deepEqual(catalog.models[0].efforts, ['low'])
    assert.equal(catalog.signInRequired, undefined)
    const calls = await wire(id)
    assert(!calls.some((entry) => entry.data?.method === 'turn/start' || entry.data?.type === 'user' || entry.data?.path === '/api/session'), 'Catalog started a turn')
  }
  const choice = (provider) => ({ provider, model: models[provider], effort: 'low' })
  const roles = [{ id: 'lead', label: 'Main chat', choices: [choice(provider)] }]
  if (worker) roles.push({ id: 'review', label: 'Output QA', choices: [choice('claude')] })
  const policy = await post('delegation', { action: 'save', preset: 'balanced', roles })
  assert.deepEqual(policy.customized, ['balanced'])
  return chat
}

function expectUsage(turn, provider) {
  assert.deepEqual(turn.usage, { ...usage[provider], model: models[provider], complete: true })
}

function waitState(chat, id, predicate, description) {
  return until(async () => {
    const state = await chat({ action: 'read', id })
    return predicate(state) ? state : null
  }, description)
}

function wireTurns(trace, provider) {
  return trace.filter(({ kind, data }) => {
    if (provider === 'codex') return kind === 'in' && data.method === 'turn/start'
    if (provider === 'claude') return kind === 'in' && data.type === 'user' && !data.uuid
    return kind === 'http' && data.path.endsWith('/prompt') && !data.body.delivery
  })
}

function expectInteractionWire(trace, provider, allowed) {
  if (provider === 'codex') {
    const rows = trace.filter(({ kind, data }) => kind === 'in' && data.id === 'approve')
    assert.deepEqual(rows.map(({ data }) => data.result.decision), allowed.map((allow) => allow ? 'accept' : 'decline'))
  } else if (provider === 'claude') {
    const rows = trace.filter(({ kind, data }) => kind === 'in' && data.response?.request_id === 'approve')
    assert.deepEqual(rows.map(({ data }) => data.response.response.behavior), allowed.map((allow) => allow ? 'allow' : 'deny'))
  } else {
    const rows = trace.filter(({ kind, data }) => kind === 'http' && data.path.endsWith('/permission/approve/reply'))
    assert.deepEqual(rows.map(({ data }) => data.body.decision), allowed.map((allow) => allow ? 'once' : 'reject'))
  }
}

async function providerScenario(fixture, provider) {
  const { wire, restart, releaseSteer } = fixture
  const chat = await configure(fixture, provider)
  let state
  function send(marker, history) {
    return chat({ action: 'send', text: `sbqa:${marker}`, surface,
      ...(history ? { id: history.current, last: history.turns.at(-1).id } : {}) })
  }
  let id
  const read = (predicate, description) => waitState(chat, id, predicate, description)
  const settled = () => read((state) => !state.live, 'turn to settle')
  for (const { manual, allow } of [{ manual: false, allow: true }, { manual: true, allow: false }, { manual: true, allow: true }]) {
    if (manual) await chat({ action: 'set-permissions', toolPermissions: 'ask' })
    state = await send('interact', state)
    id = state.current
    if (manual) {
      const pending = await read((state) => !!state.live?.approval, 'manual tool approval')
      const { id: turn, approval } = pending.live
      assert.match(approval.detail, /synthetic review, never executed/)
      const decision = { action: 'approve', turn, request: approval.id, allow }
      await chat(decision)
      await assert.rejects(chat(decision), { status: 409 })
    }
    const pending = await read((state) => !!state.live?.question, 'native question')
    const { id: turn, question } = pending.live
    assert.equal(pending.live.approval, undefined)
    assert.match(question.prompt, /Which format\?/)
    assert.deepEqual(question.choices.map(({ label }) => label), ['Slides', 'Video'])
    const answer = { action: 'answer', turn, request: question.id, answers: ['Video'] }
    await assert.rejects(chat({ ...answer, turn: 'stale' }), { status: 409 })
    await chat(answer)
    await assert.rejects(chat(answer), { status: 409 })
    state = await settled()
    const last = state.turns.at(-1)
    assert.equal(last.error, null)
    assert.equal(last.reply, 'Done interact.')
    assert.deepEqual(last.questions.map((q) => q.answers), [['Video']])
    expectUsage(last, provider)
  }
  expectInteractionWire(await wire(provider), provider, [true, false, true])
  assert.equal(state.usageTotals.total, 3 * usage[provider].total)
  assert.equal(state.usageTotals.cachedInput, 0)
  assert.equal(state.usageTotals.lead.reported, 3)

  const turns = wireTurns(await wire(provider), provider).length
  await send('hold', state)
  const live = await read((state) => state.turns.at(-1)?.reply === intro, 'initial streamed text')
  assert.equal(live.live.steerable, true)
  await chat({ action: 'steer', id, turn: live.live.id, text: 'sbqa:steer', surface })
  const leadText = provider === 'claude' ? intro + '\n\n' : intro
  const delivered = await read((state) => state.turns.at(-1)?.steers?.[0]?.at !== undefined, 'steer to be delivered')
  assert.equal(delivered.turns.at(-1).steers[0].at, leadText.length)
  await releaseSteer(provider)
  state = await settled()
  const steered = state.turns.at(-1)
  assert.equal(steered.error, null)
  assert.equal(steered.reply, leadText + 'Done steer.')
  assert.deepEqual(steered.steers.map(({ text, at }) => [text, at]), [['sbqa:steer', leadText.length]])
  assert.equal(wireTurns(await wire(provider), provider).length, turns + 1, 'Steer started an extra native turn')

  if (provider === 'codex') {
    await send('refuse', state)
    const live = await read((state) => state.turns.at(-1)?.reply === intro, 'initial text before rejected steer')
    await chat({ action: 'steer', id, turn: live.live.id, text: 'sbqa:steer', surface })
    state = await settled()
    const continued = state.turns.at(-1)
    assert.equal(continued.error, null)
    assert.equal(continued.reply, intro + '\n\nDone steer.')
    assert.deepEqual(continued.steers.map(({ text, at }) => [text, at]), [['sbqa:steer', intro.length + 2]])
    const trace = await wire(provider)
    assert.equal(wireTurns(trace, provider).length, turns + 3, 'Rejected steer should continue exactly once')
    assert(trace.some(({ kind, data }) => kind === 'in' && data.method === 'thread/resume' && data.params.threadId === 'fixture-thread'))
  }

  await send('hold', state)
  const stopping = await read((state) => state.turns.at(-1)?.reply === intro, 'initial text before stopping')
  for (const name of ['queue-first', 'queue-second']) await chat({ action: 'queue', id, text: `sbqa:${name}`, surface })
  await chat({ action: 'stop', turn: stopping.live.id })
  state = await settled()
  assert.equal(state.turns.at(-1).error, 'Stopped')
  assert.equal(state.turns.at(-1).reply, intro)
  assert.deepEqual(state.queue.map(({ text }) => text), ['sbqa:queue-first', 'sbqa:queue-second'])
  const stoppedTrace = await wire(provider)
  if (provider === 'codex') assert(stoppedTrace.some(({ kind, data }) => kind === 'in' && data.method === 'turn/interrupt'))
  if (provider === 'opencode') assert(stoppedTrace.some(({ kind, data }) => kind === 'http' && data.path.endsWith('/interrupt')))
  if (provider === 'claude') assert(stoppedTrace.some(({ kind, data }) => kind === 'signal' && data === 'SIGINT'))

  await restart()
  const restored = await chat({ action: 'read', id })
  assert.equal(restored.toolPermissions, 'ask')
  assert.deepEqual(restored.turns, state.turns)
  assert.deepEqual(restored.usageTotals, state.usageTotals)
  assert.deepEqual(restored.queue, state.queue)
  assert.equal(restored.live, undefined)
  assert.equal(wireTurns(await wire(provider), provider).length, wireTurns(stoppedTrace, provider).length)
  await chat({ action: 'resume-queue', id, last: restored.turns.at(-1).id })
  const done = await read((state) => !state.live && state.queue.length === 0, 'FIFO queue to drain')
  assert.deepEqual(done.turns.slice(-2).map(({ message, reply, error }) => [message, reply, error]), [
    ['sbqa:queue-first', 'Done queue-first.', null], ['sbqa:queue-second', 'Done queue-second.', null]
  ])
  const trace = await wire(provider)
  assert.equal(wireTurns(trace, provider).length, wireTurns(stoppedTrace, provider).length + 2)
  const latest = wireTurns(trace, provider).at(-1)
  const frames = trace.filter(({ pid }) => pid === latest.pid)
  if (provider === 'codex') assert(frames.some(({ data }) => data.method === 'thread/resume' && data.params.threadId === 'fixture-thread'))
  if (provider === 'claude') assert.equal(latest.data.session_id, 'fixture-claude-session')
  if (provider === 'opencode') assert(frames.some(({ data }) => data.method === 'GET' && data.path === '/api/session/ses_fixture'))
}

async function workerScenario(fixture) {
  const chat = await configure(fixture, 'codex', true)
  const start = await chat({ action: 'send', surface, text: 'sbqa:worker' })
  const done = await waitState(chat, start.current, (state) => !state.live, 'MCP worker report')
  assert.equal(done.turns.length, 1)
  const [turn] = done.turns
  assert.equal(turn.error, null)
  assert.equal(turn.reply, 'Review collected.')
  assert.equal(turn.workers.length, 1)
  const [worker] = turn.workers
  assert.equal(worker.report, 'Worker evidence.')
  assert.equal(worker.provider, 'claude')
  assert.equal(worker.model, models.claude)
  expectUsage(worker, 'claude')
  expectUsage(turn, 'codex')
  assert.equal(done.usageTotals.total, usage.codex.total + usage.claude.total)
  assert.equal(done.usageTotals.workers.reported, 1)
  const trace = await fixture.wire('claude')
  assert.equal(trace.filter(({ kind, data }) => kind === 'launch' && data.worker === '1').length, 1)
  const callbacks = (await fixture.wire('codex')).filter(({ kind }) => kind === 'worker')
  assert.deepEqual(callbacks.map(({ data }) => data.id), [worker.workerId])
}

async function contracts() {
  const bin = join(trial, 'bin')
  const home = join(trial, 'home')
  const rates = join(home, '.local/state/storybench-next')
  await mkdir(bin)
  await mkdir(rates, { recursive: true })
  await symlink(node, join(bin, 'node'))
  await writeFile(join(rates, 'rates.json'), JSON.stringify({ models: {}, checked: Date.now(), attempted: Date.now() }))
  const tests = ['chat', 'chat-codex', 'chat-claude', 'chat-opencode', 'chat-steer', 'chat-usage', 'chat-compaction', 'chat-learning', 'provider-quota']
  const child = childProcess(node, ['--test', ...tests.map((name) => `test/${name}.test.js`)], {
    cwd: frozen, stdio: 'inherit', env: { HOME: home, TMPDIR: trial, PATH: bin,
      LANG: 'C.UTF-8', TZ: 'UTC', NODE_USE_ENV_PROXY: '1', HTTP_PROXY: blockedProxy, HTTPS_PROXY: blockedProxy, ALL_PROXY: blockedProxy,
      NO_PROXY: '127.0.0.1,localhost' }
  })
  const timeout = setTimeout(() => child.stop(), 120000)
  try {
    assert.deepEqual(await child.exited, { code: 0, signal: null })
  } finally {
    clearTimeout(timeout)
  }
}

// Catch accidental attempts at an outbound HTTP request. The proxy has no
// forwarding implementation. The fixture OpenCode API and Storybench MCP
// can only connect on loopback. No credential variables enter child processes.
const egress = []
const proxy = createServer((req, res) => { egress.push(req.method); res.writeHead(502).end() })
proxy.on('connect', (_req, socket) => { egress.push('CONNECT'); socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n') })
let blockedProxy
const failures = []
try {
  await new Promise((resolve, reject) => proxy.once('error', reject).listen(0, '127.0.0.1', resolve))
  blockedProxy = `http://127.0.0.1:${proxy.address().port}`
  if (mode !== 'native') await snapshot()
  if (mode === 'contracts') await contracts()
  else for (const engine of modes[mode]) {
    for (const name of tasks) {
      if (interrupted) break
      try {
        if (name === 'worker') await fixture(engine, name, ['codex', 'claude'], workerScenario)
        else await fixture(engine, name, [name], (fixture) => providerScenario(fixture, name))
      } catch (error) {
        failures.push(`${engine}/${name}`)
        console.error(`${engine}/${name}`, error)
      }
    }
  }
  // The unmodified unit suites exercise a pricing refresh against the dead-end
  // proxy. The executable scenarios use a fresh local rate cache.
  if (mode !== 'contracts') assert.deepEqual(egress, [], 'An executable scenario attempted outbound HTTP')
} finally {
  proxy.closeAllConnections()
  proxy.close()
  await removeTrial(trial)
  console.log(`Removed ${removedKiB} KiB of disposable parity data`)
}
assert(!interrupted, 'Parity run interrupted')
assert.deepEqual(failures, [], 'Parity scenarios failed')
