import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { codexCanva } from '../lib/canva-codex.js'

const connectorId = 'connector_68df33b1a2d081918778431a9cfca8ba'
const app = { id: connectorId, runtimeName: 'Canva', enabled: true, callable: true }
const tool = {
  name: 'canva.read-design',
  _meta: { connector_id: connectorId },
  description: 'Read',
  inputSchema: { type: 'object' }
}

async function fixture(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'storybench-codex-canva-'))
  t.after(() => rm(cwd, { force: true, recursive: true }))
  // Node runs the first argument as a script on all platforms.
  await writeFile(
    join(cwd, 'app-server'),
    `const {readFileSync, appendFileSync} = require('node:fs')
const replies = JSON.parse(readFileSync('replies'))
const log = (v) => appendFileSync('requests', JSON.stringify(v) + '\\n')
const send = (v) => console.log(JSON.stringify(v))
log(process.argv.slice(2))
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const message = JSON.parse(line)
  log(message)
  const {id, method} = message
  if (!method || method === 'initialized') return
  if (method === 'thread/start') send({id:900, method:'mcpServer/elicitation/request'})
  if (replies[method]) send({id,result:replies[method]})
  else send({id,error:{code:-1,message:'secret server error'}})
})`
  )
  const tools = {
    [tool.name]: tool,
    'canva.other': { name: 'canva.other', _meta: { connector_id: 'other' } },
    'canva.mismatch': tool,
    'other.tool': { ...tool, name: 'other.tool' }
  }
  const responses = {
    initialize: {},
    'config/read': { config: { mcp_servers: { external: { env: { KEY: 'private' } } } } },
    'thread/start': { thread: { id: 'temporary' } },
    'app/installed': { apps: [app] },
    'mcpServerStatus/list': { data: [{ name: 'codex_apps', tools }] },
    'mcpServer/tool/call': { content: [{ type: 'text', text: 'Design' }], _meta: { token: 'private' } }
  }
  return {
    responses,
    async run(input = {}) {
      await writeFile(join(cwd, 'replies'), JSON.stringify(responses))
      return codexCanva({ executable: process.execPath, cwd }, input, AbortSignal.timeout(5000))
    },
    async log() {
      return (await readFile(join(cwd, 'requests'), 'utf8')).trim().split('\n').map(JSON.parse)
    }
  }
}

test('Codex Canva discovery is ephemeral and scoped to the enabled connector', async (t) => {
  const { run, log } = await fixture(t)
  assert.deepEqual(await run(), ['read-design'])
  const [args, ...messages] = await log()
  assert(args.includes('--stdio') && args.includes('features.plugins=false'))
  assert(!args.includes('features.apps=false'))
  const params = (method) => messages.find((m) => m.method === method).params
  const thread = params('thread/start')
  assert.equal(thread.ephemeral, true)
  assert.equal(thread.sandbox, 'read-only')
  assert.deepEqual(thread.config.mcp_servers, { external: { enabled: false } })
  assert.equal(params('mcpServerStatus/list').connectorId, connectorId)
  assert.equal(messages.find((m) => m.id === 900).error.code, -32601)
  assert.doesNotMatch(JSON.stringify(messages), /private|turn\/start|mcpServer\/tool\/call/)
})

test('Codex Canva inspects schemas and calls only matching operations in its own thread', async (t) => {
  const { run, log } = await fixture(t)
  const operation = 'read-design'
  assert.deepEqual(await run({ operation }), { description: 'Read', inputSchema: tool.inputSchema })
  assert.match((await run({ operation: 'other', parameters: {} })).error, /Unknown Canva/)
  const parameters = { design_id: 'design' }
  const result = await run({ operation, parameters })
  assert.equal(result.content[0].text, 'Design')
  assert.doesNotMatch(JSON.stringify(result), /private/)
  const calls = (await log()).filter((m) => m.method === 'mcpServer/tool/call')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].params, {
    threadId: 'temporary',
    server: 'codex_apps',
    tool: tool.name,
    arguments: parameters
  })
})

test('Codex Canva refuses disabled, unavailable and lookalike apps and conceals server errors', async (t) => {
  const { responses, run, log } = await fixture(t)
  for (const patch of [{ enabled: false }, { callable: false }, { id: 'other' }]) {
    responses['app/installed'] = { apps: [{ ...app, ...patch }] }
    await assert.rejects(run(), /Canva/)
  }
  delete responses['app/installed']
  await assert.rejects(run(), (e) => !e.message.includes('secret'))
  assert(!(await log()).some((m) => m.method === 'mcpServerStatus/list'))
})
