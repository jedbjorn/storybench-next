import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { writeFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { codexModels, compactCodex, runCodex } from '../lib/chat-codex.js'
import { nativeFixtureTest } from './test-platform.js'

function workspace(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'Codex isolated ')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const cwd = join(root, 'Story project')
  mkdirSync(home)
  mkdirSync(cwd)
  return {
    cwd,
    env: { HOME: home, CODEX_HOME: home, PATH: process.env.PATH, TMPDIR: root },
    mcp: {
      command: process.execPath,
      args: [resolve('bin/storybench.js'), 'mcp', '--root', join(root, 'Studio')],
      env: { STORYBENCH_PLUGINS: join(root, 'My plugins') }
    },
    prompt: 'Review this deck.',
    onText: () => {},
    onStatus: () => {},
    onSession: () => {},
    signal: AbortSignal.timeout(45000)
  }
}

const native = process.env.STORYBENCH_TEST_CODEX
test(
  'real Codex uses MCP, switches model and effort, honors sandbox changes and asks a native question',
  { skip: native ? false : 'Set STORYBENCH_TEST_CODEX to a Codex executable' },
  async (t) => {
    const options = workspace(t)
    options.signal = AbortSignal.timeout(90000)
    const requests = []
    const server = createServer(async (req, res) => {
      if (!req.url.endsWith('/responses')) {
        res.writeHead(404).end()
        return
      }
      let body = ''
      for await (const part of req) body += part
      requests.push(JSON.parse(body))
      const turn = requests.length
      const id = 'r' + turn
      const text = 'Local response ' + Math.ceil(turn / 2)
      const item = {
        type: 'message',
        id: 'msg' + turn,
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }]
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const event = (payload) =>
        res.write('event: ' + payload.type + '\ndata: ' + JSON.stringify(payload) + '\n\n')
      event({ type: 'response.created', response: { id, status: 'in_progress' } })
      if (turn === 12) {
        const invocation = {
          type: 'function_call',
          name: 'request_user_input',
          id: 'question',
          call_id: 'ask',
          status: 'completed',
          arguments: JSON.stringify({
            questions: [
              {
                id: 'pacing',
                header: 'Pacing',
                question: 'Which pace?',
                options: [
                  { label: 'Short', description: 'Go quickly' },
                  { label: 'Long', description: 'Take time' }
                ]
              }
            ]
          })
        }
        event({ type: 'response.output_item.done', output_index: 0, item: invocation })
        event({
          type: 'response.completed',
          response: { id, status: 'completed', output: [invocation] }
        })
        res.end()
        return
      }
      if (turn === 8 || turn === 10) {
        const patch =
          '*** Begin Patch\n*** Add File: ' +
          (turn === 8 ? 'review.txt' : 'restricted.txt') +
          '\n+Reviewed\n*** End Patch'
        const tools = requests.at(-1).tools || []
        const fn = tools.some((t) => t.name === 'functions')
        const invocation = {
          type: 'custom_tool_call',
          id: 'patch' + turn,
          call_id: 'edit' + turn,
          status: 'completed',
          ...(fn
            ? {
                namespace: 'functions',
                name: 'exec',
                input: 'text(await tools.apply_patch(' + JSON.stringify(patch) + '))'
              }
            : tools.some((t) => t.name === 'apply_patch' && t.type === 'function')
              ? {
                  type: 'function_call',
                  name: 'apply_patch',
                  arguments: JSON.stringify({ input: patch })
                }
              : { name: 'apply_patch', input: patch })
        }
        event({ type: 'response.output_item.done', output_index: 0, item: invocation })
        event({
          type: 'response.completed',
          response: { id, status: 'completed', output: [invocation] }
        })
        res.end()
        return
      }
      if (turn === 1 || turn === 3) {
        const ns = requests[0].tools.find(
          (tool) => tool.type === 'namespace' && tool.name.startsWith('mcp__storybench')
        )
        const toolName = requests[0].tools.find(
          (tool) =>
            tool.name?.startsWith('mcp__storybench') && tool.name.endsWith('__workspace_overview')
        )?.name
        const invocation = {
          type: 'function_call',
          id: 'fc_storybench' + turn,
          call_id: 'storybench_call' + turn,
          ...(ns
            ? { namespace: ns.name, name: 'workspace_overview' }
            : { name: toolName || 'mcp__storybench__workspace_overview' }),
          arguments: '{}',
          status: 'completed'
        }
        event({ type: 'response.output_item.done', output_index: 0, item: invocation })
        event({
          type: 'response.completed',
          response: { id, status: 'completed', output: [invocation] }
        })
        res.end()
        return
      }
      event({
        type: 'response.output_item.added',
        output_index: 0,
        item: { ...item, status: 'in_progress', content: [] }
      })
      event({
        type: 'response.output_text.delta',
        item_id: item.id,
        output_index: 0,
        content_index: 0,
        delta: text
      })
      event({ type: 'response.output_item.done', output_index: 0, item })
      event({ type: 'response.completed', response: { id, status: 'completed', output: [item] } })
      res.end()
    })
    await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok))
    t.after(() => {
      server.closeAllConnections()
      server.close()
    })
    options.env.NO_PROXY = '127.0.0.1,localhost'
    options.env.HTTPS_PROXY = options.env.HTTP_PROXY = 'http://127.0.0.1:1'
    const catalog = await codexModels({ ...options, executable: native })
    const [first, second] = catalog.filter(
      (m) => m.efforts.includes('low') && m.efforts.includes('high')
    )
    assert(first && second)
    assert.equal(requests.length, 0)
    const unrelated = join(options.cwd, 'unrelated-mcp-started')
    const command = 'require("node:fs").writeFileSync(' + JSON.stringify(unrelated) + ', "started")'
    writeFileSync(
      join(options.env.CODEX_HOME, 'config.toml'),
      `
model = "local-test"
model_reasoning_effort = "medium"
model_provider = "local_test"
check_for_update_on_startup = false
[features]
default_mode_request_user_input=true
[mcp_servers.storybench]
url = "http://127.0.0.1:1/unavailable-prior-registration"
[mcp_servers.unrelated]
command = ${JSON.stringify(process.execPath)}
args = ${JSON.stringify(['-e', command])}
[model_providers.local_test]
name = "Storybench local test"
base_url = "http://127.0.0.1:${server.address().port}/v1"
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0
`
    )
    const configured = (await codexModels({ ...options, executable: native })).find((m) => m.default)
    assert.equal(configured.id, 'local-test')
    assert.equal(configured.defaultEffort, 'medium')
    const ids = []
    let output = ''
    const asked = []
    const run = (sessionId, model, effort, extra) =>
      runCodex({
        ...options,
        executable: native,
        ask: async (question) => {
          asked.push(question)
          return ['Long']
        },
        sessionId,
        model,
        effort,
        onSession: (id) => ids.push(id),
        onText: (delta) => {
          output += delta
        },
        ...extra
      })
    await run()
    assert.equal(output, 'Local response 1')
    assert.match(JSON.stringify(requests[0].tools), /storybench/i)
    const outputItem = requests[1].input.find((item) => item.type === 'function_call_output')
    assert.match(JSON.stringify(outputItem), /pipelinesAvailable/)
    assert.match(JSON.stringify(outputItem), /Studio/)
    options.mcp.args[3] += ' resumed'
    await run(ids[0])
    assert.equal(ids.length, 2)
    assert.equal(ids[0], ids[1])
    assert.equal(output, 'Local response 1Local response 2')
    assert.match(JSON.stringify(requests[2].input), /Local response 1/)
    const refreshed = requests[3].input.findLast((item) => item.type === 'function_call_output')
    assert.match(JSON.stringify(refreshed), /Studio resumed/)
    await run(ids[0], first.id, 'high')
    await run(ids[0], second.id, 'low')
    await run(ids[0], '', '')
    assert.deepEqual(
      requests.slice(4).map((r) => [r.model, r.reasoning?.effort]),
      [
        [first.id, 'high'],
        [second.id, 'low'],
        ['local-test', 'medium']
      ]
    )
    await run(ids[0], first.id)
    const toolResult = () =>
      JSON.stringify(
        requests
          .at(-1)
          .input.findLast((i) => ['custom_tool_call_output', 'function_call_output'].includes(i.type))
      )
    assert.equal(readFileSync(join(options.cwd, 'review.txt'), 'utf8').trim(), 'Reviewed', toolResult())
    const file = join(options.env.CODEX_HOME, 'config.toml')
    writeFileSync(file, 'sandbox_mode = "read-only"\n' + readFileSync(file, 'utf8'))
    await run(ids[0], first.id)
    assert.throws(
      () => readFileSync(join(options.cwd, 'restricted.txt')),
      { code: 'ENOENT' },
      toolResult()
    )
    assert.match(toolResult(), /reject|denied|declin|read.only/i)
    await run(ids[0], first.id)
    assert.equal(asked[0]?.prompt, 'Which pace?')
    assert.match(toolResult(), /Long/)
    assert.equal(new Set(ids).size, 1)
    assert.match(
      readFileSync(join(options.env.CODEX_HOME, 'config.toml'), 'utf8'),
      /unavailable-prior-registration/
    )
    await run(undefined, undefined, undefined, { stage: 'research' })
    const research = JSON.stringify(requests.at(-1).tools)
    assert.match(research, /storybench/i)
    assert.doesNotMatch(research, /exec_command|write_stdin|web_search/)
    Object.assign(options.mcp.env, {
      STORYBENCH_WORKER: '1',
      STORYBENCH_ITERATION_STAGE: 'bulk',
      STORYBENCH_ITERATION_TARGET: 'notebook',
      STORYBENCH_CHAT_MODE: 'video'
    })
    await run(undefined, undefined, undefined, { stage: 'bulk' })
    const assembly = JSON.stringify(requests.at(-1).tools)
    assert.ok(assembly.includes('video_rough_cut'), 'Codex must expose the first cut tool to assembly')
    assert.doesNotMatch(assembly, /record_posture/)
    assert.throws(() => readFileSync(unrelated), { code: 'ENOENT' })
  }
)

// Scripted app-server sends interleaved turns, old notifications and approval
// requests. It never executes a requested command or applies a change.
function fixture(t, scenario) {
  const options = workspace(t)
  const executable = join(options.cwd, 'fake-codex')
  writeFileSync(
    executable,
    `#!/usr/bin/env node
const {appendFileSync}=require('node:fs')
const {createInterface}=require('node:readline')
const log=m=>appendFileSync('requests',JSON.stringify(m)+'\\n')
const send=m=>console.log(JSON.stringify(m))
const scenario=process.env.SCENARIO
const ids={threadId:'thread',turnId:'turn'}
const note=(method,p={},id)=>send({id,method,params:{...ids,...p}})
const command='item/commandExecution/requestApproval'
const finish=(status='completed')=>note('turn/completed',{turn:{id:'turn',status,error:{message:'model unavailable'}}})
log(process.argv.slice(2))
createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line)
 log(m)
 const reply=result=>send({id:m.id,result})
 switch(m.method){
   case 'initialize': return reply({})
   case 'initialized': return
   case 'account/read':
     if (scenario==='legacy') return send({id:m.id,error:{code:-32601,message:'unsupported'}})
     return reply({requiresOpenaiAuth:scenario!=='local', account:scenario==='active'?{email:'private'}:null})
   case 'config/read':
     if(scenario==='private') return send({id:m.id,error:{code:-1,message:'secret-value'}})
     return reply({config:{
       model:scenario==='alias'?'custom-alias[1m]':null,
       model_provider:'account',
       sandbox_mode:scenario==='strict'?'read-only':null,
       projects:scenario==='untrusted'?{[process.cwd()]:{trust_level:'untrusted'}}:null,
       default_permissions:scenario==='profile'?'limited':null,
       model_reasoning_effort:scenario==='alias'?'high':null,
       mcp_servers:{example:{env:{PRIVATE:'secret-value'}}}
     }})
   case 'configRequirements/read':
     if(scenario==='legacy')return send({id:m.id,error:{code:-32601,message:'unsupported'}})
     return reply({requirements:scenario==='managed'?{allowedSandboxModes:['read-only']}:null})
   case 'model/list': {
     if(m.params.cursor) return reply({data:[{id:'other'}],nextCursor:scenario==='repeat'?'more':null})
     return reply({data:[
       {id:'hidden',hidden:true},
       {id:'display-id',model:'new-model',displayName:'New model',isDefault:true,
        supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'persistent'}],
        defaultReasoningEffort:'low'}
     ],nextCursor:'more'})
   }
   case 'thread/resume':
   case 'thread/start':
     if(scenario==='bad') return send({id:m.id,error:{code:-1,message:'Account login required'}})
     return reply({thread:{id:'thread'},...(scenario==='usage'&&{serviceTier:'priority'})})
   case 'turn/start': {
     note('item/agentMessage/delta',{itemId:'msg',delta:'old',threadId:'elsewhere'})
     note('item/agentMessage/delta',{itemId:'msg',delta:'previous',turnId:'previous'})
     note('item/agentMessage/delta',{itemId:'msg',delta:'Hello'})
     if(scenario==='usage') {
       const counts=(inputTokens,cachedInputTokens,outputTokens,reasoningOutputTokens)=>({
         inputTokens,cachedInputTokens,outputTokens,reasoningOutputTokens,totalTokens:inputTokens+outputTokens
       })
       const usage=(total,last,scope={})=>note('thread/tokenUsage/updated',{tokenUsage:{total,last},...scope})
       usage(counts(1020,510,103,23),counts(20,10,3,3))
       reply({turn:{id:'turn'}})
       usage(counts(9999,1000,100,10),counts(9999,1000,100,10),{turnId:'previous'})
       usage(counts(1050,525,110,24),counts(30,15,7,1))
       usage(counts(1050,525,110,24),counts(30,15,7,1))
       return finish()
     }
     reply({turn:{id:'turn'}})
     if(scenario==='activity'){
       note('item/reasoning/textDelta',{itemId:'think',delta:'private reasoning'})
       note('item/reasoning/summaryTextDelta',{itemId:'think',delta:'private summary'})
       note('item/reasoning/textDelta',{itemId:'think',delta:''})
       note('item/reasoning/textDelta',{itemId:'think',delta:'old reasoning',turnId:'previous'})
       note('item/reasoning/textDelta',{itemId:'think',delta:'other reasoning',threadId:'other'})
       note('item/commandExecution/outputDelta',{itemId:'command',delta:'private tool output'})
       const tool={item:{id:'tool',type:'mcpToolCall',status:'completed'}}
       note('item/completed',tool)
       note('item/completed',tool)
       note('item/completed',{item:{id:'think',type:'reasoning'}})
       note('error',{willRetry:true})
       note('error',{willRetry:true})
       note('item/mcpToolCall/progress',{itemId:'wait',message:'still waiting'})
       return finish()
     }
     if(scenario==='error')return finish('failed')
     if(scenario==='stop')return note(command,{itemId:'cmd',command:'date'},80)
     if(scenario==='exit')return process.exit(1)
     if(scenario.startsWith('steer'))return
     note('item/agentMessage/delta',{itemId:'msg',delta:' there'})
     note('item/completed',{item:{id:'msg',type:'agentMessage',text:'Hello there!'}})
     note('item/completed',{item:{id:'msg',type:'agentMessage',text:'Hello there!'}})
     note('item/started',{item:{id:'cmd',type:'commandExecution',command:'echo sample'}})
     note(command,{itemId:'cmd',cwd:process.cwd()},'a')
     note('item/started',{item:{id:'edit',type:'fileChange',changes:[{path:'deck.txt',kind:{type:'update'},diff:'+Story'}]}})
     note('item/fileChange/requestApproval',{itemId:'edit'},'b')
     note(command,{itemId:'cmd',command:'never',turnId:'stale'},'c')
     note(command,{command:'x'.repeat(24001)},'d')
     note('item/permissions/requestApproval',{permissions:{network:{enabled:true}}},'e')
     note('mcpServer/elicitation/request',{mode:'url',url:'https://example.org'},'f')
     note('mcpServer/elicitation/request',{mode:'form',serverName:'storybench',message:'Save this proof?',requestedSchema:{type:'object',properties:{}}},'g')
     note('item/fileChange/requestApproval',{itemId:'edit',grantRoot:'/anywhere'},'h')
     note('item/tool/requestUserInput',{questions:[
       {id:'one',header:'Options',question:'Pick one',options:[{label:'yes',description:'Proceed'},{label:'no'}]},
       {id:'two',question:'Any comments?',options:null},
       {id:'three',question:'Next step?'},
       {id:'secret',isSecret:true,question:'Enter password'},
       {id:'oversize',question:'x'.repeat(8001)}
     ]},'i')
     note('item/tool/call',{tool:'question'},'j')
     note('unknown/request',{},'last')
     return
   }
   case 'thread/compact/start': {
     // The compaction turn can start before the request's empty reply.
     note('turn/started',{turn:{id:'compaction',status:'inProgress'}})
     reply({})
     const scope={turnId:'compaction'}
     if(scenario!=='compact-none'){
       note('item/started',{item:{id:'c',type:'contextCompaction'},...scope})
       note('thread/tokenUsage/updated',{tokenUsage:{last:{inputTokens:0,cachedInputTokens:0,outputTokens:0,reasoningOutputTokens:0,totalTokens:14853},total:{}},...scope})
       note('item/completed',{item:{id:'c',type:'contextCompaction'},...scope})
     }
     return note('turn/completed',{turn:{id:'compaction',status:'completed'},...scope})
   }
   case 'turn/steer':
     if(scenario==='steer-refused'){
       send({id:m.id,error:{code:-32600,message:'no active turn to steer'}})
       return finish()
     }
     reply({turnId:'turn'})
     // Accepted, then the turn ends before the model takes it in.
     if(scenario==='steer-unread')return finish()
     note('item/started',{item:{id:'u',type:'userMessage',clientId:m.params.clientUserMessageId,content:m.params.input}})
     note('item/agentMessage/delta',{itemId:'second',delta:'Changed'})
     return finish()
   case 'turn/interrupt':return finish('interrupted')
   default: if(m.id==='last')finish()
 }
})
`,
    { mode: 0o700 }
  )
  options.env.SCENARIO = scenario
  return {
    ...options,
    executable,
    log: () =>
      readFileSync(join(options.cwd, 'requests'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
  }
}

nativeFixtureTest(
  'Codex signals unseen progress for only the current turn without exposing content',
  async (t) => {
    const activity = [],
      text = []
    await runCodex({
      ...fixture(t, 'activity'),
      onActivity: (...args) => activity.push(args),
      onText: (delta) => text.push(delta)
    })
    assert.deepEqual(activity, [[], [], [], [], []])
    assert.deepEqual(text, ['Hello'])
  }
)

nativeFixtureTest(
  'Codex scopes cumulative token snapshots to the current turn and ignores repeats',
  async (t) => {
    const usage = [],
      sizes = [],
      requests = []
    await runCodex({
      ...fixture(t, 'usage'),
      onRequest: ({ at, ...request }) => requests.push(request),
      sessionId: 'thread',
      model: 'new-model',
      effort: 'low',
      onUsage: (snapshot) => usage.push(snapshot),
      onContext: (n) => sizes.push(n)
    })
    // The latest request of the current turn approximates the context.
    assert.deepEqual(sizes, [23, 37, 37])
    const shared = { model: 'new-model', write: 0, write1h: 0, speed: 'priority' }
    assert.deepEqual(requests, [
      { ...shared, key: 1, input: 10, cached: 10, output: 3 },
      { ...shared, key: 2, input: 15, cached: 15, output: 7 }
    ])
    assert.equal(usage[0].total, 23)
    assert.ok(usage.every((snapshot) => snapshot.total <= 60))
    assert.deepEqual(usage.at(-1), {
      model: 'new-model',
      input: 50,
      uncachedInput: 25,
      cachedInput: 25,
      output: 10,
      reasoning: 4,
      total: 60,
      complete: true
    })
  }
)

nativeFixtureTest(
  'Codex discovers current models and new efforts across pages without starting a thread',
  async (t) => {
    const options = fixture(t, 'list')
    assert.deepEqual(await codexModels(options), [
      {
        id: 'new-model',
        name: 'New model',
        efforts: ['low', 'persistent'],
        defaultEffort: 'low',
        default: true
      },
      { id: 'other', name: 'other', efforts: [] }
    ])
    const [argv, ...messages] = options.log()
    assert.deepEqual(argv, ['app-server', '--stdio'])
    assert.deepEqual(
      messages.map((m) => m.method),
      ['initialize', 'initialized', 'config/read', 'model/list', 'model/list']
    )
    assert.equal(messages[2].params.cwd, options.cwd)
    assert.equal(messages[3].params.modelProvider, 'account')
    assert.equal(messages.at(-1).params.cursor, 'more')
    await assert.rejects(codexModels(fixture(t, 'repeat')), /repeated/)
    await assert.rejects(codexModels({ ...options, signal: AbortSignal.abort() }), {
      name: 'AbortError'
    })
  }
)

nativeFixtureTest(
  'Codex reports only an explicit sign-in requirement, preserving private providers and older clients',
  async (t) => {
    for (const scenario of ['signed-out', 'active', 'local', 'legacy']) {
      const options = fixture(t, scenario)
      let signedOut = false
      const models = await codexModels({
        ...options,
        onSignInRequired() {
          signedOut = true
        }
      })
      assert.equal(signedOut, scenario === 'signed-out')
      assert.deepEqual(options.log().find((m) => m.method === 'account/read').params, {
        refreshToken: false
      })
      assert.equal(models[0].id, 'new-model')
      assert.doesNotMatch(JSON.stringify(models), /private|email/)
    }
  }
)

nativeFixtureTest(
  'Configured alias and effort remain scoped to that model, with no other config values exposed',
  async (t) => {
    const entries = await codexModels(fixture(t, 'alias'))
    assert.deepEqual(
      entries.filter((m) => m.default),
      [
        {
          id: 'custom-alias[1m]',
          name: 'custom-alias[1m]',
          efforts: [],
          default: true,
          defaultEffort: 'high'
        }
      ]
    )
    assert.equal(entries[0].defaultEffort, 'low')
    assert.doesNotMatch(JSON.stringify(entries), /secret-value|account/)
    await assert.rejects(
      codexModels(fixture(t, 'private')),
      (error) => !error.message.includes('secret-value')
    )
    const options = fixture(t, 'alias')
    await runCodex({ ...options, sessionId: 'thread', model: 'new-model', effort: '' })
    const params = options.log().find((msg) => msg.method === 'turn/start').params
    assert.equal(params.effort, 'low')
    assert.equal(params.model, 'new-model')
  }
)

nativeFixtureTest(
  'Codex streams only the current thread and turn, preserves settings and asks once per action',
  async (t) => {
    const options = fixture(t, 'approve')
    const prompts = [],
      statuses = [],
      ids = [],
      deltas = []
    await runCodex({
      ...options,
      model: 'chosen-model',
      effort: 'persistent',
      onText: (d) => deltas.push(d),
      onSession: (id) => ids.push(id),
      onStatus: (s) => statuses.push(s),
      approve: async (prompt) => {
        prompts.push(prompt)
        return prompts.length !== 2
      }
    })
    assert.deepEqual(ids, ['thread'])
    assert.deepEqual(deltas, ['Hello', ' there', '!'])
    assert(statuses.includes('Editing files'))
    assert.equal(prompts.length, 3)
    assert.match(prompts[0].detail, /echo sample/)
    assert.match(prompts[1].detail, /deck.txt\n\+Story/)
    assert.match(prompts[2].detail, /Save this proof/)
    const [argv, ...messages] = options.log()
    assert.deepEqual(argv.slice(0, 3), ['app-server', '--stdio', '-c'])
    assert.ok(argv.includes('features.plugins=false'))
    assert.ok(argv.includes('skills.include_instructions=false'))
    assert.deepEqual(
      messages.slice(0, 6).map((m) => m.method),
      [
        'initialize',
        'initialized',
        'config/read',
        'configRequirements/read',
        'thread/start',
        'turn/start'
      ]
    )
    assert.deepEqual(messages[4].params, {
      cwd: options.cwd,
      config: {
        mcp_servers: {
          example: { enabled: false },
          storybench: {
            ...options.mcp,
            cwd: options.cwd,
            enabled: true,
            required: true,
            tool_timeout_sec: 3600
          }
        }
      },
      model: 'chosen-model',
      sandbox: 'workspace-write'
    })
    assert.equal(messages[5].params.input[0].text, options.prompt)
    assert.equal(messages[5].params.effort, 'persistent')
    const answer = (id) => messages.find((m) => m.id === id).result
    assert.deepEqual(answer('a'), { decision: 'accept' })
    for (const id of ['b', 'c', 'd', 'h']) assert.deepEqual(answer(id), { decision: 'decline' })
    assert.deepEqual(answer('e'), { permissions: {}, scope: 'turn' })
    assert.equal(answer('f').action, 'decline')
    assert.equal(answer('g').action, 'accept')
    assert.match(answer('i').answers.one.answers[0], /No user answer.*Question for you:.*end this turn/)
    assert.equal(answer('j').success, false)
    assert.match(answer('j').contentItems[0].text, /Question for you:/)
    assert.match(answer('f')._meta.message, /Question for you:/)
    assert.equal(messages.at(-1).error.code, -32601)
  }
)
nativeFixtureTest(
  'Codex noninteractive mode denies approvals and refuses thread substitution',
  async (t) => {
    const options = fixture(t, 'default')
    await runCodex({ ...options, sessionId: 'thread' })
    const messages = options.log()
    const opening = messages.find((m) => m.method === 'thread/resume')
    assert.equal(opening.params.threadId, 'thread')
    assert.equal(opening.params.sandbox, 'workspace-write')
    assert.equal(opening.params.config.mcp_servers.example.enabled, false)
    assert.equal(opening.params.config.mcp_servers.storybench.command, options.mcp.command)
    for (const m of messages.filter((m) => m.result?.decision))
      assert.equal(m.result.decision, 'decline')
    assert.equal(messages.find((m) => m.id === 'g').result.action, 'decline')
    await assert.rejects(
      runCodex({ ...fixture(t, 'default'), sessionId: 'another' }),
      /requested thread/
    )
  }
)
nativeFixtureTest('Codex stop interrupts the exact turn while approval is pending', async (t) => {
  const options = fixture(t, 'stop')
  const abort = new AbortController()
  await assert.rejects(
    runCodex({
      ...options,
      signal: abort.signal,
      approve: () => {
        abort.abort()
        return new Promise(() => {})
      }
    }),
    { name: 'AbortError' }
  )
  const stop = options.log().at(-1)
  assert.equal(stop.method, 'turn/interrupt')
  assert.deepEqual(stop.params, { threadId: 'thread', turnId: 'turn' })
  await assert.rejects(runCodex({ ...options, signal: abort.signal }), { name: 'AbortError' })
})
nativeFixtureTest('Codex reports RPC errors, provider failures and premature exits', async (t) => {
  await assert.rejects(runCodex(fixture(t, 'bad')), /login required/)
  await assert.rejects(runCodex(fixture(t, 'error')), /model unavailable/)
  await assert.rejects(runCodex(fixture(t, 'exit')), /exited before/)
  await assert.rejects(runCodex({ ...fixture(t, 'missing'), executable: '/no/such/executable' }), {
    code: 'ENOENT'
  })
})

nativeFixtureTest(
  'Codex respects explicit, untrusted, managed and named permissions and falls back on legacy hosts',
  async (t) => {
    for (const name of ['strict', 'untrusted', 'managed', 'profile', 'legacy']) {
      const options = fixture(t, name)
      await runCodex(options)
      const thread = options.log().find((m) => m.method === 'thread/start')
      assert.equal(thread.params.cwd, options.cwd, name)
      assert.equal(thread.params.sandbox, undefined, name)
    }
  }
)

nativeFixtureTest(
  'Codex maps creator choices and typed answers serially and skips unsupported or secret requests',
  async (t) => {
    const options = fixture(t, 'question')
    const seen = []
    let pending = false
    await runCodex({
      ...options,
      ask: async (q) => {
        assert(!pending)
        pending = true
        seen.push(q)
        await new Promise((resolve) => setImmediate(resolve))
        pending = false
        return [['no'], ['Please show the revised draft.'], null][seen.length - 1]
      }
    })
    assert.deepEqual(
      seen.map((q) => q.prompt),
      ['Pick one', 'Any comments?', 'Next step?']
    )
    assert.deepEqual(seen[0], {
      title: 'Options',
      prompt: 'Pick one',
      choices: [{ label: 'yes', description: 'Proceed' }, { label: 'no' }],
      multiple: false
    })
    const { answers } = options.log().find((m) => m.id === 'i').result
    assert.deepEqual(answers.one.answers, ['no'])
    assert.deepEqual(answers.two.answers, ['Please show the revised draft.'])
    assert.match(answers.three.answers[0], /No user answer.*Question for you:/)
    assert.match(answers.secret.answers[0], /Do not ask for secrets/)
    assert.match(answers.oversize.answers[0], /No user answer.*ask_creator.*Question for you:/)
  }
)

nativeFixtureTest(
  'Sol distillation is a fresh ephemeral read-only thread without MCP or shell',
  async (t) => {
    const options = fixture(t, 'usage')
    await runCodex({ ...options, stage: 'distill', mcp: undefined, model: 'gpt-6.2-sol' })
    const [argv, ...messages] = options.log()
    assert.ok(argv.includes('features.shell_tool=false'))
    const { params } = messages.find((m) => m.method === 'thread/start')
    assert.equal(params.sandbox, 'read-only')
    assert.equal(params.ephemeral, true)
    assert.deepEqual(params.config.mcp_servers, { example: { enabled: false } })
  }
)

nativeFixtureTest(
  'Codex compacts a saved thread read-only without MCP servers or a user turn',
  async (t) => {
    const options = fixture(t, 'compact')
    const { executable, cwd, env, signal } = options
    assert.deepEqual(await compactCodex({ executable, cwd, env, signal, sessionId: 'thread' }), {})
    const messages = options.log().slice(1)
    const methods = messages.map((m) => m.method)
    assert.ok(methods.includes('thread/compact/start'))
    assert.ok(!methods.includes('turn/start'))
    const resume = messages.find((m) => m.method === 'thread/resume').params
    assert.equal(resume.threadId, 'thread')
    // The compaction turn runs no tools and leaves the thread's sandbox alone.
    assert.equal(resume.sandbox, undefined)
    assert.deepEqual(resume.config.mcp_servers, { example: { enabled: false } })
    assert.deepEqual(messages.find((m) => m.method === 'thread/compact/start').params, {
      threadId: 'thread'
    })
    const none = fixture(t, 'compact-none')
    await assert.rejects(compactCodex({ ...none, sessionId: 'thread' }), /did not compact/)
    await assert.rejects(compactCodex({ ...none, sessionId: undefined }), /no thread/)
  }
)

nativeFixtureTest(
  'Codex steers the running turn and confirms only what the model received',
  async (t) => {
    for (const [scenario, delivered] of [
      ['steer', true],
      ['steer-unread', false],
      ['steer-refused', false]
    ]) {
      const options = fixture(t, scenario)
      const text = []
      let steer, sent
      await runCodex({
        ...options,
        onText: (delta) => text.push(delta),
        onSteerable(send) {
          steer = send
          sent = send('Use the short cut', 'message-1')
        }
      })
      assert.equal(await sent, delivered, scenario)
      assert.equal(text.join('').includes('Changed'), delivered)
      assert.equal(await steer('Too late', 'message-2'), false)
      const requests = options.log().filter((m) => m.method === 'turn/steer')
      assert.equal(requests.length, 1)
      assert.deepEqual(requests[0].params, {
        threadId: 'thread',
        expectedTurnId: 'turn',
        clientUserMessageId: 'message-1',
        input: [{ type: 'text', text: 'Use the short cut', text_elements: [] }]
      })
    }
  }
)
