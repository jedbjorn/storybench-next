import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile, readFile, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { openCodeModels, runOpenCode } from '../lib/chat-opencode.js'
import { nativeFixtureTest } from './test-platform.js'

async function fixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'storybench-open code-')))
  t.after(() => rm(home, { recursive: true, force: true }))
  const cwd = join(home, 'Example library', 'Demo')
  await mkdir(cwd, { recursive: true })
  const env = { HOME: home, PATH: dirname(process.execPath) + ':/usr/bin:/bin', PWD: cwd }
  const mcp = {
    command: process.execPath,
    args: [resolve('bin/storybench.js'), 'mcp', '--root', dirname(cwd)],
    env: { APPLICATION: 'Test' }
  }
  const output = { text: [], sessions: [], statuses: [], asks: [] }
  const input = {
    cwd,
    env,
    mcp,
    prompt: 'Review it',
    model: 'fixture/test',
    signal: AbortSignal.timeout(60000),
    onText: (delta) => output.text.push(delta),
    onSession: (id) => output.sessions.push(id),
    onStatus: (status) => output.statuses.push(status),
    approve: async (question) => {
      output.asks.push(question)
      return true
    }
  }
  return { home, output, input }
}

// Opt-in. Explicit environment allowlist, isolated HOME, no account, only a
// loopback model. Exercise the installed CLI, including an actual stdio MCP call.
test(
  'native OpenCode catalogs variants, uses the workspace MCP, switches mid-chat and stops',
  { skip: !process.env.STORYBENCH_TEST_OPENCODE },
  async (t) => {
    const { input, output } = await fixture(t)
    const calls = []
    let stall = false
    const llm = createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      const request = JSON.parse(body)
      calls.push(request)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      // OpenCode 2 reaches MCP tools through code mode and keeps the file and
      // question tools direct.
      const tool = { 1: 'execute', 2: 'write', 3: 'question', 6: 'write' }[calls.length]
      const args =
        calls.length === 1
          ? { code: 'return await tools["storybench"].workspace_overview({})' }
          : calls.length === 3
            ? {
                questions: [
                  {
                    header: 'Format',
                    question: 'Which exports?',
                    multiple: true,
                    options: [
                      { label: 'Video', description: 'MP4' },
                      { label: 'Slides', description: 'Offline' }
                    ]
                  },
                  {
                    header: 'Title',
                    question: 'What is the title?',
                    options: [{ label: 'Intro', description: 'Default' }]
                  }
                ]
              }
            : {
                path: join(input.cwd, calls.length === 2 ? 'approved.txt' : 'denied.txt'),
                content: 'checked'
              }
      const content = tool
        ? [
            {
              tool_calls: [
                {
                  index: 0,
                  id: 'call_' + calls.length,
                  type: 'function',
                  function: { name: tool, arguments: JSON.stringify(args) }
                }
              ]
            }
          ]
        : [{ content: 'A ' }, { content: 'reply' }]
      for (const delta of [{ role: 'assistant' }, ...content, {}]) {
        res.write(
          'data: ' +
            JSON.stringify({
              id: 'msg_123',
              object: 'chat.completion.chunk',
              model: 'test',
              choices: [
                {
                  index: 0,
                  delta,
                  finish_reason: Object.keys(delta).length ? null : tool ? 'tool_calls' : 'stop'
                }
              ]
            }) +
            '\n\n'
        )
        if (stall && delta.content) return // no final answer until the client disconnects
        await delay(25)
      }
      res.end('data: [DONE]\n\n')
    })
    llm.listen(0, '127.0.0.1')
    await once(llm, 'listening')
    t.after(() => {
      llm.close()
      llm.closeAllConnections()
    })
    const model = (name, variants) => ({
      name,
      reasoning: true,
      tool_call: true,
      limit: { context: 100000, output: 8000 },
      variants
    })
    const config = {
      model: 'fixture/test',
      small_model: 'fixture/test',
      provider: {
        fixture: {
          npm: '@ai-sdk/openai-compatible',
          name: 'Fixture',
          options: { baseURL: 'http://127.0.0.1:' + llm.address().port + '/v1', apiKey: 'fixture' },
          models: {
            test: model('Fixture', { quick: { reasoningEffort: 'low' } }),
            second: model('Second', { thorough: { reasoningEffort: 'high' } })
          }
        }
      },
      enabled_providers: ['fixture'],
      share: 'disabled',
      autoupdate: false,
      snapshot: false,
      permission: { 'storybench_*': 'ask', edit: 'ask' }
    }
    input.executable = process.env.STORYBENCH_TEST_OPENCODE
    // Project permission rules still apply alongside the launch overrides.
    const userConfig = JSON.stringify({
      $schema: 'https://opencode.ai/config.json',
      permission: { bash: 'deny' }
    })
    await writeFile(join(input.cwd, 'opencode.json'), userConfig)
    input.approve = async (question) => {
      output.asks.push(question)
      return !question.detail.includes('denied.txt')
    }
    const prompts = []
    input.ask = async (q) => {
      prompts.push(q)
      return q.multiple ? ['Video', 'Slides'] : ['Practical guide']
    }
    Object.assign(input.env, {
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config)
    })
    const models = await openCodeModels(input)
    assert.equal(calls.length, 0)
    assert.deepEqual(
      models.map((m) => m.id),
      ['fixture/test', 'fixture/second']
    )
    assert.equal(models.find((m) => m.default)?.id, 'fixture/test')
    const second = models.find((m) => m.id === 'fixture/second')
    assert.deepEqual(second.efforts, ['thorough'])
    await runOpenCode({ ...input, effort: 'quick' })
    assert.equal(calls[0].reasoning_effort, 'low')
    const names = calls[0].tools.map((t) => t.function.name)
    assert(names.includes('execute') && names.includes('question'))
    assert(!names.includes('shell') && !names.includes('task'))
    assert.match(JSON.stringify(calls[0]), /tools\[\\"storybench\\"\]/)
    assert.deepEqual(
      prompts.map((q) => q.title),
      ['Format', 'Title']
    )
    assert.match(JSON.stringify(calls[3].messages), /Practical guide/)
    assert.match(output.asks[0]?.title ?? '', /storybench_workspace_overview/)
    assert.match(output.asks[1]?.detail ?? '', /approved.txt/)
    assert.equal((await readFile(join(input.cwd, 'approved.txt'), 'utf8')).trim(), 'checked')
    assert.equal(await readFile(join(input.cwd, 'opencode.json'), 'utf8'), userConfig)
    assert(
      calls[1].messages.some(
        (message) =>
          message.role === 'tool' && JSON.stringify(message.content).includes('globalReferences')
      )
    )
    assert.equal(output.text.join(''), 'A reply')
    const sessionId = output.sessions[0]
    await runOpenCode({ ...input, sessionId, prompt: 'Again', model: second.id, effort: 'thorough' })
    assert.equal(calls.at(-1).model, 'second')
    assert.equal(calls.at(-1).reasoning_effort, 'high')
    assert.deepEqual(output.sessions, [sessionId, sessionId])
    assert.equal(output.text.join(''), 'A replyA reply')
    assert(
      calls
        .at(-1)
        .messages.some((m) => m.role === 'assistant' && JSON.stringify(m.content).includes('A reply'))
    )
    await runOpenCode({ ...input, sessionId, prompt: 'Request an edit' })
    assert.match(output.asks[2]?.detail ?? '', /denied.txt/)
    await assert.rejects(readFile(join(input.cwd, 'denied.txt')), { code: 'ENOENT' })
    stall = true
    const controller = new AbortController()
    await assert.rejects(
      runOpenCode({
        ...input,
        sessionId,
        prompt: 'Interrupt me',
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]),
        onText: () => controller.abort()
      }),
      { name: 'AbortError' }
    )
    assert(controller.signal.aborted)
    assert.equal(calls.at(-1).model, 'test')
    assert.equal(calls.at(-1).reasoning_effort, undefined)
  }
)

// A tiny native server double makes deny, cancellation and credential isolation
// deterministic without requiring a globally installed CLI or an account.
async function fakeServer() {
  const { createServer } = await import('node:http')
  const { writeFileSync, appendFileSync } = await import('node:fs')
  const { env } = process
  const credentials =
    'Basic ' + Buffer.from('opencode:' + env.OPENCODE_SERVER_PASSWORD).toString('base64')
  const sessionID = 'ses_fixture'
  const message = 'msg_reply'
  writeFileSync('config', env.OPENCODE_CONFIG_CONTENT)
  let stream,
    announced = false,
    loaded = !env.TEST_SLOW_MODELS
  function event(type, data) {
    stream.write('data: ' + JSON.stringify({ id: 'evt', type, data }) + '\n\n')
  }
  const send = (type, data = {}) => event(type, { sessionID, ...data })
  const text = (delta, extra = {}) =>
    send('session.text.delta', { assistantMessageID: message, ordinal: 0, delta, ...extra })
  function finish(reply = 'Review complete') {
    send('session.text.ended', { assistantMessageID: message, ordinal: 0, text: reply })
    send('session.execution.succeeded')
    send('session.idle')
  }
  const model = (providerID, modelID, extra) => ({
    id: modelID,
    modelID,
    providerID,
    type: 'chat',
    name: modelID,
    settings: { apiKey: 'sensitive' },
    headers: { token: 'sensitive' },
    variants: [],
    status: 'active',
    enabled: true,
    ...extra
  })
  const catalog = [
    model('fixture', 'test', {
      name: 'Local',
      variants: [
        { id: 'low', settings: {} },
        { id: 'custom', settings: { x: 'sensitive' } }
      ]
    }),
    model('fixture', 'nested/model', { name: 'Custom model' }),
    model('fixture', 'retired', { status: 'deprecated' }),
    model('fixture', 'off', { enabled: false }),
    model('fixture', 'voice', { type: 'speech' }),
    model('other', 'flash', {
      name: 'Flash',
      variants: [{ id: 'max', settings: {} }],
      experimental: { defaultVariant: 'max' }
    }),
    model('other', 'flash-fast', {
      modelID: 'flash',
      name: 'Flash Fast',
      experimental: { defaultVariant: 'unknown' }
    })
  ]
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const path = url.pathname
    if (
      !env.OPENCODE_SERVER_PASSWORD ||
      env.OPENCODE_PASSWORD !== env.OPENCODE_SERVER_PASSWORD ||
      req.headers.authorization !== credentials ||
      !process.argv.includes('--hostname=127.0.0.1') ||
      process.argv.some((arg) => arg.startsWith('--mdns'))
    ) {
      res.writeHead(401, { 'content-type': 'application/json' })
      return res.end(JSON.stringify({ _tag: 'UnauthorizedError', message: 'confidential' }))
    }
    if (!path.startsWith('/api/')) {
      res.writeHead(200, { 'content-type': 'text/html' })
      return res.end('<!doctype html>')
    }
    let body = ''
    for await (const c of req) body += c
    appendFileSync('requests', req.method + ' ' + path + ' ' + body + '\n')
    const reply = (obj, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(obj))
    }
    const empty = () => {
      res.writeHead(204)
      res.end()
    }
    const scoped = url.searchParams.get('location[directory]') === env.PWD
    if (path === '/api/model' && env.TEST_HTML) {
      res.writeHead(200, { 'content-type': 'text/html' })
      return res.end('<!doctype html>')
    }
    if (path === '/api/model' && scoped) {
      // A new server loads providers after the first catalog request.
      if (!announced && !env.TEST_NO_UPDATE) setTimeout(() => event('model.updated', {}), 50)
      announced = true
      const ready = loaded
      setTimeout(() => (loaded = true), 50)
      return reply({ location: { directory: env.PWD }, data: ready ? catalog : [] })
    }
    if (path === '/api/model/default' && scoped) {
      const preferred = env.TEST_DIFFERENT_PROVIDER ? model('other', 'sonnet') : catalog[0]
      return reply({ location: { directory: env.PWD }, data: loaded ? preferred : null })
    }
    if (path === '/api/session' && req.method === 'POST') {
      if (JSON.parse(body).location?.directory !== env.PWD) return reply({ _tag: 'Invalid' }, 400)
      return reply({ data: { id: sessionID, location: { directory: env.PWD } } })
    }
    if (path === '/api/session/' + sessionID)
      return reply({
        data: {
          id: sessionID,
          location: { directory: env.PWD },
          time: { idle: Date.now() },
          ...(env.TEST_IDLE && { outcome: env.TEST_IDLE })
        }
      })
    if (path === '/api/session/ses_elsewhere')
      return reply({ data: { id: 'ses_elsewhere', location: { directory: env.PWD + '-moved' } } })
    if (path === '/api/session/missing')
      return reply({ _tag: 'SessionNotFoundError', message: 'x' }, 404)
    if (path === '/api/event') {
      stream = res
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(': heartbeat\n\n')
      return event('server.connected', { stream: 'fixture' })
    }
    if (path === '/api/session/' + sessionID + '/model') return empty()
    if (path === '/api/session/' + sessionID + '/interrupt') return reply({ interrupted: true })
    if (path.endsWith('/prompt')) {
      if (env.TEST_STEER) {
        const prompt = JSON.parse(body)
        if (!prompt.delivery) {
          reply({ data: { id: 'msg_user', sessionID } })
          send('session.execution.started')
          send('session.inbox.delivered', { inboxID: 'msg_user' })
          return text('Working. ')
        }
        if (env.TEST_STEER === 'refused') {
          reply({ _tag: 'ConflictError' }, 409)
          return finish('Working. ')
        }
        // The run can end while the message is on its way. It wakes the session.
        const late = env.TEST_STEER === 'late'
        if (late) {
          send('session.execution.succeeded')
          send('session.idle')
        }
        return setTimeout(() => {
          reply({ data: { id: 'msg_steer', sessionID } })
          if (late) send('session.execution.started')
          send('session.inbox.delivered', { inboxID: 'msg_steer' })
          send('session.text.delta', { assistantMessageID: 'msg_b', ordinal: 0, delta: 'Changed.' })
          finish('Working. ')
        }, 60)
      }
      if (env.TEST_PROMPT_FAIL) return reply({ _tag: 'ConflictError', message: 'confidential' }, 409)
      reply({ data: { id: 'msg_user', sessionID, type: 'user', payload: JSON.parse(body) } })
      if (env.TEST_IDLE) {
        // No execution events. A stale idle can arrive before the turn starts.
        text('Review complete')
        return send('session.idle')
      }
      send('session.execution.started')
      if (env.TEST_EARLY_END) return stream.end()
      if (env.TEST_EXIT) {
        text('Review')
        return setTimeout(() => process.exit(1), 50)
      }
      if (env.TEST_RETRY) {
        send('session.step.started', { assistantMessageID: 'msg_a' })
        send('session.text.delta', { assistantMessageID: 'msg_a', ordinal: 0, delta: 'Partial ' })
        send('session.text.ended', { assistantMessageID: 'msg_a', ordinal: 0, text: 'Partial ' })
        send('session.step.failed', { assistantMessageID: 'msg_a', error: { type: 'Overloaded' } })
        send('session.retry.scheduled', { assistantMessageID: 'msg_a', attempt: 1, error: {} })
        send('session.step.started', { assistantMessageID: message })
        text('Full answer')
        return finish('Full answer')
      }
      send('session.step.started', {
        assistantMessageID: message,
        model: { providerID: 'fixture', id: 'actual' }
      })
      if (env.TEST_ACTIVITY) {
        const reasoning = (delta, extra) =>
          send('session.reasoning.delta', { assistantMessageID: message, ordinal: 0, delta, ...extra })
        const tool = (type, extra) => send(type, { assistantMessageID: message, id: 'tool', ...extra })
        reasoning('private')
        reasoning('')
        reasoning(' reasoning')
        reasoning('unrelated reasoning', { sessionID: 'other' })
        tool('session.tool.input.started', { name: 'bash' })
        tool('session.tool.input.delta', { delta: 'private tool arguments' })
        tool('session.tool.called', { input: { command: 'private' }, executed: false })
        tool('session.tool.called', { input: { command: 'private' }, executed: false })
        tool('session.tool.progress', { metadata: { output: 'private tool output' } })
        tool('session.tool.success', { content: [{ type: 'text', text: 'private result' }] })
        event('server.heartbeat', {})
        send('session.retry.scheduled', { assistantMessageID: message, attempt: 1, error: {} })
        send('session.retry.scheduled', { assistantMessageID: message, attempt: 2, error: {} })
        text('Review complete')
        return finish()
      }
      text('Review')
      text('Unrelated', { sessionID: 'other' })
      if (env.TEST_USAGE) {
        const steps = [
          { input: 10, output: 5, reasoning: 3, cache: { read: 10, write: 2 } },
          { input: 20, output: 7, reasoning: 2, cache: { read: 15, write: 0 } }
        ]
        send('session.step.ended', { assistantMessageID: message, tokens: steps[0] })
        send('session.usage.updated', { tokens: { input: 10000, output: 4 } })
        send('session.step.started', {
          assistantMessageID: 'msg_two',
          model: { providerID: 'fixture', id: 'actual' }
        })
        send('session.step.ended', { assistantMessageID: 'msg_two', tokens: steps[1] })
        return finish()
      }
      if (env.TEST_ERROR)
        return send('session.execution.failed', {
          error: {
            type: 'ProviderAuthError',
            message: 'confidential',
            response: { body: 'confidential' }
          }
        })
      if (env.TEST_INTERRUPTED) return send('session.execution.interrupted', { reason: 'shutdown' })
      if (env.TEST_QUESTIONS) {
        const field = {
          key: 'q0',
          title: 'Media',
          description: 'Export?',
          type: 'string',
          options: [{ value: 'video', label: 'Video', description: 'MP4' }],
          custom: false
        }
        const form = (id, fields) =>
          event('form.created', { form: { id, sessionID, title: 'Questions', fields } })
        const multiple = { ...field, key: 'q1', type: 'multiselect', custom: true }
        form('choose', [field, multiple])
        event('form.created', {
          form: { id: 'unrelated', sessionID: 'other', title: 'X', fields: [field] }
        })
        form('external', [{ key: 'auth', type: 'external', url: 'https://example.com' }])
        form('invalid', [{ ...field, options: [] }])
        form('impossible', [{ ...multiple, custom: undefined, minItems: 2 }])
        form('limited', [{ ...multiple, maxItems: 1 }])
        form('rejected', [field])
        send('permission.asked', { action: 'read', id: 'expired', resources: ['x'] })
        form('skipped', [field])
        return
      }
      send('session.created', { sessionID: 'ses_child', parentID: sessionID })
      send('permission.asked', {
        action: 'bash',
        id: 'one',
        resources: ['ls'],
        metadata: { description: 'List drafts' }
      })
      send('permission.asked', { action: 'bash', id: 'one', resources: ['ls'] })
      send('permission.asked', {
        action: 'write',
        id: 'two',
        resources: ['demo'],
        sessionID: 'ses_child'
      })
      send('permission.asked', { action: 'edit', id: 'unrelated', resources: ['x'], sessionID: 'other' })
      send('permission.asked', { action: 'edit', id: 'large', resources: ['x'.repeat(24001)] })
      send('permission.asked', { action: 'question', id: 'questionTool', resources: ['*'] })
      send('permission.asked', { action: 'skill', id: 'questionSkill', resources: ['question'] })
      event('form.created', { form: { id: 'last', sessionID, title: 'Questions', fields: [] } })
      return
    }
    if (req.method === 'DELETE' && url.searchParams.get('message') !== 'The user skipped this question.')
      return reply({ _tag: 'Invalid' }, 400)
    if (path.endsWith('/form/rejected/reply')) return reply({ _tag: 'FormInvalidAnswerError' }, 400)
    if (path.endsWith('/permission/expired/reply'))
      return reply({ _tag: 'PermissionNotFoundError' }, 404)
    if (path.endsWith('/form/skipped') || path.endsWith('/form/last')) {
      empty()
      return finish()
    }
    if (/\/(permission\/[\w-]+\/reply|form\/[\w-]+(\/reply)?)$/.test(path)) return empty()
    reply({ _tag: 'NotFound' }, 404)
  })
  server.listen(0, '127.0.0.1', () =>
    console.log(
      (env.TEST_OLD ? 'opencode ' : '\x1b[1m') +
        'server listening on http://127.0.0.1:' +
        server.address().port +
        (env.TEST_OLD ? '' : '\x1b[0m')
    )
  )
}

async function fake(t) {
  const { input, output, home } = await fixture(t)
  input.executable = join(home, 'opencode')
  await writeFile(input.executable, '#!/usr/bin/env node\n(' + fakeServer.toString() + ')()\n', {
    mode: 0o700
  })
  input.env.OPENCODE_PASSWORD = 'user-chosen'
  input.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
    permission: { bash: 'ask' },
    mcp: { other: { enabled: false }, storybench: { enabled: false } }
  })
  const read = (file) => readFile(join(input.cwd, file), 'utf8')
  return { input, output, read }
}

nativeFixtureTest(
  'a different project provider stops an automatic OpenCode lead before session creation',
  async (t) => {
    const { input, read, output } = await fake(t)
    input.env.TEST_DIFFERENT_PROVIDER = '1'
    await assert.rejects(runOpenCode({ ...input, automatic: true }), /different models or providers/)
    await assert.rejects(
      runOpenCode({ ...input, automatic: true, sessionId: 'ses_fixture' }),
      /different models or providers/
    )
    assert.doesNotMatch(await read('requests'), /\/session|Review it/)
    assert.deepEqual(output.sessions, [])
    delete input.env.TEST_DIFFERENT_PROVIDER
    input.env.TEST_ACTIVITY = '1'
    await runOpenCode({ ...input, automatic: true })
    assert.deepEqual(output.text, ['Review complete'])
  }
)

nativeFixtureTest('OpenCode reports advancing hidden work and ignores repeat snapshots', async (t) => {
  const { input, output } = await fake(t)
  input.env.TEST_ACTIVITY = '1'
  const activity = []
  await runOpenCode({ ...input, onActivity: (...args) => activity.push(args) })
  assert.deepEqual(activity, [[], [], [], [], []])
  assert.deepEqual(output.text, ['Review complete'])
  assert.equal(output.statuses.filter((status) => status === 'Using bash').length, 1)
  assert.equal(output.statuses.filter((status) => status === 'OpenCode is retrying').length, 1)
})

nativeFixtureTest('OpenCode counts each finished step once and ignores session totals', async (t) => {
  const { input, output } = await fake(t)
  input.env.TEST_USAGE = '1'
  const usage = [],
    requests = []
  await runOpenCode({
    ...input,
    onUsage: (snapshot) => usage.push(snapshot),
    onRequest: (request) => requests.push(request)
  })
  const sum = (key) => requests.reduce((total, request) => total + request[key], 0)
  assert.deepEqual(['input', 'cached', 'write', 'output'].map(sum), [30, 25, 2, 17])
  assert.ok(requests.every((request) => request.model === 'fixture/actual'))
  assert.equal(output.text.join(''), 'Review complete')
  assert.equal(usage[0].total, 30)
  assert.ok(usage.every((snapshot) => snapshot.total <= 74))
  assert.deepEqual(usage.at(-1), {
    model: 'fixture/actual',
    input: 57,
    directInput: 30,
    uncachedInput: 32,
    cachedInput: 25,
    cacheWrite: 2,
    output: 17,
    reasoning: 5,
    total: 74,
    complete: true
  })
})

nativeFixtureTest(
  'OpenCode streams only visible assistant text and offers one-time decisions without changing defaults',
  async (t) => {
    const { input, output, read } = await fake(t)
    await runOpenCode({
      ...input,
      approve: async (request) => {
        output.asks.push(request)
        return output.asks.length === 1
      }
    })
    const config = JSON.parse(await read('config'))
    assert.deepEqual(config.permission, {
      bash: 'ask',
      question: 'deny',
      task: 'deny',
      'automation_*': 'deny'
    })
    assert.equal(config.server, undefined)
    assert.deepEqual(config.mcp.other, { enabled: false })
    assert.deepEqual(config.mcp.storybench, {
      type: 'local',
      enabled: true,
      timeout: 3600000,
      command: [input.mcp.command, ...input.mcp.args],
      cwd: input.cwd,
      environment: input.mcp.env
    })
    assert.deepEqual(output.text, ['Review', ' complete'])
    assert.deepEqual(output.sessions, ['ses_fixture'])
    assert.equal(output.asks.length, 2)
    assert.match(output.asks[0].detail, /List drafts/)
    assert.match(output.asks[1].detail, /demo/)
    const requests = await read('requests')
    const created = JSON.parse(/POST \/api\/session ({.*})/.exec(requests)[1])
    assert.deepEqual(
      created.permissions.map((rule) => rule.effect === 'deny' && rule.action),
      ['question', 'subagent', 'automation_*']
    )
    assert.doesNotMatch(requests, /PATCH/)
    assert.match(requests, /ses_fixture\/prompt {"text":"Review it"}/)
    assert.match(requests, /ses_fixture\/permission\/one\/reply {"decision":"once"}/)
    assert.match(
      requests,
      /ses_child\/permission\/two\/reply {"decision":"reject","message":"Storybench declined this request."}/
    )
    assert.doesNotMatch(requests, /unrelated/)
    assert.match(
      requests,
      /permission\/large\/reply {"decision":"reject","message":"Storybench declined this request."}/
    )
    assert.match(
      requests,
      /permission\/questionTool\/reply {"decision":"reject","message":"Storybench declined this request."}/
    )
    assert.match(
      requests,
      /permission\/questionSkill\/reply {"decision":"reject","message":"Storybench declined this request."}/
    )
    assert.match(requests, /DELETE \/api\/session\/ses_fixture\/form\/last /)
    assert.doesNotMatch(requests, /always|interrupt/)
  }
)

nativeFixtureTest(
  'OpenCode answers native question forms and cancels skipped, external, unsatisfiable or rejected forms',
  async (t) => {
    const { input, read } = await fake(t)
    input.env.TEST_QUESTIONS = '1'
    const questions = []
    const replies = [['Video'], ['Video', 'Slides'], ['Video', 'Slides'], ['Video'], null]
    await runOpenCode({
      ...input,
      ask: async (q) => {
        questions.push(q)
        return replies[questions.length - 1]
      }
    })
    assert.equal(questions.length, 5)
    assert.deepEqual(questions[0], {
      title: 'Media',
      prompt: 'Export?',
      choices: [{ label: 'Video', description: 'MP4' }],
      multiple: false,
      custom: false
    })
    assert.equal(questions[1].multiple, true)
    assert.equal(questions[1].custom, undefined)
    const requests = await read('requests')
    assert.match(
      requests,
      /POST \/api\/session\/ses_fixture\/form\/choose\/reply {"answer":{"q0":"video","q1":\["video","Slides"\]}}/
    )
    assert.doesNotMatch(requests, /unrelated/)
    for (const form of ['external', 'invalid', 'impossible', 'limited', 'rejected', 'skipped'])
      assert.match(requests, new RegExp('DELETE /api/session/ses_fixture/form/' + form + ' '), form)
    assert.match(requests, /POST \/api\/session\/ses_fixture\/form\/rejected\/reply/)
    assert.match(requests, /permission\/expired\/reply/)
  }
)

nativeFixtureTest(
  'OpenCode denies noninteractive requests and stops a turn awaiting approval',
  async (t) => {
    const { input, read } = await fake(t)
    await runOpenCode({ ...input, approve: undefined })
    assert.doesNotMatch(await read('requests'), /once|always/)
    const controller = new AbortController()
    await assert.rejects(
      runOpenCode({
        ...input,
        signal: controller.signal,
        approve: () => {
          controller.abort()
          return true
        }
      }),
      { name: 'AbortError' }
    )
    assert.match(await read('requests'), /POST \/api\/session\/ses_fixture\/interrupt/)
    assert.doesNotMatch(await read('requests'), /once|always/)
  }
)

nativeFixtureTest(
  'OpenCode stops on provider errors without copying private provider responses into chat',
  async (t) => {
    const { input } = await fake(t)
    input.env.TEST_ERROR = 'true'
    await assert.rejects(
      runOpenCode(input),
      (error) => error.message.includes('ProviderAuthError') && !error.message.includes('confidential')
    )
    delete input.env.TEST_ERROR
    input.env.TEST_INTERRUPTED = '1'
    await assert.rejects(runOpenCode(input), /OpenCode stopped this turn/)
    await assert.rejects(runOpenCode({ ...input, model: 'noprovider' }), /provider\/model/)
    await assert.rejects(
      runOpenCode({ ...input, sessionId: 'missing' }),
      (error) => /HTTP 404 SessionNotFoundError/.test(error.message) && !/\bx\b/.test(error.message)
    )
  }
)

nativeFixtureTest(
  'OpenCode projects only public selector fields for available chat models after providers load',
  async (t) => {
    const { input, read } = await fake(t)
    input.env.TEST_SLOW_MODELS = '1'
    const models = await openCodeModels(input)
    assert.deepEqual(models, [
      { id: 'fixture/test', name: 'Local', efforts: ['low', 'custom'], default: true },
      { id: 'fixture/nested/model', name: 'Custom model', efforts: [] },
      { id: 'other/flash', name: 'Flash', efforts: ['max'], defaultEffort: 'max' },
      { id: 'other/flash-fast', name: 'Flash Fast', efforts: [] }
    ])
    assert.doesNotMatch(JSON.stringify(models), /sensitive/)
    assert.equal(JSON.parse(await read('config')).mcp.storybench.enabled, false)
    assert.doesNotMatch(await read('requests'), /session/)
  }
)

nativeFixtureTest('OpenCode 1.x and non-API replies ask the user to update', async (t) => {
  const { input } = await fake(t)
  input.env.TEST_OLD = '1'
  await assert.rejects(
    openCodeModels(input),
    (error) => error.expose && /Update OpenCode to 2/.test(error.message)
  )
  await assert.rejects(runOpenCode(input), /Update OpenCode to 2/)
  delete input.env.TEST_OLD
  input.env.TEST_HTML = '1'
  await assert.rejects(openCodeModels(input), /Update OpenCode to 2/)
})

nativeFixtureTest(
  'OpenCode sets the model and variant per turn, and omits the variant to restore native defaults',
  async (t) => {
    const { input, read } = await fake(t)
    const sessionId = 'ses_fixture'
    await runOpenCode({ ...input, effort: 'custom' })
    await runOpenCode({ ...input, sessionId, model: 'fixture/nested/model', effort: 'low' })
    await runOpenCode({ ...input, sessionId, model: 'fixture/nested/model' })
    await runOpenCode({ ...input, sessionId, model: undefined })
    const rows = (await read('requests'))
      .split('\n')
      .filter((line) => / \/api\/session(\/ses_fixture\/model)? /.test(line) && line.startsWith('POST'))
      .map((line) => JSON.parse(line.slice(line.indexOf('{'))).model)
    assert.deepEqual(rows, [
      { providerID: 'fixture', id: 'test', variant: 'custom' },
      { providerID: 'fixture', id: 'nested/model', variant: 'low' },
      { providerID: 'fixture', id: 'nested/model' }
    ])
  }
)

nativeFixtureTest('OpenCode adds launch rules in the format of the user configuration', async (t) => {
  const { input, read, output } = await fake(t)
  input.mcp.env.STORYBENCH_CHAT_MODE = 'project'
  input.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
    permissions: [
      { action: 'subagent', resource: '*', effect: 'allow' },
      { action: '*', resource: '*', effect: 'allow' }
    ],
    mcp: { servers: { storybench: { type: 'local', command: ['old'], disabled: true } } }
  })
  await runOpenCode({ ...input, ask: async () => null })
  const config = JSON.parse(await read('config'))
  assert.equal(config.permission, undefined)
  assert.deepEqual(config.permissions.slice(0, 1), [{ action: '*', resource: '*', effect: 'allow' }])
  const denied = config.permissions.slice(1).map((rule) => rule.effect === 'deny' && rule.action)
  for (const action of ['subagent', 'automation_*', 'shell', 'edit', 'opencode_*'])
    assert(denied.includes(action), action)
  assert(!denied.includes('question') && !denied.includes('bash'))
  assert.equal(config.mcp.servers.storybench.disabled, false)
  assert.deepEqual(config.mcp.servers.storybench.command, [input.mcp.command, ...input.mcp.args])
  assert.equal(output.text.join(''), 'Review complete')
})

nativeFixtureTest('OpenCode treats an MCP timeout as format neutral', async (t) => {
  const { input, read } = await fake(t)
  input.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
    permissions: [{ action: '*', resource: '*', effect: 'allow' }],
    mcp: { timeout: 30000 }
  })
  await runOpenCode({ ...input, ask: async () => null })
  const config = JSON.parse(await read('config'))
  assert.equal(config.mcp.timeout, 30000)
  assert.equal(config.mcp.storybench, undefined)
  assert.deepEqual(config.mcp.servers.storybench.command, [input.mcp.command, ...input.mcp.args])
})

nativeFixtureTest('OpenCode retracts the partial text of a failed and retried step', async (t) => {
  const { input, output } = await fake(t)
  input.env.TEST_RETRY = '1'
  let reply = ''
  const statuses = []
  await runOpenCode({
    ...input,
    onText: (delta) => (reply += delta),
    onDiscard: (count) => (reply = reply.slice(0, -count)),
    onStatus: (status) => statuses.push(status)
  })
  assert.equal(reply, 'Full answer')
  assert(statuses.includes('OpenCode is retrying'))
  // A caller that cannot retract text gets a visible break instead.
  await runOpenCode(input)
  assert.equal(output.text.join(''), 'Partial \n\nFull answer')
})

nativeFixtureTest('OpenCode resends launch rules on every resumed turn', async (t) => {
  const { input, read } = await fake(t)
  input.mcp.env.STORYBENCH_CHAT_MODE = 'project'
  await runOpenCode({ ...input, sessionId: 'ses_fixture', ask: async () => null })
  const patch = /PATCH \/api\/session\/ses_fixture ({.*})/.exec(await read('requests'))
  const actions = JSON.parse(patch[1]).permissions.map((rule) => rule.effect === 'deny' && rule.action)
  for (const action of ['subagent', 'automation_*', 'shell', 'edit', 'opencode_*'])
    assert(actions.includes(action), action)
  assert(!actions.includes('question') && !actions.includes('bash'))
})

nativeFixtureTest('OpenCode finishes on idle without execution events after the prompt', async (t) => {
  const { input, output } = await fake(t)
  input.env.TEST_IDLE = 'succeeded'
  await runOpenCode({ ...input, sessionId: 'ses_fixture' })
  assert.equal(output.text.join(''), 'Review complete')
  input.env.TEST_IDLE = 'failed'
  await assert.rejects(runOpenCode({ ...input, sessionId: 'ses_fixture' }), /could not complete/)
})

nativeFixtureTest('OpenCode reports transport failures and interrupts a rejected prompt', async (t) => {
  const { input, read } = await fake(t)
  input.env.TEST_EARLY_END = '1'
  await assert.rejects(runOpenCode(input), /disconnected before the turn finished/)
  delete input.env.TEST_EARLY_END
  input.env.TEST_PROMPT_FAIL = '1'
  await assert.rejects(
    runOpenCode(input),
    (error) => /HTTP 409 ConflictError/.test(error.message) && !/confidential/.test(error.message)
  )
  assert.match(await read('requests'), /POST \/api\/session\/ses_fixture\/interrupt/)
  delete input.env.TEST_PROMPT_FAIL
  input.env.TEST_EXIT = '1'
  await assert.rejects(runOpenCode(input), /OpenCode stopped unexpectedly/)
})

nativeFixtureTest('OpenCode rejects a resumed session from another folder', async (t) => {
  const { input, read } = await fake(t)
  await assert.rejects(
    runOpenCode({ ...input, sessionId: 'ses_elsewhere' }),
    (error) => /different project/.test(error.message) && !error.message.includes(input.cwd)
  )
  assert.doesNotMatch(await read('requests'), /prompt|PATCH/)
})

nativeFixtureTest('OpenCode accepts a settled catalog when no model update arrives', async (t) => {
  const { input } = await fake(t)
  input.env.TEST_NO_UPDATE = '1'
  input.env.TEST_SLOW_MODELS = '1'
  const models = await openCodeModels(input)
  assert.equal(models.length, 4)
  // The client's own deadline reads as a timeout, not as an empty catalog.
  await assert.rejects(
    openCodeModels({ ...input, signal: AbortSignal.timeout(400) }),
    (error) => error.expose && /took too long to list models/.test(error.message)
  )
})

nativeFixtureTest('OpenCode confirms a steered message, even when the run was ending', async (t) => {
  for (const mode of ['during', 'late', 'refused']) {
    const { input, output, read } = await fake(t)
    input.env.TEST_STEER = mode
    let steer, sent
    await runOpenCode({
      ...input,
      onSteerable(send) {
        steer = send
        sent = send('Use the short cut', 'local-id')
      }
    })
    assert.equal(await sent, mode !== 'refused')
    const text = output.text.join('')
    if (mode === 'refused') assert.doesNotMatch(text, /Changed/)
    else assert.match(text, /^Working\. [\s\S]*Changed\.$/)
    assert.match(await read('requests'), /{"text":"Use the short cut","delivery":"steer"}/)
    assert.equal(await steer('Too late', 'other'), false)
  }
})
