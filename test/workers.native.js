// Two installed CLIs, two loopback model protocols. No account or inherited
// CLI configuration. The proof must return via MCP, not via a shared prompt.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { configureCodex, nativeClientFixture, startNativeClientServer } from './native-client-fixture.js'

const profile = await nativeClientFixture(['codex', 'claude'])
const task = 'Review the production title, report one finding and stop. Do not edit files.'
const proof = 'Verified ' + randomUUID()
const lead = []
const workers = []
let app, projectId, workerId

function toolCall(body, index, tool, args) {
  const tools = body.tools || body.input.find((i) => i.type === 'additional_tools')?.tools || []
  const namespace = tools.some((t) => t.type === 'namespace' && t.name === 'mcp__storybench')
  const common = { id: 'tool' + index, call_id: 'call' + index, status: 'completed' }
  if (tools.some((t) => t.name === 'functions'))
    return {
      ...common,
      type: 'custom_tool_call',
      namespace: 'functions',
      name: 'exec',
      input: 'text(await tools.mcp__storybench__' + tool + '(' + JSON.stringify(args) + '))'
    }
  return {
    ...common,
    type: 'function_call',
    name: namespace ? tool : 'mcp__storybench__' + tool,
    ...(namespace ? { namespace: 'mcp__storybench' } : {}),
    arguments: JSON.stringify(args)
  }
}

function responses(data, res) {
  lead.push(data)
  const n = lead.length
  const result = JSON.stringify(
    data.input.findLast((x) => ['custom_tool_call_output', 'function_call_output'].includes(x.type)) ||
      {}
  )
  let item
  if (n === 1) item = toolCall(data, n, 'delegate_task', { projectId, role: 'review', task })
  else {
    workerId ??= result.match(/workerId[^a-z0-9]{1,20}([a-f0-9-]{36})/)?.[1]
    if (workerId && !result.includes(proof) && n <= 4)
      item = toolCall(data, n, 'wait_for_workers', { projectId, workerIds: [workerId] })
    else
      item = {
        id: 'msg' + n,
        type: 'message',
        role: 'assistant',
        content: [
          {
            type: 'output_text',
            text: result.includes(proof) ? 'Review collected.' : 'Worker unavailable.',
            annotations: []
          }
        ],
        status: 'completed'
      }
  }
  const id = 'local_' + n
  stream(res, [
    { type: 'response.created', response: { id, status: 'in_progress' } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id, status: 'completed', output: [item] } }
  ])
}

function stream(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const event of events)
    res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
  res.end()
}
const fixture = createServer(async (req, res) => {
  let text = ''
  for await (const chunk of req) text += chunk
  if (req.url.endsWith('/responses')) return responses(JSON.parse(text), res)
  if (!req.url.startsWith('/v1/messages')) return res.writeHead(404).end()
  const body = JSON.parse(text)
  if (!body.stream) return res.writeHead(404).end()
  workers.push(body)
  stream(res, [
    {
      type: 'message_start',
      message: {
        id: 'msg_fixture',
        type: 'message',
        role: 'assistant',
        content: [],
        model: body.model,
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 1 }
      }
    },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: proof } },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'message_delta',
      delta: { stop_reason: 'end_turn', stop_sequence: null },
      usage: { output_tokens: 12 }
    },
    { type: 'message_stop' }
  ])
})

try {
  fixture.listen(0, '127.0.0.1')
  await once(fixture, 'listening')
  const endpoint = 'http://127.0.0.1:' + fixture.address().port
  await configureCodex(profile.env, endpoint)
  Object.assign(profile.env, {
    ANTHROPIC_BASE_URL: endpoint,
    ANTHROPIC_API_KEY: 'local-test-only'
  })
  app = await startNativeClientServer(profile)
  const post = app.request
  projectId = (await post('create', { name: 'Title fixture', template: 'walkthrough' })).id
  const { catalogs } = await post('delegation', { action: 'read', refresh: true })
  const model = (id) =>
    catalogs.find((c) => c.id === id)?.models.find((m) => m.id !== 'default' && m.efforts.length)
  const supervisor = model('codex'),
    worker = model('claude')
  assert(supervisor && worker, 'Expected live model and effort choices from both CLIs')
  assert.equal(lead.length + workers.length, 0)
  const leadChoice = { provider: 'codex', model: supervisor.id, effort: supervisor.efforts[0] }
  const choice = { provider: 'claude', model: worker.id, effort: worker.efforts[0] }
  const settings = await post('delegation', {
    action: 'save',
    preset: 'balanced',
    roles: [
      { id: 'lead', label: 'Main chat', choices: [leadChoice] },
      { id: 'review', label: 'Output QA', choices: [choice] }
    ]
  })
  assert.deepEqual(settings.customized, ['balanced'])
  const chat = (body) => post('chat/' + projectId, body)
  assert.equal((await chat({ action: 'read' })).toolPermissions, 'allow')
  let state = await chat({
    action: 'send',
    text: 'Delegate a review.',
    surface: { mode: 'video', page: 'story' }
  })
  const deadline = Date.now() + 60000
  while (state.live) {
    assert(Date.now() < deadline, 'Timed out waiting for delegation: ' + state.live.status)
    const { approval, id } = state.live
    if (approval) {
      assert.equal(approval.title, 'Allow one MCP request?')
      assert.match(
        approval.detail,
        /^storybench\nAllow the storybench MCP server to run tool "(delegate_task|wait_for_workers)"\?$/
      )
      await chat({ action: 'approve', turn: id, request: approval.id, allow: true })
    }
    await delay(100)
    state = await chat({ action: 'read' })
  }
  const turn = state.turns.at(-1)
  assert(!turn.error, turn.error)
  assert(workerId, 'Worker job ID missing')
  assert.equal(turn.reply, 'Review collected.')
  assert.equal(turn.workers.length, 1)
  assert.equal(turn.workers[0].workerId, workerId)
  assert.equal(turn.workers[0].report, proof)
  assert.equal(turn.workers[0].model, worker.id)
  assert.equal(workers.length, 1)
  assert.ok(
    [worker.id, worker.name.split(' · ').at(-1)].includes(workers[0].model),
    'Unexpected native worker model: ' + workers[0].model
  )
  assert.equal(workers[0].output_config.effort, choice.effort)
  assert(JSON.stringify(workers[0].messages).includes(task))
  assert.equal(lead[0].model, leadChoice.model)
  assert.equal(lead[0].reasoning?.effort, leadChoice.effort)
  assert(lead.length === 3 && JSON.stringify(lead.at(-1).input).includes(proof))
  console.log(
    'PASS native Codex lead → automatic Claude worker → MCP wait_for_workers → saved worker report'
  )
} catch (error) {
  for (const data of lead.slice(-2)) {
    const tool = data.input.findLast((x) =>
      ['custom_tool_call_output', 'function_call_output'].includes(x.type)
    )
    if (tool) console.error(JSON.stringify(tool).slice(-600))
  }
  throw error
} finally {
  try {
    await app?.stop()
  } finally {
    fixture.closeAllConnections()
    await new Promise((resolve) => fixture.close(resolve))
    await profile.dispose()
  }
}
