// Executed as codex, claude or opencode from a disposable PATH. Wire shapes
// come from the corresponding test/chat-{codex,claude,opencode}.test.js mocks.
'use strict'
const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { appendFileSync, existsSync } = require('node:fs')
const { createServer } = require('node:http')
const { basename, join } = require('node:path')
const { createInterface } = require('node:readline')
const { setTimeout: delay } = require('node:timers/promises')

const provider = basename(process.argv[1])
const args = process.argv.slice(2)
const env = process.env
assert(env.SBQA_WIRE, 'This executable requires the parity harness')
const stdin = () => createInterface({ input: process.stdin })
const log = (kind, data) => appendFileSync(join(env.SBQA_WIRE, provider + '.jsonl'),
  JSON.stringify({ pid: process.pid, kind, data }) + '\n')
const jsonLine = (output, value) => output.write(JSON.stringify(value) + '\n')
const send = (value) => jsonLine(process.stdout, value)
const intro = 'Starting 🎬. '
const prompt = 'Which format?'
const choices = [{ label: 'Slides', description: 'Deck' }, { label: 'Video', description: 'Clip' }]
const testCommand = 'synthetic review, never executed'
const testCase = (text) => {
  const marker = [...text.matchAll(/\bsbqa:([\w-]+)\b/g)].at(-1)?.[1]
  assert(marker, 'The fixture received no scenario marker')
  return marker
}
const completed = (scenario) => `Done ${scenario}.`
const rawClaudeUsage = { input_tokens: 15, cache_read_input_tokens: 0, cache_creation_input_tokens: 2, output_tokens: 4 }

// Let the HTTP test observe the delivery offset while the fixture is still
// streaming. This also keeps same-chunk notification batching deterministic.
async function afterDelivery() {
  log('delivered')
  const release = join(env.SBQA_WIRE, 'release-' + process.pid)
  const deadline = Date.now() + 10000
  while (!existsSync(release)) {
    assert(Date.now() < deadline, 'Parity harness did not release the steered turn')
    await delay(20)
  }
}

function fail(error) {
  log('failure', String(error.stack ?? error))
  console.error(error)
  process.exit(1)
}
function onLine(handle) {
  stdin().on('line', async (line) => {
    try {
      const frame = JSON.parse(line)
      log('in', frame)
      await handle(frame)
    } catch (error) {
      fail(error)
    }
  })
}

// A server crash must not leave the synthetic client or its loopback server up.
const parent = process.ppid
setInterval(() => { if (process.ppid !== parent) process.exit(0) }, 100).unref()
setTimeout(() => fail(Error('fixture timed out')), 45000).unref()
log('launch', { args, cwd: process.cwd(), worker: env.STORYBENCH_WORKER ?? '' })
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => { log('signal', signal); process.exit(0) })
}

if (args.length === 1 && args[0] === '--version') {
  console.log({ codex: 'codex-cli 1.2.3', claude: '2.1.12 (Claude Code)', opencode: '2.1.0' }[provider])
} else if (args.length === 1 && args[0] === '--help') {
  console.log('Offline protocol fixture')
} else {
  switch (provider) {
    case 'codex': codex(); break
    case 'claude': claude(); break
    case 'opencode': opencode(); break
    default: fail(Error(`Unknown fixture executable ${provider}`))
  }
}

function codex() {
  assert(args.includes('app-server') && args.includes('--stdio'))
  let scenario, mcp
  const ids = { threadId: 'fixture-thread', turnId: 'fixture-turn' }
  const note = (method, params, id) => send({ method, params: { ...ids, ...params }, id })
  const text = (delta, params = {}) => note('item/agentMessage/delta', { itemId: 'answer', delta, ...params })
  const usage = (params = {}) => {
    const counts = { inputTokens: 20, cachedInputTokens: 0, outputTokens: 4, reasoningOutputTokens: 2, totalTokens: 24 }
    note('thread/tokenUsage/updated', { tokenUsage: { last: counts, total: counts }, ...params })
  }
  function finish(status = 'completed') {
    if (status === 'completed') {
      usage()
      usage()
    }
    note('turn/completed', { turn: { id: ids.turnId, status } })
  }
  onLine(async ({ method, id, params, result }) => {
    const reply = (result) => send({ id, result })
    switch (method) {
      case 'initialize': return reply({ userAgent: 'offline' })
      case 'initialized': return
      case 'account/read': return reply({ requiresOpenaiAuth: false, account: null })
      case 'account/rateLimits/read': return reply({})
      case 'config/read': return reply({ config: { sandbox_mode: null } })
      case 'configRequirements/read': return reply({ requirements: null })
      case 'model/list': {
        if (params.cursor) {
          assert.equal(params.cursor, 'next-page')
          return reply({ data: [{ id: 'alternate' }], nextCursor: null })
        }
        return reply({ data: [{ id: 'hidden', hidden: true }, {
          id: 'display-id', model: 'fixture-codex', displayName: 'Fixture Codex', isDefault: true,
          supportedReasoningEfforts: [{ reasoningEffort: 'low' }], defaultReasoningEffort: 'low'
        }], nextCursor: 'next-page' })
      }
      case 'thread/resume':
        assert.equal(params.threadId, ids.threadId)
        // Both thread methods carry the same scoped MCP settings.
      case 'thread/start':
        mcp = params.config?.mcp_servers?.storybench
        return reply({ thread: { id: ids.threadId } })
      case 'turn/start':
        assert.equal(params.threadId, ids.threadId)
        assert.equal(params.model, 'fixture-codex')
        assert.equal(params.effort, 'low')
        scenario = testCase(params.input[0].text)
        text('STALE', { turnId: 'previous-turn' })
        if (scenario === 'hold' || scenario === 'refuse') text(intro)
        reply({ turn: { id: ids.turnId } })
        if (scenario === 'hold' || scenario === 'refuse') return
        if (scenario === 'interact') return note('item/commandExecution/requestApproval', { command: testCommand }, 'approve')
        if (scenario === 'worker') {
          await workerRound(mcp)
          text('Review collected.')
        } else text(completed(scenario))
        return finish()
      case 'turn/steer':
        assert.equal(params.expectedTurnId, ids.turnId)
        assert.equal(params.threadId, ids.threadId)
        assert.equal(testCase(params.input[0].text), 'steer')
        if (scenario === 'refuse') {
          send({ id, error: { code: -32600, message: 'no active turn to steer' } })
          return finish()
        }
        assert.equal(scenario, 'hold')
        reply({ turnId: ids.turnId })
        note('item/started', { item: { type: 'userMessage', clientId: params.clientUserMessageId, content: params.input } })
        await afterDelivery()
        text(completed('steer'))
        return finish()
      case 'turn/interrupt':
        assert.equal(params.turnId, ids.turnId)
        assert.equal(params.threadId, ids.threadId)
        reply({})
        return finish('interrupted')
      case undefined:
        if (id === 'approve') {
          assert(['accept', 'decline'].includes(result.decision))
          return note('item/tool/requestUserInput', { questions: [{ id: 'format', header: 'Format', question: prompt, options: choices }] }, 'question')
        }
        assert.equal(id, 'question')
        assert.deepEqual(result, { answers: { format: { answers: ['Video'] } } })
        text(completed('interact'))
        return finish()
      default: throw Error(`Unrecognized Codex method ${method}`)
    }
  })
}

function claude() {
  const session_id = 'fixture-claude-session'
  let scenario, hold
  assert(args.includes('stream-json') && args.includes('--strict-mcp-config'))
  const event = (event) => send({ type: 'stream_event', event })
  const text = (text) => event({ type: 'content_block_delta', delta: { type: 'text_delta', text } })
  const control = (request_id, tool_name, input) => send({ type: 'control_request', request_id,
    request: { subtype: 'can_use_tool', tool_name, input } })
  function finish(result) {
    text(result)
    // The full assistant frame replays a streamed block. Its text must not be repeated.
    send({ type: 'assistant', message: { content: [{ type: 'text', text: result }] } })
    send({ type: 'result', subtype: 'success', result, session_id, usage: rawClaudeUsage })
  }
  onLine(async (frame) => {
    if (frame.type === 'control_request') {
      assert.equal(frame.request.subtype, 'initialize')
      return send({ type: 'control_response', response: { request_id: frame.request_id, subtype: 'success', response: {
        models: [{ value: 'fixture-claude', displayName: 'Fixture Claude', supportedEffortLevels: ['low'], defaultEffort: 'low' }]
      } } })
    }
    if (frame.type === 'control_response') {
      const { request_id, subtype, response } = frame.response
      assert.equal(subtype, 'success')
      if (request_id === 'approve') {
        assert(['allow', 'deny'].includes(response.behavior))
        if (response.behavior === 'allow') assert.deepEqual(response.updatedInput, { command: testCommand })
        return control('question', 'AskUserQuestion', { questions: [{ header: 'Format', question: prompt, options: choices }] })
      }
      assert.equal(request_id, 'question')
      assert.equal(response.behavior, 'allow')
      assert.deepEqual(response.updatedInput.answers, { [prompt]: 'Video' })
      return finish(completed('interact'))
    }
    assert.equal(frame.type, 'user')
    assert.equal(frame.parent_tool_use_id, null)
    assert.equal(args[args.indexOf('--model') + 1], 'fixture-claude')
    assert.equal(args[args.indexOf('--effort') + 1], 'low')
    const marker = testCase(frame.message.content)
    if (frame.uuid) {
      assert.equal(scenario, 'hold')
      assert.equal(marker, 'steer')
      assert.equal(frame.session_id, session_id)
      send(frame)
      await afterDelivery()
      clearTimeout(hold)
      return finish(completed(marker))
    }
    const resume = args.indexOf('--resume')
    assert.equal(frame.session_id, resume === -1 ? '' : session_id)
    if (resume !== -1) assert.equal(args[resume + 1], session_id)
    scenario = marker
    send({ type: 'system', subtype: 'init', session_id, model: 'fixture-claude' })
    send({ type: 'assistant', parent_tool_use_id: 'sub', message: { content: [{ type: 'text', text: 'STALE' }] } })
    if (env.STORYBENCH_WORKER === '1') {
      assert.equal(marker, 'work-item')
      return finish('Worker evidence.')
    }
    if (marker === 'hold') {
      // Simulate in-flight work that outlives stdin closing so the test can
      // distinguish process cancellation from a pipe closing on its own.
      hold = setTimeout(() => fail(Error('Claude fixture was not stopped or steered')), 30000)
      return text(intro)
    }
    if (marker === 'interact') return control('approve', 'Bash', { command: testCommand })
    return finish(completed(marker))
  })
}

function opencode() {
  assert.deepEqual(args, ['serve', '--hostname=127.0.0.1', '--port=0'])
  assert(env.OPENCODE_SERVER_PASSWORD)
  assert.equal(env.OPENCODE_PASSWORD, env.OPENCODE_SERVER_PASSWORD)
  const authorization = 'Basic ' + Buffer.from('opencode:' + env.OPENCODE_SERVER_PASSWORD).toString('base64')
  const model = { id: 'test', modelID: 'test', providerID: 'fixture', name: 'Local OpenCode', status: 'active', enabled: true,
    type: 'chat', variants: [{ id: 'low', settings: {} }] }
  const id = 'ses_fixture'
  const location = { directory: env.PWD }
  const session = { id, location, time: { idle: Date.now() - 600000 } }
  const base = '/api/session/' + id
  const expectedModel = { providerID: 'fixture', id: 'test', variant: 'low' }
  let stream, scenario
  const send = (type, data = {}) => stream.write(`data: ${JSON.stringify({ id: type, type, data: { sessionID: id, ...data } })}\n\n`)
  function text(delta, assistantMessageID = 'msg_first', sessionID = id) {
    send('session.text.delta', { assistantMessageID, ordinal: 0, delta, sessionID })
  }
  function finish(suffix, message = 'msg_first') {
    text(suffix, message)
    send('session.step.ended', { assistantMessageID: message, tokens: { input: 20, output: 4, reasoning: 2, cache: { read: 0, write: 2 } } })
    send('session.usage.updated', { tokens: { input: 9999, output: 9999 } })
    send('session.execution.succeeded')
    send('session.idle')
  }
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.headers.authorization, authorization)
      const url = new URL(req.url, 'http://127.0.0.1')
      const path = url.pathname
      let raw = ''
      for await (const part of req) raw += part
      const body = raw ? JSON.parse(raw) : null
      log('http', { method: req.method, path, body })
      const reply = (data) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(data))
      }
      const empty = () => res.writeHead(204).end()
      if (path === '/api/event') {
        stream = res
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        send('server.connected')
        return
      }
      if (path === '/api/model' || path === '/api/model/default') {
        assert.equal(url.searchParams.get('location[directory]'), env.PWD)
        return reply({ location, data: path.endsWith('default') ? model : [model] })
      }
      if (path === '/api/session' && req.method === 'POST') {
        assert.deepEqual(body.location, location)
        assert.deepEqual(body.model, expectedModel)
        return reply({ data: session })
      }
      if (path === base) {
        if (req.method === 'PATCH') return empty()
        assert.equal(req.method, 'GET')
        return reply({ data: session })
      }
      if (path === base + '/model') {
        assert.deepEqual(body.model, expectedModel)
        return empty()
      }
      if (path === base + '/interrupt') return reply({ interrupted: true })
      if (path === base + '/prompt') {
        assert(stream, 'A prompt requires a subscribed event stream')
        const marker = testCase(body.text)
        if (body.delivery) {
          assert.equal(scenario, 'hold')
          assert.equal(marker, 'steer')
          reply({ data: { id: 'msg_steer', sessionID: id } })
          send('session.inbox.delivered', { inboxID: 'msg_steer' })
          await afterDelivery()
          return finish(completed(marker), 'msg_steered')
        }
        scenario = marker
        reply({ data: { id: 'msg_user', sessionID: id } })
        send('session.execution.started')
        send('session.inbox.delivered', { inboxID: 'msg_user' })
        send('session.step.started', { assistantMessageID: 'msg_first', model: { providerID: 'fixture', id: 'test' } })
        text('STALE', 'msg_wrong', 'other-session')
        if (scenario === 'hold') return text(intro)
        if (scenario === 'interact') return send('permission.asked', { action: 'bash', id: 'approve', resources: [testCommand] })
        return finish(completed(scenario))
      }
      if (path === base + '/permission/approve/reply') {
        assert(['once', 'reject'].includes(body.decision))
        empty()
        return send('form.created', { form: { id: 'question', sessionID: id, title: 'Format', fields: [{
          key: 'format', title: 'Format', description: prompt, type: 'string', custom: false,
          options: choices.map((choice) => ({ ...choice, value: choice.label.toLowerCase() }))
        }] } })
      }
      if (path === base + '/form/question/reply') {
        assert.deepEqual(body, { answer: { format: 'video' } })
        empty()
        return finish(completed('interact'))
      }
      assert.fail(`Unrecognized OpenCode route ${req.method} ${path}`)
    } catch (error) {
      fail(error)
    }
  })
  server.listen(0, '127.0.0.1', () => console.log(`server listening on http://127.0.0.1:${server.address().port}`))
}

// Test the command that Storybench supplies to the provider. Validate its
// complete target before executing anything. This is native MCP in native mode.
async function workerRound(mcp) {
  assert.equal(mcp.command, env.SBQA_APP)
  const prefix = env.SBQA_CLI ? [env.SBQA_CLI] : []
  const projectId = mcp.args.at(-1)
  assert.match(projectId, /^[\da-f-]{36}$/)
  assert.deepEqual(mcp.args, [...prefix, 'mcp', '--root', env.SBQA_ROOT, '--project', projectId])
  assert.equal(mcp.env.STORYBENCH_CHAT_MODE, 'video')
  assert(mcp.env.STORYBENCH_TURN)
  const child = spawn(mcp.command, mcp.args, { env: { ...env, ...mcp.env }, stdio: ['pipe', 'pipe', 'inherit'] })
  const pending = new Map()
  let requestId = 0
  const exited = new Promise((resolve) => child.once('close', resolve))
  const rejectAll = (error) => { for (const { reject } of pending.values()) reject(error) }
  child.once('error', rejectAll)
  child.stdin.on('error', rejectAll)
  child.once('exit', () => rejectAll(Error('MCP exited before replying')))
  createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      const { id, result, error } = JSON.parse(line)
      if (id === undefined) return
      const response = pending.get(id)
      assert(response, 'Unexpected MCP response id')
      pending.delete(id)
      if (error) response.reject(Error(JSON.stringify(error)))
      else response.resolve(result)
    } catch (error) {
      rejectAll(error)
    }
  })
  const send = (message) => jsonLine(child.stdin, { jsonrpc: '2.0', ...message })
  function call(method, params) {
    const id = ++requestId
    const result = Promise.withResolvers()
    pending.set(id, result)
    send({ id, method, params })
    return result.promise
  }
  async function tool(name, args) {
    const result = await call('tools/call', { name, arguments: { projectId, ...args } })
    assert.equal(!!result.isError, false, JSON.stringify(result))
    return JSON.parse(result.content[0].text)
  }
  const timeout = setTimeout(() => rejectAll(Error('Worker callback timed out')), 15000)
  try {
    await call('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'parity-fixture', version: '1' } })
    send({ method: 'notifications/initialized' })
    const delegated = await tool('delegate_task', { role: 'review', task: 'Review the timeline. sbqa:work-item' })
    assert.match(delegated.workerId, /^[\da-f-]{36}$/)
    const reports = await tool('wait_for_workers', { workerIds: [delegated.workerId] })
    assert.match(JSON.stringify(reports), /Worker evidence\./)
    log('worker', { id: delegated.workerId })
  } finally {
    clearTimeout(timeout)
    child.stdin.end()
    child.kill()
    await exited
  }
}
