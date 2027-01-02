// External CLI fixtures only. No HTTP interception. Forward app-server stdio
// to the original browser test's model and turn callbacks in this process.
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import assert from 'node:assert/strict'
import { createServer } from 'node:net'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { existsSync, mkdirSync, writeFileSync, realpathSync } from 'node:fs'

function codex(socket, options, command, prefix) {
  const controller = new AbortController()
  socket.on('close', () => controller.abort())
  const turnId = randomUUID()
  let threadId,
    mcp,
    steer,
    listing = false
  const responses = new Map()
  const send = (data) => socket.write(JSON.stringify(data) + '\n')
  const note = (method, data, id) => send({ method, id, params: { threadId, turnId, ...data } })
  function request(method, data) {
    const id = randomUUID()
    const result = Promise.withResolvers()
    responses.set(id, result)
    note(method, data, id)
    return result.promise
  }
  async function ask({ title, prompt, choices, multiple }) {
    if (multiple) {
      // The app-server question method only supports one answer. A real sidebar
      // provider can use the Storybench MCP for multiple selections.
      const client = new Client({ name: 'fixture', version: '1' })
      try {
        await client.connect(new StdioClientTransport(mcp))
        const projectId = mcp.args[mcp.args.indexOf('--project') + 1]
        const result = await client.callTool({
          name: 'ask_creator',
          arguments: { projectId, title, prompt, choices, multiple }
        })
        assert(!result.isError, result.content[0].text)
        return JSON.parse(result.content[0].text).answers
      } finally {
        await client.close()
      }
    }
    const result = await request('item/tool/requestUserInput', {
      questions: [{ id: 'q', header: title, question: prompt, options: choices }]
    })
    if (controller.signal.aborted) return null
    const answers = result.answers.q.answers
    return answers[0]?.startsWith('No user answer or approval was provided.') ? null : answers
  }
  async function approve({ title, detail }) {
    const result = await request('item/commandExecution/requestApproval', {
      command: detail,
      reason: title
    })
    return result.decision === 'accept'
  }
  async function handle({ method, id, result, params: p }) {
    const reply = (result) => send({ id, result })
    switch (method) {
      case undefined:
        assert(responses.has(id))
        responses.get(id).resolve(result)
        responses.delete(id)
        return
      case 'initialize':
        return reply({ userAgent: 'offline-test' })
      case 'initialized':
        return
      case 'account/read':
        listing = true
        return reply({ requiresOpenaiAuth: false, account: null })
      case 'account/rateLimits/read':
        return reply((await options.readQuota?.({ id: 'codex' })) ?? {})
      case 'config/read':
        return reply({ config: { sandbox_mode: null } })
      case 'configRequirements/read':
        return reply({ requirements: null })
      case 'model/list': {
        const models = await options.listModels({ executable: join(process.env.PATH, 'codex') })
        // Admin's empty picker uses the provider default. A resumed app-server turn
        // also requests its resolved private alias, independently of discovery.
        if (!listing && !models.length && ['admin', 'questions'].includes(process.env.PARITY_SUITE))
          models.push({ id: 'local-default', default: true })
        return reply({
          data: models.map((m) => ({
            model: m.id,
            displayName: m.name,
            isDefault: m.default,
            supportedReasoningEfforts: m.efforts ?? []
          })),
          nextCursor: null
        })
      }
      case 'thread/resume':
      case 'thread/start':
        threadId =
          p.threadId ??
          { arcs: 'arcs-browser', steer: 'session' }[process.env.PARITY_SUITE] ??
          randomUUID()
        mcp = p.config.mcp_servers.storybench
        // Never allow a browser callback to silently connect to the JS MCP in a native run.
        assert.equal(realpathSync(mcp.command), realpathSync(command))
        assert.deepEqual(mcp.args.slice(0, prefix.length + 1), [...prefix, 'mcp'])
        return reply({ thread: { id: threadId } })
      case 'turn/start':
        assert.equal(p.threadId, threadId)
        reply({ turn: { id: turnId } })
        await options.runAgent({
          prompt: p.input[0].text,
          model: p.model,
          effort: p.effort,
          cwd: p.cwd,
          mcp,
          ask,
          approve,
          signal: controller.signal,
          onSession: (id) => assert.equal(id, threadId),
          onSteerable: (callback) => {
            steer = callback
          },
          onText: (delta) => note('item/agentMessage/delta', { itemId: 'msg', delta })
        })
        return note('turn/completed', { turn: { id: turnId, status: 'completed' } })
      case 'turn/steer':
        assert.equal(p.expectedTurnId, turnId)
        assert(await steer(p.input[0].text))
        reply({ turnId })
        return note('item/started', {
          item: { type: 'userMessage', clientId: p.clientUserMessageId, content: p.input }
        })
      case 'turn/interrupt':
        controller.abort()
        for (const pending of responses.values()) pending.resolve({ answers: { q: { answers: [] } } })
        reply({})
        return note('turn/completed', { turn: { id: turnId, status: 'interrupted' } })
      default:
        throw Error('Unhandled fixture request ' + method)
    }
  }
  createInterface({ input: socket }).on('line', (line) => {
    handle(JSON.parse(line)).catch((error) => {
      if (controller.signal.aborted && error.name === 'AbortError') return
      console.error(error)
      process.exitCode = 1
      socket.destroy()
    })
  })
}

export async function fixtures(options, extra, env, command, prefix) {
  for (const key of Object.keys(options))
    assert(
      ['home', 'env', 'listModels', 'runAgent', 'readQuota'].includes(key),
      'Unsupported fixture ' + key
    )
  // Keep the rate book on bundled prices. In particular, cost.browser.js
  // captures a settled report before injecting its own pending-rate response.
  if (options.runAgent || env.PARITY_SUITE === 'preferences') {
    const state = join(env.HOME, '.local/state/storybench-next')
    const rates = join(state, 'rates.json')
    mkdirSync(state, { recursive: true })
    if (!existsSync(rates)) writeFileSync(rates, JSON.stringify({ attempted: Date.now() }))
  }
  const servers = []
  async function executable(name, handler) {
    const socket = join(env.TMPDIR, name + '.sock')
    const server = createServer(handler)
    server.listen(socket)
    await once(server, 'listening')
    servers.push(server)
    const source = [
      '#!' + process.execPath,
      "const net=require('node:net')",
      "if(process.argv.includes('--version')) { console.log('codex-cli 1.2.3'); process.exit() }",
      "if(process.argv.includes('--help')) process.exit()",
      'const socket=net.connect(' + JSON.stringify(socket) + ')',
      'if(' +
        JSON.stringify(name) +
        "==='codex') { if(!process.argv.includes('app-server')) process.exit(1); process.stdin.pipe(socket) }",
      'socket.pipe(process.stdout)'
    ]
    writeFileSync(join(env.PATH, name), source.join('\n') + '\n', { mode: 0o700 })
  }
  if (extra.picker)
    await executable('kdialog', async (socket) => {
      const paths = await extra.picker()
      if (env.PARITY_ENGINE === 'native') {
        const urls = paths.map((path) => pathToFileURL(path).href.replaceAll('%20', ' '))
        socket.end(urls.map((url) => url + '\n').join(''))
      } else {
        // The frozen control uses KDialog's filename mode.
        socket.end(paths.join('\n'))
      }
    })
  // cost.browser.js injects an empty runAgent but never provisions a client or sends a turn.
  if (options.runAgent && env.PARITY_SUITE !== 'cost')
    await executable('codex', (socket) => codex(socket, options, command, prefix))
  return () => {
    for (const server of servers) server.close()
  }
}
