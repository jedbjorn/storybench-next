// The fixtures are external executables. Carry only the provider protocol and
// launch metadata over a private Unix socket to the frozen test's callbacks.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:net'
import { createServer as httpServer } from 'node:http'
import { createInterface } from 'node:readline'
import { join } from 'node:path'
import { existsSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'

export function mcpConfig(root) {
  return { command: process.env.PARITY_BIN, args: ['mcp', '--root', root] }
}

function failure(error) {
  console.error('Provider fixture error', error)
  process.exitCode = 1
}

export async function fixtures(options, extra, env, command, prefix) {
  assert.deepEqual(prefix, [])
  assert.deepEqual(extra, {})
  assert.equal(env.PARITY_ENGINE, 'native')
  if (env.PARITY_SUITE === 'workers') assert.equal(options.workerQuietMs, 1800)
  const leads = command === env.PARITY_STOCK
  const suite = leads ? 'leads' : env.PARITY_SUITE
  const tools = mkdtempSync(join(env.PARITY_DIR, 'clients-'))
  env.PATH = tools + ':' + env.PATH
  // The legacy callback disables online price downloads. Use an empty, fresh
  // local price cache so the native rate book also uses only bundled prices.
  const state = join(options.home, '.local/state/storybench-next')
  mkdirSync(state, { recursive: true })
  writeFileSync(join(state, 'rates.json'), JSON.stringify({ attempted: Date.now() }))
  const usage = await options.readQuota?.({ id: 'claude' })
  writeFileSync(join(options.home, 'offline-usage.json'), JSON.stringify(usage ?? {}))

  const socketPath = join(tools, 'io')
  const providers = ['codex', 'claude', 'opencode'].filter((id) =>
    existsSync(join(options.env.PATH, id))
  )
  const counters = { calls: 0, threads: 0 }
  const sockets = new Set()
  const server = createServer((socket) => {
    sockets.add(socket)
    const controller = new AbortController()
    const { signal } = controller
    socket.on('close', () => {
      controller.abort()
      sockets.delete(socket)
    })
    socket.on('error', (error) => {
      if (error.code !== 'ECONNRESET') failure(error)
    })
    const send = (frame) => socket.write(JSON.stringify(frame) + '\n')
    let handle
    createInterface({ input: socket }).on('line', async (line) => {
      try {
        const input = JSON.parse(line)
        if (handle) return await handle(input)
        const { id, args, cwd } = input
        assert(providers.includes(id))
        const executable = join(tools, id)
        const ctx = {
          ...input,
          socket,
          send,
          signal,
          counters,
          suite,
          quota: () => options.readQuota?.({ id }) ?? {},
          models: (onSignInRequired) => options.listModels({ executable, onSignInRequired }),
          async run(params) {
            if (!params.compact) {
              assert.equal(params.mcp.command, command)
              assert.deepEqual(params.mcp.args.slice(0, 3), [
                'mcp',
                '--root',
                join(options.home, 'Library')
              ])
              assert(params.mcp.args.includes('--project'))
              counters.calls++
            }
            console.log(
              'CLI',
              id,
              params.compact ? 'compact' : params.model,
              params.effort ?? '',
              params.sessionId ? 'resume' : 'new'
            )
            return options.runAgent({ executable, cwd, signal, ...params })
          }
        }
        if (id === 'codex') {
          assert(args.includes('app-server') && args.includes('--stdio'))
          handle = codex(ctx)
        } else if (id === 'claude') {
          assert(args.includes('stream-json') && args.includes('--strict-mcp-config'))
          handle = claude(ctx)
        } else {
          assert.deepEqual(args, ['serve', '--hostname=127.0.0.1', '--port=0'])
          await openCode(ctx)
        }
      } catch (error) {
        if (signal.aborted && error.name === 'AbortError') return
        failure(error)
        socket.destroy()
      }
    })
  })
  server.listen(socketPath)
  await once(server, 'listening')
  const script = join(tools, 'fixture.cjs')
  writeFileSync(
    script,
    [
      '#!' + process.execPath,
      "const id = require('node:path').basename(process.argv[1])",
      'const args = process.argv.slice(2)',
      'const env = process.env',
      "if (args.includes('--version')) { console.log(id + ' 2.1.12'); process.exit() }",
      "if (args.includes('--help')) process.exit()",
      "const socket = require('node:net').connect(" + JSON.stringify(socketPath) + ')',
      'const launch = { id, args, cwd: process.cwd() }',
      "if (id === 'opencode') {",
      '  launch.config = JSON.parse(env.OPENCODE_CONFIG_CONTENT)',
      '  launch.password = env.OPENCODE_SERVER_PASSWORD',
      '}',
      "socket.write(JSON.stringify(launch) + '\\n')",
      "if (id !== 'opencode') process.stdin.pipe(socket, { end: false })",
      'socket.pipe(process.stdout)',
      "socket.on('close', () => process.exit())",
      'const parent = process.ppid',
      'setInterval(() => { if (parent !== process.ppid) process.exit() }, 200).unref()'
    ].join('\n'),
    { mode: 0o700 }
  )
  for (const id of providers) symlinkSync(script, join(tools, id))
  return () => {
    server.close()
    for (const socket of sockets) socket.destroy()
  }
}

function codex(ctx) {
  const { send, suite, counters, cwd } = ctx
  const turnId = randomUUID()
  let threadId, sessionId, mcp, catalog
  const note = (method, params, id) => send({ method, params: { threadId, turnId, ...params }, id })
  const pending = new Map()
  async function approve({ title, detail }) {
    const id = randomUUID()
    const response = Promise.withResolvers()
    pending.set(id, response)
    note(
      'item/commandExecution/requestApproval',
      {
        command: detail,
        reason: title,
        fixtureTitle: title
      },
      id
    )
    return (await response.promise).decision === 'accept'
  }
  function tokens({ input, output, cachedInput, total }) {
    const counts = {
      inputTokens: input,
      outputTokens: output,
      cachedInputTokens: cachedInput,
      totalTokens: total
    }
    note('thread/tokenUsage/updated', { tokenUsage: { last: counts, total: counts } })
  }
  function complete(status = 'completed', extra) {
    note('turn/completed', { turn: { id: turnId, status, ...extra } })
  }
  // app-server assigns the session before seeing the prompt. Validate every
  // ID supplied later by the frozen callback, and take resumes from the wire.
  function fresh() {
    counters.threads++
    if (suite === 'quota') return 'fake-session'
    if (suite === 'leads') return 'lead-' + (counters.calls + 1)
    if (suite === 'chat') return counters.threads === 2 ? 'fixture-compaction' : 'fixture-codex'
    return randomUUID()
  }
  return async ({ method, params: p, id, result }) => {
    const reply = (result) => send({ id, result })
    switch (method) {
      case undefined:
        assert(pending.has(id))
        pending.get(id).resolve(result)
        pending.delete(id)
        return
      case 'initialize':
        return reply({ userAgent: 'offline' })
      case 'initialized':
        return
      case 'account/rateLimits/read':
        return reply(await ctx.quota())
      case 'account/read': {
        let signedOut = false
        catalog = await ctx.models(() => {
          signedOut = true
        })
        return reply({ requiresOpenaiAuth: signedOut, account: null })
      }
      case 'config/read':
        return reply({ config: { sandbox_mode: null } })
      case 'configRequirements/read':
        return reply({ requirements: null })
      case 'model/list': {
        const models = catalog ?? (await ctx.models(() => {}))
        return reply({
          nextCursor: null,
          data: models.map((m) => ({
            model: m.id,
            displayName: m.name,
            isDefault: m.default,
            supportedReasoningEfforts: m.efforts,
            defaultReasoningEffort: m.defaultEffort
          }))
        })
      }
      case 'thread/resume':
      case 'thread/start':
        assert.equal(p.cwd, cwd)
        if (method === 'thread/resume') assert(p.threadId)
        else assert.equal(p.threadId, undefined)
        sessionId = p.threadId
        threadId = sessionId ?? fresh()
        mcp = p.config.mcp_servers.storybench
        return reply({ thread: { id: threadId } })
      case 'thread/compact/start': {
        assert.equal(p.threadId, sessionId)
        assert.equal(mcp, undefined)
        reply({})
        note('turn/started', { turn: { id: turnId } })
        const result = await ctx.run({ compact: true, sessionId })
        note('item/completed', { item: { id: 'summary', type: 'contextCompaction' } })
        return complete('completed', { fixtureAfter: result.after })
      }
      case 'turn/start':
        assert.equal(p.threadId, threadId)
        assert.equal(p.cwd, cwd)
        reply({ turn: { id: turnId } })
        await ctx.run({
          prompt: p.input[0].text,
          sessionId,
          model: p.model,
          effort: p.effort ?? '',
          mcp,
          approve,
          onSession: (value) => assert.equal(value, threadId),
          onText: (delta) => note('item/agentMessage/delta', { itemId: 'message', delta }),
          onContext: (count) => tokens({ input: count, output: 0, total: count }),
          onUsage: tokens
        })
        return complete()
      case 'turn/interrupt':
        assert.equal(p.threadId, threadId)
        assert.equal(p.turnId, turnId)
        reply({})
        return complete('interrupted')
      default:
        assert.fail('Unexpected Codex method ' + method)
    }
  }
}

function claude({ args, models, run, send, socket }) {
  const option = (key) => (args.includes(key) ? args[args.indexOf(key) + 1] : undefined)
  return async (frame) => {
    if (frame.type === 'control_request') {
      assert.equal(frame.request.subtype, 'initialize')
      const items = (await models()).map((m) => ({
        value: m.id,
        displayName: m.name,
        supportedEffortLevels: m.efforts,
        defaultEffort: m.defaultEffort,
        isDefault: m.default
      }))
      send({
        type: 'control_response',
        response: {
          request_id: frame.request_id,
          subtype: 'success',
          response: { models: items }
        }
      })
      return socket.end()
    }
    assert.equal(frame.type, 'user')
    const sessionId = option('--resume')
    assert.equal(frame.session_id, sessionId ?? '')
    let session = sessionId ?? randomUUID(),
      usage,
      result = ''
    await run({
      prompt: frame.message.content,
      model: option('--model'),
      effort: option('--effort') ?? '',
      mcp: JSON.parse(option('--mcp-config')).mcpServers.storybench,
      sessionId,
      onSession(value) {
        session = value
        send({ type: 'system', subtype: 'init', session_id: session, model: option('--model') })
      },
      onText(text) {
        result += text
        send({
          type: 'stream_event',
          event: { type: 'content_block_delta', delta: { type: 'text_delta', text } }
        })
      },
      onUsage(used) {
        usage = {
          input_tokens: used.uncachedInput,
          cache_read_input_tokens: used.cachedInput,
          cache_creation_input_tokens: 0,
          output_tokens: used.output
        }
      }
    })
    send({ type: 'result', subtype: 'success', session_id: session, result, usage })
    socket.end()
  }
}

// Same loopback protocol as test/client-parity/fake-client.cjs, with the
// catalog and events supplied by the actual browser test callbacks.
async function openCode({ password, socket, config, models, cwd, run, counters, suite }) {
  assert(password)
  const auth = 'Basic ' + Buffer.from('opencode:' + password).toString('base64')
  const entries = await models()
  const catalog = entries.map((m) => {
    const [providerID, id] = m.id.split('/')
    return {
      id,
      providerID,
      name: m.name ?? m.id,
      type: 'chat',
      enabled: true,
      variants: m.efforts?.map((id) => ({ id })) ?? []
    }
  })
  const location = { directory: cwd }
  const id = suite === 'leads' ? 'lead-' + (counters.calls + 1) : 'ses_fixture'
  const base = '/api/session/' + id
  let stream, choice
  const send = (type, data) => {
    const event = { type, id: randomUUID(), data: { sessionID: id, ...data } }
    stream.write('data: ' + JSON.stringify(event) + '\n\n')
  }
  const server = httpServer(async (req, res) => {
    try {
      assert(req.headers.authorization === auth, 'Unexpected OpenCode authorization')
      const url = new URL(req.url, 'http://127.0.0.1')
      const path = url.pathname
      let raw = ''
      req.setEncoding('utf8')
      for await (const chunk of req) raw += chunk
      const body = raw && JSON.parse(raw)
      const reply = (data) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ location, data }))
      }
      if (path === '/api/event') {
        stream = res
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        send('server.connected')
        return send('model.updated')
      }
      if (path === '/api/model' || path === '/api/model/default') {
        assert.equal(url.searchParams.get('location[directory]'), cwd)
        return reply(
          path.endsWith('default') ? (catalog[entries.findIndex((m) => m.default)] ?? null) : catalog
        )
      }
      if (path === '/api/session' && req.method === 'POST') {
        assert.deepEqual(body.location, location)
        choice = body.model
        return reply({ id, location })
      }
      if (path === base + '/interrupt') {
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ interrupted: true }))
      }
      assert.equal(path, base + '/prompt')
      assert.equal(req.method, 'POST')
      reply({ id: 'msg_user', sessionID: id })
      send('session.execution.started')
      send('session.inbox.delivered', { inboxID: 'msg_user' })
      const assistantMessageID = 'msg_first'
      send('session.step.started', { assistantMessageID, model: choice })
      const launch = (config.mcp.servers ?? config.mcp).storybench
      const [command, ...args] = launch.command
      await run({
        model: choice.providerID + '/' + choice.id,
        effort: choice.variant ?? '',
        prompt: body.text,
        mcp: { command, args, env: launch.environment },
        onSession: (value) => assert.equal(value, id),
        onText: (delta) => send('session.text.delta', { assistantMessageID, ordinal: 0, delta }),
        onStatus: (status) => send('fixture.status', { status }),
        onUsage: (u) =>
          send('session.step.ended', {
            assistantMessageID,
            tokens: {
              input: u.uncachedInput ?? u.input,
              output: u.output,
              reasoning: 0,
              cache: { read: u.cachedInput ?? 0, write: 0 }
            }
          })
      })
      send('session.execution.succeeded')
      send('session.idle')
    } catch (error) {
      if (!(socket.destroyed && error.name === 'AbortError')) failure(error)
      res.destroy()
    }
  })
  socket.on('close', () => {
    server.close()
    server.closeAllConnections()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  socket.write('server listening on http://127.0.0.1:' + server.address().port + '\n')
}
