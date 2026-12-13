import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, dirname } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { openCodeModels, runOpenCode } from '../lib/chat-opencode.js'

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'storybench-open code-'))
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
      const tool = 'storybench_workspace_overview'
      const ask = calls.length === 1
      const content = ask
        ? [
            {
              tool_calls: [
                { index: 0, id: 'call_1', type: 'function', function: { name: tool, arguments: '{}' } }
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
                  finish_reason: Object.keys(delta).length ? null : ask ? 'tool_calls' : 'stop'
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
    const config = {
      model: 'fixture/test',
      small_model: 'fixture/test',
      provider: {
        fixture: {
          npm: '@ai-sdk/openai-compatible',
          name: 'Fixture',
          options: { baseURL: 'http://127.0.0.1:' + llm.address().port + '/v1', apiKey: 'fixture' },
          models: {
            test: { name: 'Fixture', reasoning: true, variants: { quick: { reasoningEffort: 'low' } } },
            second: {
              name: 'Second',
              reasoning: true,
              variants: { thorough: { reasoningEffort: 'high' }, excluded: { disabled: true } }
            }
          }
        }
      },
      enabled_providers: ['fixture'],
      share: 'disabled',
      autoupdate: false,
      snapshot: false,
      permission: { 'storybench_*': 'ask' }
    }
    input.executable = process.env.STORYBENCH_TEST_OPENCODE
    Object.assign(input.env, {
      OPENCODE_DISABLE_MODELS_FETCH: '1',
      OPENCODE_DISABLE_DEFAULT_PLUGINS: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config)
    })
    const models = await openCodeModels(input)
    assert.equal(calls.length, 0)
    assert.equal(models.find((m) => m.default)?.id, 'fixture/test')
    const second = models.find((m) => m.id === 'fixture/second')
    assert(second.efforts.includes('thorough'))
    assert(!second.efforts.includes('excluded'))
    await runOpenCode({ ...input, effort: 'quick' })
    assert.equal(calls[0].reasoning_effort, 'low')
    assert(calls[0].tools.some((t) => t.function.name === 'storybench_workspace_overview'))
    assert.match(output.asks[0]?.title ?? '', /storybench_workspace_overview/)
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
  const info = { sessionID, id: 'msg_reply', role: 'assistant' }
  const part = { sessionID, id: 'prt_reply', messageID: info.id, type: 'text' }
  writeFileSync('config', env.OPENCODE_CONFIG_CONTENT)
  let stream, pending
  function send(type, properties) {
    stream.write(
      'data: ' + JSON.stringify({ type, properties: { sessionID, ...properties } }) + '\r\n\r\n'
    )
  }
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (
      !env.OPENCODE_SERVER_PASSWORD ||
      req.headers.authorization !== credentials ||
      url.searchParams.get('directory') !== env.PWD ||
      !process.argv.includes('--hostname=127.0.0.1')
    ) {
      res.writeHead(401)
      res.end()
      return
    }
    const path = url.pathname
    let body = ''
    for await (const c of req) body += c
    appendFileSync('requests', path + ' ' + body + '\n')
    const reply = (obj) => res.end(JSON.stringify(obj))
    if (path === '/provider')
      return reply({
        all: [
          { id: 'offline', models: { hidden: { name: 'Hidden' } } },
          {
            id: 'fixture',
            key: 'sensitive',
            options: { apiKey: 'sensitive' },
            models: {
              test: {
                name: 'Local',
                status: 'active',
                headers: { token: 'sensitive' },
                variants: { low: {}, custom: { x: 'sensitive' }, inactive: { disabled: true } }
              },
              'nested/model': { name: 'Custom model' },
              retired: { status: 'deprecated' }
            }
          }
        ],
        connected: ['fixture'],
        default: { fixture: 'nested/model' }
      })
    if (path === '/config')
      return reply({
        model: 'fixture/nested/model',
        default_agent: 'editor',
        agent: { editor: { model: 'fixture/test', variant: 'custom' } }
      })
    if (path === '/session' || path === '/session/' + sessionID)
      return reply({ id: sessionID, directory: env.PWD })
    if (path === '/event') {
      stream = res
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      return res.write(': connected\n\n')
    }
    if (path.endsWith('/message')) {
      pending = res
      send('message.updated', { info: { ...info, role: 'user', id: 'msg_user' } })
      send('message.part.updated', { part: { ...part, messageID: 'msg_user', text: 'User prompt' } })
      send('message.updated', { info })
      send('message.part.updated', {
        part: { ...part, id: 'hidden', type: 'reasoning', text: 'Private reasoning' }
      })
      send('message.part.updated', { part: { ...part, text: '' } })
      send('message.part.delta', { messageID: info.id, partID: part.id, field: 'text', delta: 'Review' })
      send('message.part.delta', {
        messageID: info.id,
        partID: part.id,
        field: 'text',
        delta: 'Unrelated',
        sessionID: 'other'
      })
      if (env.TEST_ERROR)
        return send('session.error', {
          error: { name: 'ProviderAuthError', data: { message: 'confidential' } }
        })
      send('permission.asked', {
        permission: 'bash',
        id: 'one',
        patterns: ['ls'],
        metadata: { description: 'List drafts' }
      })
      send('permission.asked', { permission: 'bash', id: 'one', patterns: ['ls'] })
      send('permission.v2.asked', { action: 'write', id: 'two', resources: ['demo'] })
      send('permission.asked', { permission: 'edit', id: 'large', patterns: ['x'.repeat(24001)] })
      send('question.asked', { questions: [], id: 'question' })
      return
    }
    if (path === '/question/question/reject') {
      send('session.idle', {})
      pending.end(JSON.stringify({ info, parts: [{ ...part, text: 'Review complete' }] }))
    }
    reply(true)
  })
  server.listen(0, '127.0.0.1', () =>
    console.log('opencode server listening on http://127.0.0.1:' + server.address().port)
  )
}

async function fake(t) {
  const { input, output, home } = await fixture(t)
  input.executable = join(home, 'opencode')
  await writeFile(input.executable, '#!/usr/bin/env node\n(' + fakeServer.toString() + ')()\n', {
    mode: 0o700
  })
  input.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
    permission: { bash: 'ask' },
    mcp: { other: { enabled: false }, storybench: { enabled: false } }
  })
  const read = (file) => readFile(join(input.cwd, file), 'utf8')
  return { input, output, read }
}

test('OpenCode streams only visible assistant text and offers one-time decisions without changing defaults', async (t) => {
  const { input, output, read } = await fake(t)
  await runOpenCode({
    ...input,
    approve: async (request) => {
      output.asks.push(request)
      return output.asks.length === 1
    }
  })
  const config = JSON.parse(await read('config'))
  assert.deepEqual(config.permission, { bash: 'ask' })
  assert.deepEqual(config.mcp.other, { enabled: false })
  assert.deepEqual(config.mcp.storybench, {
    type: 'local',
    enabled: true,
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
  assert.match(requests, /permission\/one\/reply {"reply":"once"}/)
  assert.match(requests, /api\/session\/ses_fixture\/permission\/two\/reply {"reply":"reject"}/)
  assert.match(requests, /permission\/large\/reply {"reply":"reject"}/)
  assert.doesNotMatch(requests, /always/)
})

test('OpenCode denies noninteractive requests and stops a turn awaiting approval', async (t) => {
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
  assert.match(await read('requests'), /ses_fixture\/abort/)
  assert.doesNotMatch(await read('requests'), /once|always/)
})

test('OpenCode stops on provider errors without copying private provider responses into chat', async (t) => {
  const { input } = await fake(t)
  input.env.TEST_ERROR = 'true'
  await assert.rejects(
    runOpenCode(input),
    (error) => error.message.includes('ProviderAuthError') && !error.message.includes('confidential')
  )
  await assert.rejects(runOpenCode({ ...input, model: 'noprovider' }), /provider\/model/)
})

test('OpenCode projects only public selector fields for connected models and preserves native variant keys', async (t) => {
  const { input, read } = await fake(t)
  assert.deepEqual(await openCodeModels(input), [
    {
      id: 'fixture/test',
      name: 'Local',
      efforts: ['low', 'custom'],
      default: true,
      defaultEffort: 'custom'
    },
    { id: 'fixture/nested/model', name: 'Custom model', efforts: [] }
  ])
  assert.equal(JSON.parse(await read('config')).mcp.storybench.enabled, false)
  assert.doesNotMatch(await read('requests'), /session/)
})

test('OpenCode sends per-turn model and variant, and omits the variant to restore native defaults', async (t) => {
  const { input, read } = await fake(t)
  const sessionId = 'ses_fixture'
  await runOpenCode({ ...input, effort: 'custom' })
  await runOpenCode({ ...input, sessionId, model: 'fixture/nested/model', effort: 'low' })
  await runOpenCode({ ...input, sessionId, model: 'fixture/nested/model' })
  const rows = (await read('requests'))
    .split('\n')
    .filter((line) => line.startsWith('/session/ses_fixture/message '))
    .map((line) => JSON.parse(line.slice(line.indexOf(' ') + 1)))
  assert.deepEqual(
    rows.map((m) => [m.model.modelID, m.variant]),
    [
      ['test', 'custom'],
      ['nested/model', 'low'],
      ['nested/model', undefined]
    ]
  )
})
