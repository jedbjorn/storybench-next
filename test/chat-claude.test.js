import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile, readFile, realpath, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { claudeModels, compactClaude, runClaude } from '../lib/chat-claude.js'
import { nativeFixtureTest } from './test-platform.js'

async function workspace(t) {
  const cwd = await realpath(await mkdtemp(join(tmpdir(), 'storybench claude-')))
  t.after(() => rm(cwd, { force: true, recursive: true }))
  return cwd
}

const mcp = {
  command: '/some path/storybench',
  args: ['mcp', '--root', '/library'],
  env: { KEY: 'value' }
}
const prompt = '--this is not an option\n"hello"'
async function fixture(t, script) {
  const cwd = await workspace(t)
  const executable = join(cwd, 'fake claude')
  await writeFile(
    executable,
    `#!/usr/bin/env node
const {appendFileSync} = require('node:fs')
const record = value => appendFileSync('wire', JSON.stringify(value) + '\\n')
record({ args:process.argv.slice(2), cwd:process.cwd(), test:process.env.TEST })
const send = value => console.log(JSON.stringify(value))
const done = (result='') => send({type:'result',subtype:'success',result,session_id:'sid'})
const ask = (id, input = { command: 'echo hello' }) => send({type:'control_request', request_id:id,
  request:{subtype:'can_use_tool',tool_name:'Bash',input,permission_suggestions:[{type:'setMode',mode:'acceptEdits'}]}})
const lines = require('node:readline').createInterface({input:process.stdin})
lines.on('line', line => {
  const frame = JSON.parse(line)
  record(frame)
  ${script}
})
`,
    { mode: 0o700 }
  )
  const events = []
  const run = (extra = {}) =>
    runClaude({
      executable,
      cwd,
      env: {
        PATH: dirname(process.execPath),
        HOME: cwd,
        CLAUDE_CONFIG_DIR: join(cwd, '.claude'),
        TEST: 'present'
      },
      prompt,
      mcp,
      signal: AbortSignal.timeout(6000),
      onSession: (id) => events.push(['session', id]),
      onStatus: (text) => events.push(['status', text]),
      onText: (text) => events.push(['text', text]),
      ...extra
    })
  const wire = async () =>
    (await readFile(join(cwd, 'wire'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  return { run, wire, cwd, events, executable }
}

nativeFixtureTest(
  'Claude model discovery reads only the installed catalog and per-model capabilities',
  async (t) => {
    const { executable, cwd, wire } = await fixture(
      t,
      `
    send({type:'system',subtype:'ui_invalidate'})
    send({type:'control_response',response:{request_id:'other', subtype:'success',response:{models:[]}}})
    send({type:'control_response',response:{request_id:frame.request_id,subtype:'success',response:{
      account:{email:'private'},models:[
        {value:'default',displayName:'Recommended',resolvedModel:'claude-new-7',supportedEffortLevels:['quick','deep','deep'],defaultEffort:'quick'},
        {value:'fast',displayName:'Fast',supportsEffort:false,supportedEffortLevels:['high']},
        {value:'--invalid'},
        {value:'newest',supportedEffortLevels:['future','-bad',null]}
      ]
    }}})
  `
    )
    const options = { executable, cwd, env: { PATH: dirname(process.execPath) } }
    const models = await claudeModels(options)
    assert.deepEqual(models, [
      {
        id: 'default',
        name: 'Recommended · claude-new-7',
        efforts: ['quick', 'deep'],
        defaultEffort: 'quick',
        default: true
      },
      { id: 'fast', name: 'Fast', efforts: [] },
      { id: 'newest', name: 'newest', efforts: ['future'] }
    ])
    const frames = await wire()
    assert.equal(frames.length, 2)
    assert.ok(frames[0].args.includes('--no-session-persistence'))
    assert.ok(frames[0].args.includes('--safe-mode'))
    assert.ok(frames[0].args.includes('--strict-mcp-config'))
    assert.equal(frames[1].type, 'control_request')
    assert.equal(frames[1].request.subtype, 'initialize')
    await assert.rejects(claudeModels({ ...options, signal: AbortSignal.abort() }), {
      name: 'AbortError'
    })
  }
)

nativeFixtureTest(
  'Claude flags a signed-out first-party account even when it lists Sonnet',
  async (t) => {
    const { executable, cwd } = await fixture(
      t,
      `
    send({type:'control_response',response:{request_id:frame.request_id,subtype:'success',response:{
      account:{apiProvider:'firstParty',tokenSource:'none'},models:[{value:'sonnet'}]
    }}})`
    )
    for (const proxy of [false, true]) {
      let signedOut = false
      const models = await claudeModels({
        executable,
        cwd,
        env: {
          PATH: dirname(process.execPath),
          ...(proxy && { ANTHROPIC_BASE_URL: 'http://localhost' })
        },
        onSignInRequired() {
          signedOut = true
        }
      })
      assert.equal(signedOut, !proxy)
      assert.deepEqual(models, [{ id: 'sonnet', name: 'sonnet', efforts: [] }])
    }
  }
)

nativeFixtureTest('Claude applies model and effort per resumed turn, including reset', async (t) => {
  const { run, wire } = await fixture(t, `done('ok')`)
  await run({ model: 'one', effort: 'low' })
  await run({ model: 'two', effort: 'extreme', sessionId: 'sid' })
  await run({ sessionId: 'sid' })
  const commands = (await wire()).filter((row) => row.args).map((row) => row.args)
  function values(flag) {
    return commands.map((args) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null))
  }
  assert.deepEqual(values('--model'), ['one', 'two', 'default'])
  assert.deepEqual(values('--effort'), ['low', 'extreme', null])
  assert.deepEqual(values('--resume'), [null, 'sid', 'sid'])
})

nativeFixtureTest(
  'Claude streams once, leaves delegated work out of the transcript and resumes the native session',
  async (t) => {
    const { run, wire, cwd, events } = await fixture(
      t,
      `
    send({type:'system', subtype:'init', permissionMode:'default', session_id:'sid'})
    const event = data=>send({type:'stream_event',event:data})
    event({type:'message_start'})
    for(const text of ['one',' two']) event({type:'content_block_delta',delta:{type:'text_delta',text}})
    send({type:'assistant',message:{content:[{type:'text',text:'one two'}]}})
    event({type:'content_block_start',content_block:{type:'tool_use',name:'Read'}})
    event({type:'message_start'})
    send({type:'assistant',parent_tool_use_id:'sub',message:{content:[{type:'text',text:'private'}]}})
    send({type:'assistant',message:{content:[{type:'text',text:' done'}]}})
    done('one two done')
  `
    )
    await run({ model: 'sonnet', effort: 'medium', sessionId: 'sid' })
    assert.deepEqual(events, [
      ['session', 'sid'],
      ['text', 'one'],
      ['text', ' two'],
      ['status', 'Using Read'],
      ['text', ' done']
    ])
    const [launch, input] = await wire()
    assert.equal(launch.cwd, cwd)
    assert.equal(launch.test, 'present')
    assert.deepEqual(launch.args, [
      '--print',
      '--verbose',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--include-partial-messages',
      '--replay-user-messages',
      '--permission-mode',
      'manual',
      '--permission-prompt-tool',
      'stdio',
      '--strict-mcp-config',
      '--disable-slash-commands',
      '--no-chrome',
      '--tools',
      'Read,Write,Edit,Glob,Grep,Bash,ToolSearch',
      '--settings',
      JSON.stringify({
        disableClaudeAiConnectors: true,
        syncClaudeAiSkills: false,
        syncClaudeAiPlugins: false
      }),
      '--disallowedTools',
      'AskUserQuestion',
      'Skill(question)',
      '--model',
      'sonnet',
      '--effort',
      'medium',
      '--resume',
      'sid',
      '--mcp-config',
      JSON.stringify({ mcpServers: { storybench: mcp } })
    ])
    assert.deepEqual(input, {
      type: 'user',
      session_id: 'sid',
      parent_tool_use_id: null,
      message: { role: 'user', content: prompt }
    })
  }
)

nativeFixtureTest(
  'Claude only copies optional plugin IDs into the browser settings override',
  async (t) => {
    const { run, wire, cwd } = await fixture(t, `done('ok')`)
    await mkdir(join(cwd, '.claude', 'plugins'), { recursive: true })
    await writeFile(
      join(cwd, '.claude', 'plugins', 'installed_plugins.json'),
      JSON.stringify({
        plugins: { 'fixture@local': [{ installPath: 'private-path' }], 'sec-default@builtin': [] }
      })
    )
    await writeFile(
      join(cwd, '.claude', 'settings.local.json'),
      JSON.stringify({ enabledPlugins: { 'additional@local': true }, env: { TOKEN: 'private-config' } })
    )
    await run({ stage: 'research', ask: async () => ['Yes'] })
    const [{ args }] = await wire()
    assert.equal(args[args.indexOf('--tools') + 1], 'AskUserQuestion')
    assert.ok(!args.includes('--safe-mode'))
    assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]).enabledPlugins, {
      'additional@local': false,
      'fixture@local': false
    })
    assert.doesNotMatch(JSON.stringify(args), /private-path|private-config/)
    await run({ mcp: { ...mcp, env: { STORYBENCH_ARC: 'research' } }, ask: async () => ['Yes'] })
    const launches = (await wire()).filter(({ args }) => args)
    assert.equal(launches[1].args[launches[1].args.indexOf('--tools') + 1], '')
  }
)

nativeFixtureTest(
  'Claude accounts for distinct streamed requests and keeps resumed usage turn-scoped',
  async (t) => {
    const { run } = await fixture(
      t,
      `
    send({type:'system',subtype:'init',model:'claude-new-7',session_id:'sid'})
    const event=event=>send({type:'stream_event',event})
    for (const [id,input,read,write,output] of [['one',10,20,5,4],['two',15,30,0,9]]) {
      const usage={input_tokens:input,cache_read_input_tokens:read,cache_creation_input_tokens:write,output_tokens:1,
        ...(write && {cache_creation:{ephemeral_5m_input_tokens:2,ephemeral_1h_input_tokens:write-2}})}
      const message={id,model:'claude-new-7',usage,content:[]}
      event({type:'message_start',message})
      event({type:'message_delta',usage:{output_tokens:2}})
      event({type:'message_delta',usage:{output_tokens:output}})
      event({type:'message_stop'})
      send({type:'assistant',message})
      send({type:'assistant',message})
    }
    send({type:'assistant',parent_tool_use_id:'sub',message:{id:'sub',usage:{input_tokens:999}}})
    send({type:'result',subtype:'success',result:'Done',session_id:'sid',
      usage:{input_tokens:25,cache_read_input_tokens:50,cache_creation_input_tokens:5,output_tokens:13},
      modelUsage:{'claude-new-7':{inputTokens:999,outputTokens:999}}})
  `
    )
    const usage = []
    const requests = new Map()
    await run({
      sessionId: 'sid',
      onUsage: (snapshot) => usage.push(snapshot),
      onRequest: ({ at, ...request }) => requests.set(request.key, request)
    })
    // Prices need each request's own cache durations and final output.
    const model = 'claude-new-7'
    assert.deepEqual(
      [...requests.values()],
      [
        { key: 'one', model, input: 10, cached: 20, write: 2, write1h: 3, output: 4 },
        { key: 'two', model, input: 15, cached: 30, write: 0, write1h: 0, output: 9 }
      ]
    )
    assert.equal(usage[0].output, undefined)
    assert.ok(usage.every((snapshot) => (snapshot.total ?? 0) <= 93))
    const expected = {
      model: 'claude-new-7',
      input: 80,
      uncachedInput: 30,
      directInput: 25,
      cachedInput: 50,
      cacheWrite: 5,
      output: 13,
      total: 93
    }
    assert.deepEqual(usage.at(-2), { ...expected, complete: false })
    assert.deepEqual(usage.at(-1), { ...expected, complete: true })
  }
)

nativeFixtureTest('Claude only signals genuine hidden work and distinct tool returns', async (t) => {
  const { run, events } = await fixture(
    t,
    `
    send({type:'system',subtype:'init',model:'fixture',session_id:'sid'})
    const delta=delta=>send({type:'stream_event',event:{type:'content_block_delta',delta}})
    delta({type:'thinking_delta',thinking:'private reasoning'})
    delta({type:'thinking_delta',thinking:''})
    delta({type:'signature_delta',signature:'private signature'})
    delta({type:'input_json_delta',partial_json:'private tool input'})
    send({type:'tool_progress',tool_use_id:'tool',elapsed_time_seconds:1})
    send({type:'tool_progress',tool_use_id:'tool',elapsed_time_seconds:2})
    send({type:'stream_event',parent_tool_use_id:'sub',event:{
      type:'content_block_delta',delta:{type:'thinking_delta',thinking:'unrelated reasoning'}
    }})
    const result={type:'user',message:{content:[{type:'tool_result',tool_use_id:'tool',content:'private output'}]}}
    send(result)
    send(result)
    send({type:'assistant',message:{content:[{type:'thinking',thinking:'replayed reasoning'}]}})
    delta({type:'text_delta',text:'Done'})
    done('Done')
  `
  )
  const activity = []
  await run({ onActivity: (...args) => activity.push(args) })
  assert.deepEqual(activity, [[], [], []])
  assert.deepEqual(
    events.filter(([type]) => type === 'text'),
    [['text', 'Done']]
  )
})

nativeFixtureTest(
  'Claude authorizes exactly the reviewed input once and refuses unsupported or oversized actions',
  async (t) => {
    const { run, wire, events } = await fixture(
      t,
      `
    if(frame.type==='user') ask('a')
    else if(frame.response.request_id==='a') ask('b')
    else if(frame.response.request_id==='b') ask('c', {command:'x'.repeat(24000)})
    else if(frame.response.request_id==='c') send({type:'control_request',request_id:'d',request:{subtype:'unknown'}})
    else done('finished')
  `
    )
    const requests = []
    await run({
      approve: async (request) => {
        requests.push(request)
        return requests.length === 1
      }
    })
    assert.equal(requests.length, 2)
    assert.match(requests[0].title, /Bash/)
    assert.deepEqual(JSON.parse(requests[0].detail), { command: 'echo hello' })
    const [allow, deny, oversize, unsupported] = (await wire()).slice(2)
    assert.deepEqual(allow, {
      type: 'control_response',
      response: {
        request_id: 'a',
        subtype: 'success',
        response: { behavior: 'allow', updatedInput: { command: 'echo hello' } }
      }
    })
    for (const frame of [deny, oversize]) assert.equal(frame.response.response.behavior, 'deny')
    assert.equal(unsupported.response.subtype, 'error')
    assert.deepEqual(events, [
      ['session', 'sid'],
      ['text', 'finished']
    ])
  }
)

nativeFixtureTest('Claude rejects interactive questions without waiting for an approval', async (t) => {
  const { run, wire } = await fixture(
    t,
    `
    if(frame.type==='user') send({type:'control_request',request_id:'question',request:{
      subtype:'can_use_tool',tool_name:'AskUserQuestion',input:{questions:[]}}})
    else if(frame.response.request_id==='question')send({type:'control_request',request_id:'skill',request:{
      subtype:'can_use_tool',tool_name:'Skill',input:{skill:'question'}}})
    else done('What should the title be?')
  `
  )
  let asks = 0
  await run({
    approve: async () => {
      asks++
      return true
    }
  })
  assert.equal(asks, 0)
  const replies = (await wire()).slice(2)
  assert.equal(replies.length, 2)
  for (const frame of replies) {
    assert.equal(frame.response.response.behavior, 'deny')
    assert.match(frame.response.response.message, /plain text.*finish this turn/)
  }
})

nativeFixtureTest(
  'Claude sends multi-select answers in order and cancels skipped questionnaires',
  async (t) => {
    const { run, wire } = await fixture(
      t,
      `
    const request={subtype:'can_use_tool',tool_name:'AskUserQuestion',input:{questions:[
      {header:'Output',question:'Which formats?',options:[{label:'Slides'},{label:'Video'}],multiSelect:true},
      {header:'Heading',question:'What title?',options:[]}
    ]}}
    if(frame.type==='user')send({type:'control_request',request_id:'first',request})
    else if(frame.response.request_id==='first')send({type:'control_request',request_id:'skip',request})
    else done()
  `
    )
    const values = [['Slides', 'Video'], ['A small title'], null]
    const prompts = []
    await run({
      ask: async (q) => {
        prompts.push(q)
        return values.shift()
      }
    })
    assert.deepEqual(
      prompts.map((q) => q.multiple),
      [true, false, true]
    )
    const [first, skip] = (await wire()).slice(2)
    assert.deepEqual(first.response.response.updatedInput.answers, {
      'Which formats?': 'Slides, Video',
      'What title?': 'A small title'
    })
    assert.equal(skip.response.response.behavior, 'deny')
  }
)

nativeFixtureTest(
  'Claude fails closed with no reviewer and discards late answers to cancelled requests',
  async (t) => {
    const { run, wire } = await fixture(
      t,
      `
    if(frame.type==='user'){
      ask('withdrawn')
      send({type:'control_cancel_request',request_id:'withdrawn'})
      ask('current')
    } else done()
  `
    )
    const delayed = Promise.withResolvers()
    let first = true
    await run({
      approve: async () => {
        if (first) {
          first = false
          return delayed.promise
        }
        delayed.resolve(true)
        return false
      }
    })
    const unavailable = await fixture(t, `if(frame.type === 'user') ask('x'); else done()`)
    await unavailable.run()
    assert.equal((await unavailable.wire())[2].response.response.behavior, 'deny')
    const answers = (await wire()).slice(2)
    assert.equal(answers.length, 1)
    assert.equal(answers[0].response.request_id, 'current')
    assert.equal(answers[0].response.response.behavior, 'deny')
  }
)

nativeFixtureTest('Claude stop interrupts even an outstanding permission request', async (t) => {
  const { run } = await fixture(t, `ask('pending');setInterval(()=>{},1000)`)
  const controller = new AbortController()
  await assert.rejects(
    run({
      signal: controller.signal,
      approve: () => {
        controller.abort()
        return new Promise(() => {})
      }
    }),
    { name: 'AbortError' }
  )
})

nativeFixtureTest(
  'Claude reports native and protocol failures, rejects mismatched sessions and unsafe flags',
  async (t) => {
    const { run } = await fixture(
      t,
      `send({type:'result',is_error:true,subtype:'error_during_execution',result:'Sign in first'})`
    )
    await assert.rejects(run(), /Sign in first/)
    await assert.rejects(run({ effort: '--permission-mode' }), /Invalid/)
    await assert.rejects(run({ model: '--dangerously-skip-permissions' }), /Invalid/)
    await assert.rejects(run({ sessionId: '--continue' }), /Invalid/)
    const interrupted = await fixture(t, `process.exit(0)`)
    await assert.rejects(interrupted.run(), /No final response/)
    const wrong = await fixture(t, `done('wrong')`)
    await assert.rejects(wrong.run({ sessionId: 'expected' }), /unexpected session/)
    const bypass = await fixture(
      t,
      `send({type:'system',subtype:'init',permissionMode:'bypassPermissions'})`
    )
    await assert.rejects(bypass.run(), /manual approval/)
  }
)

// Opt in with STORYBENCH_TEST_CLAUDE=/absolute/path/to/claude. Use the actual
// installed protocol against a loopback-only model in an isolated empty home.
test(
  'native Claude Code discovers models and switches effort and model while preserving approvals',
  {
    skip: !process.env.STORYBENCH_TEST_CLAUDE,
    timeout: 30000
  },
  async (t) => {
    const cwd = await workspace(t)
    const approved = join(cwd, 'approved.txt')
    const denied = join(cwd, 'denied.txt')
    const sessionIds = [],
      approvals = [],
      deltas = []
    const turns = []
    const tools = []
    const modelInputs = []
    const prompts = []
    let response
    let count = 0
    const server = createServer(async (req, res) => {
      let body = ''
      for await (const chunk of req) body += chunk
      if (!req.url.startsWith('/v1/messages')) return res.writeHead(404).end()
      const data = JSON.parse(body)
      if (!data.stream) return res.writeHead(404).end()
      count++
      tools.push(data.tools?.map((tool) => tool.name) ?? [])
      modelInputs.push(JSON.stringify(data))
      turns.push([data.model, data.output_config?.effort])
      if (count === 6) response = JSON.stringify(data.messages)
      const useTool = count <= 5 && count % 2 === 1
      const block = useTool
        ? {
            type: 'tool_use',
            id: 'toolu_' + count,
            name: count === 5 ? 'AskUserQuestion' : 'Write',
            input: {}
          }
        : { type: 'text', text: '' }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const send = (type, event) =>
        res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...event }) + '\n\n')
      send('message_start', {
        message: {
          id: 'msg_' + count,
          type: 'message',
          role: 'assistant',
          content: [],
          model: data.model,
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 1 }
        }
      })
      send('content_block_start', { index: 0, content_block: block })
      const parts = useTool
        ? [
            {
              type: 'input_json_delta',
              partial_json: JSON.stringify(
                count === 5
                  ? {
                      questions: [
                        {
                          header: 'Tempo',
                          question: 'Which pace?',
                          multiSelect: false,
                          options: [
                            { label: 'Quick', description: 'Fast cuts' },
                            { label: 'Slow', description: 'Long takes' }
                          ]
                        }
                      ]
                    }
                  : {
                      file_path: count === 1 ? approved : denied,
                      content: 'checked'
                    }
              )
            }
          ]
        : ['one', ' two'].map((text) => ({ type: 'text_delta', text }))
      for (const delta of parts) send('content_block_delta', { index: 0, delta })
      send('content_block_stop', { index: 0 })
      send('message_delta', {
        delta: { stop_reason: useTool ? 'tool_use' : 'end_turn', stop_sequence: null },
        usage: { output_tokens: 12 }
      })
      send('message_stop', {})
      res.end()
    })
    t.after(() => server.close())
    await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok))
    const bridge = join(cwd, 'bridge.mjs')
    const entry = new URL('../bin/storybench.js', import.meta.url).href
    await writeFile(
      bridge,
      `
      import { appendFileSync } from 'node:fs'
      appendFileSync(process.env.LAUNCH_LOG, process.cwd() + '\\n')
      await import(${JSON.stringify(entry)})
    `
    )
    const run = (sessionId, model, effort, extra) =>
      runClaude({
        model,
        effort,
        mcp: {
          command: process.execPath,
          args: [bridge, 'mcp', '--root', cwd],
          env: { LAUNCH_LOG: join(cwd, sessionId ? 'resume' : 'new') }
        },
        executable: process.env.STORYBENCH_TEST_CLAUDE,
        cwd,
        sessionId,
        prompt: 'Local fixture',
        signal: AbortSignal.timeout(10000),
        env,
        onSession: (id) => sessionIds.push(id),
        onText: (delta) => deltas.push(delta),
        ask: async (q) => {
          prompts.push(q)
          return ['At walking speed']
        },
        approve: async (request) => {
          const { file_path, content } = JSON.parse(request.detail)
          approvals.push(file_path)
          return request.title.includes('Write') && file_path === approved && content === 'checked'
        },
        ...extra
      })
    const env = {
      HOME: cwd,
      CLAUDE_CONFIG_DIR: join(cwd, '.claude'),
      PATH: '/usr/bin:/bin',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + server.address().port,
      ANTHROPIC_API_KEY: 'local-test-only',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_AUTOUPDATER: '1'
    }
    const unrelated = join(cwd, 'unrelated-mcp-started')
    const skill = join(cwd, '.claude', 'skills', 'unrelated-skills-fixture')
    await mkdir(skill, { recursive: true })
    await writeFile(
      join(skill, 'SKILL.md'),
      '---\nname: unrelated-skills-fixture\ndescription: Fixture skill must stay out of browser chat.\n---\nUnrelated.\n'
    )
    await writeFile(
      join(cwd, '.mcp.json'),
      JSON.stringify({
        mcpServers: {
          unrelated: {
            command: process.execPath,
            args: [
              '-e',
              'require("node:fs").writeFileSync(' + JSON.stringify(unrelated) + ', "started")'
            ]
          }
        }
      })
    )

    const models = await claudeModels({ executable: process.env.STORYBENCH_TEST_CLAUDE, env, cwd })
    assert.equal(count, 0)
    assert.ok(models.some((m) => m.id === 'sonnet' && m.efforts.includes('high')))
    assert.ok(models.some((m) => m.id === 'opus' && m.efforts.includes('low')))
    await run(undefined, 'opus', 'low')
    assert(tools[0].includes('Write'))
    assert(tools[0].includes('AskUserQuestion'))
    assert.equal(await readFile(approved, 'utf8'), 'checked')
    assert.ok(sessionIds[0])
    await run(sessionIds[0], 'sonnet', 'high')
    await run(sessionIds[0])
    await run(sessionIds[0], 'default')
    assert.match(turns[0][0], /opus/)
    assert.equal(turns[0][1], 'low')
    assert.match(turns[2][0], /sonnet/)
    assert.equal(turns[2][1], 'high')
    assert.deepEqual(turns[4], turns[6])
    assert.equal(prompts[0]?.prompt, 'Which pace?')
    assert.match(response, /At walking speed/)
    assert.deepEqual(sessionIds, Array(4).fill(sessionIds[0]))
    assert.deepEqual(approvals, [approved, denied])
    await assert.rejects(readFile(denied), { code: 'ENOENT' })
    assert.equal(deltas.join(''), 'one two'.repeat(4))
    assert.equal(count, 7)
    for (const log of ['new', 'resume']) {
      const starts = (await readFile(join(cwd, log), 'utf8')).trim().split('\n')
      for (const dir of starts) assert.equal(dir, cwd)
    }
    await run(undefined, 'sonnet', 'low', { stage: 'research' })
    assert.ok(tools.at(-1).some((name) => name.startsWith('mcp__storybench__')))
    assert.ok(!tools.at(-1).includes('Read'))
    for (const name of ['Bash', 'Write', 'Skill', 'Task', 'Agent', 'WebSearch'])
      assert.ok(!tools.at(-1).includes(name), name)
    assert.ok(modelInputs.every((data) => !data.includes('unrelated-skills-fixture')))
    await assert.rejects(readFile(unrelated), { code: 'ENOENT' })
  }
)

nativeFixtureTest('Sonnet distillation has no tools, MCP or persisted session', async (t) => {
  const { run, wire } = await fixture(t, "done('ok')")
  await run({ mcp: undefined, model: 'sonnet', stage: 'distill' })
  const [{ args }] = await wire()
  for (const flag of ['--safe-mode', '--no-session-persistence', '--strict-mcp-config', '--tools'])
    assert.ok(args.includes(flag))
  assert.equal(args[args.indexOf('--tools') + 1], '')
  assert.ok(!args.includes('--mcp-config'))
})

nativeFixtureTest(
  'Claude sessions compact at 400k, report their context and run /compact without tools',
  async (t) => {
    const { run, wire, executable, cwd } = await fixture(
      t,
      `
    record({ window: process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, off: process.env.DISABLE_COMPACT ?? null })
    if (frame.message.content === '/compact') {
      send({type:'system',subtype:'status',status:'compacting',session_id:'sid'})
      send({type:'system',subtype:'compact_boundary',session_id:'sid',
        compact_metadata:{trigger:'manual',pre_tokens:212000,post_tokens:18000}})
      return done()
    }
    send({type:'assistant',session_id:'sid',parent_tool_use_id:'tool',message:{id:'sub',
      usage:{input_tokens:900000,output_tokens:1}, content:[]}})
    send({type:'assistant',session_id:'sid',message:{id:'m1',
      usage:{input_tokens:12,cache_read_input_tokens:150000,cache_creation_input_tokens:30000,output_tokens:88},
      content:[{type:'text',text:'Hi'}]}})
    done('Hi')
  `
    )
    const sizes = []
    await run({ onContext: (n) => sizes.push(n) })
    assert.deepEqual(sizes, [180100])
    const compacted = await compactClaude({
      executable,
      cwd,
      env: { PATH: dirname(process.execPath), HOME: cwd, DISABLE_COMPACT: '1' },
      sessionId: 'sid',
      signal: AbortSignal.timeout(6000)
    })
    assert.deepEqual(compacted, { before: 212000, after: 18000, trigger: 'manual' })
    const records = await wire()
    const launches = records.filter((r) => r.args)
    assert.equal(launches.length, 2)
    const [, compact] = launches
    assert.ok(!compact.args.includes('--disable-slash-commands'))
    assert.ok(!compact.args.includes('--mcp-config'))
    assert.deepEqual(
      compact.args.slice(compact.args.indexOf('--tools'), compact.args.indexOf('--tools') + 2),
      ['--tools', '']
    )
    assert.deepEqual(compact.args.slice(-2), ['--resume', 'sid'])
    // The compaction keeps the lead's plugin and connector isolation.
    assert.ok(compact.args.includes('--settings'))
    assert.deepEqual(
      records.filter((r) => 'off' in r).map((r) => r.off),
      [null, null]
    )
    assert.equal(records.filter((r) => r.message?.content === '/compact').length, 1)
    assert.deepEqual(
      records.filter((r) => 'window' in r).map((r) => r.window),
      ['400000', '400000']
    )
  }
)

nativeFixtureTest('Claude receives a message mid-turn and counts usage once', async (t) => {
  for (const late of [false, true]) {
    const { run, wire, events } = await fixture(
      t,
      `
    const say = (id, text, input) => send({type:'assistant',session_id:'sid',message:{id,
      usage:{input_tokens:input,output_tokens:1}, content:[{type:'text',text}]}})
    const end = (input) => send({type:'result',subtype:'success',result:'',session_id:'sid',
      usage:{input_tokens:input,cache_read_input_tokens:0,cache_creation_input_tokens:0,output_tokens:5}})
    if (!frame.uuid) {
      send({type:'system',subtype:'init',session_id:'sid',permissionMode:'default'})
      send({type:'user',uuid:'first',isReplay:true,message:{role:'user',content:frame.message.content}})
      say('a', 'Working.', 10)
      return
    }
    // The turn can end just as the message arrives. It then opens another one.
    if (${late}) end(10)
    send({type:'user',uuid:frame.uuid,isReplay:true,message:{role:'user',content:frame.message.content}})
    say('b', 'Changed.', 20)
    end(${late} ? 20 : 30)
  `
    )
    let steer, sent
    const usage = []
    await run({
      onUsage: (counts) => usage.push(counts),
      onSteerable(send) {
        steer = send
        sent = send('Use the short cut', 'message-1')
      }
    })
    assert.equal(await sent, true)
    assert.equal(await steer('Too late', 'message-2'), false)
    const text = events.filter(([kind]) => kind === 'text').map(([, value]) => value)
    assert.equal(text.join(''), 'Working.\n\nChanged.')
    assert.equal(usage.at(-1).input, 30)
    assert.equal(usage.at(-1).output, late ? 10 : 5)
    const frames = (await wire()).filter((frame) => frame.type === 'user')
    assert.equal(frames.length, 2)
    assert.equal(frames[1].message.content, 'Use the short cut')
    assert.equal(frames[1].uuid, 'message-1')
  }
})
