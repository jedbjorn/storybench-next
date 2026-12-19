import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createMcp } from '../lib/mcp.js'
import { readArcState } from '../lib/arc-store.js'
import { start } from '../lib/server.js'
import { Store } from '../lib/store.js'
import { fixtureClient } from './test-platform.js'

const client = () => new Client({ name: 'browser-tool-fixture', version: '1' })
const names = (tools) => tools.map(({ name }) => name).sort()
const size = (tools) => ({ tools: tools.length, bytes: Buffer.byteLength(JSON.stringify(tools)) })
const token = randomUUID()
const lead = { STORYBENCH_TURN: token, STORYBENCH_ITERATION: '1' }
const worker = { STORYBENCH_WORKER: '1', STORYBENCH_ASK: token, STORYBENCH_CHAT_MODE: 'video' }
const modes = {
  unfiltered: lead,
  video: { ...lead, STORYBENCH_CHAT_MODE: 'video', STORYBENCH_CHAT_PAGE: 'story' },
  slides: { STORYBENCH_TURN: token, STORYBENCH_CHAT_MODE: 'slides', STORYBENCH_CHAT_PAGE: 'story' },
  deckOptions: { STORYBENCH_TURN: token, STORYBENCH_CHAT_MODE: 'slides', STORYBENCH_CHAT_PAGE: 'arcs' },
  arcs: { ...lead, STORYBENCH_CHAT_MODE: 'video', STORYBENCH_CHAT_PAGE: 'arcs' },
  worker,
  transcriptArcs: {
    ...worker,
    STORYBENCH_ITERATION_STAGE: 'research',
    STORYBENCH_ARC: 'research',
    STORYBENCH_ARC_BRIEF: 'fixture-arcs'
  },
  visualArcs: { ...worker, STORYBENCH_ITERATION_STAGE: 'research', STORYBENCH_ARC: 'visual' },
  designArcs: {
    ...worker,
    STORYBENCH_ITERATION_STAGE: 'design',
    STORYBENCH_ARC: 'escalate',
    STORYBENCH_ARC_BRIEF: 'fixture-arcs'
  }
}
const scopeKeys = [...new Set(Object.values(modes).flatMap(Object.keys)), 'STORYBENCH_GLANCE']

async function catalogue(root, projectId, scope) {
  const saved = new Map(scopeKeys.map((key) => [key, process.env[key]]))
  let server
  try {
    for (const key of scopeKeys) delete process.env[key]
    Object.assign(process.env, scope)
    server = createMcp(root, projectId)
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
  const [a, b] = InMemoryTransport.createLinkedPair()
  const connection = client()
  try {
    await server.connect(a)
    await connection.connect(b)
    return (await connection.listTools()).tools
  } finally {
    await connection.close()
    await server.close()
  }
}

async function temporary(t, beforeRemove) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'storybench-browser-tools-')))
  t.after(async () => {
    await beforeRemove?.()
    await rm(home, { force: true, recursive: true })
  })
  return home
}

test('browser leads and Arc workers advertise their scoped Storybench tools', async (t) => {
  const root = join(await temporary(t), 'Library')
  const { id } = await new Store(root).create({ name: 'Fixture production', template: 'walkthrough' })
  const tools = {}
  for (const [mode, scope] of Object.entries(modes)) tools[mode] = await catalogue(root, id, scope)
  const lists = Object.fromEntries(Object.entries(tools).map(([mode, list]) => [mode, names(list)]))
  for (const list of Object.values(lists)) assert.ok(!list.includes('create_production'))
  assert.ok(lists.unfiltered.includes('workspace_overview'))
  assert.ok(!lists.video.includes('workspace_overview'))
  assert.ok(
    !lists.video.includes('render_video') &&
      lists.video.includes('manual_video') &&
      lists.video.includes('video_review')
  )
  assert.ok(lists.slides.includes('video_transcript') && lists.slides.includes('pipeline_skill'))
  assert.ok(!lists.slides.includes('render_video') && !lists.slides.includes('video_scout'))
  for (const mode of ['unfiltered', 'slides', 'deckOptions', 'video', 'arcs'])
    assert.ok(lists[mode].includes('record_posture'))
  assert.ok(!lists.worker.includes('record_posture'))
  assert.ok(lists.unfiltered.includes('import_source') && !lists.worker.includes('import_source'))
  for (const [mode, list] of Object.entries(lists)) {
    assert.equal(
      list.includes('record_observation'),
      ['slides', 'deckOptions', 'video', 'arcs'].includes(mode)
    )
    assert.equal(list.includes('story_options'), ['slides', 'deckOptions'].includes(mode))
  }
  assert.deepEqual(lists.deckOptions, [
    'ask_creator',
    'pipeline_skill',
    'project_context',
    'record_observation',
    'record_posture',
    'story_options'
  ])
  assert.deepEqual(lists.arcs, [
    'agent_status',
    'ask_creator',
    'available_agents',
    'cancel_agent',
    'delegate_iteration',
    'delegation_plan',
    'pipeline_skill',
    'project_context',
    'record_observation',
    'record_posture',
    'video_arcs',
    'video_ingest',
    'wait_for_workers'
  ])
  assert.deepEqual(lists.transcriptArcs, [
    'project_context',
    'video_arcs',
    'video_brief',
    'video_transcript'
  ])
  assert.deepEqual(lists.visualArcs, ['project_context', 'video_arcs', 'video_scout'])
  assert.deepEqual(lists.designArcs, ['project_context', 'video_arcs', 'video_brief'])
  const properties = (mode, name) =>
    tools[mode].find((item) => item.name === name).inputSchema.properties
  for (const mode of Object.keys(tools))
    assert.ok(properties(mode, 'project_context').scope.enum.includes('postures'))
  assert.equal(properties('transcriptArcs', 'video_arcs').documents.minItems, 2)
  assert.equal(properties('transcriptArcs', 'video_brief').brief.const, 'fixture-arcs')
  assert.equal(properties('visualArcs', 'video_scout').sources, undefined)
  assert.equal(properties('designArcs', 'video_brief').change, undefined)
  const metrics = Object.fromEntries(Object.entries(tools).map(([mode, items]) => [mode, size(items)]))
  assert.ok(metrics.arcs.bytes < metrics.slides.bytes && metrics.slides.bytes < metrics.video.bytes)
  assert.ok(metrics.video.bytes < metrics.unfiltered.bytes * 0.65)
  t.diagnostic('Storybench tools/list counts and serialized UTF-8 bytes ' + JSON.stringify(metrics))
})

const pitch = (title, first) => `# ${title}

## TLDR Summary
Explain the edit around a concrete example.

## Open
${first}

## Beats
- Show the initial design decision.
- Explain the consequences for the audience.

## Close
Summarize what the audience can reuse.

## Why this arc
It connects the change to a practical outcome.
`

test('a sidebar Arc request launches a scoped worker and saves its pitches without choosing or rendering', async (t) => {
  let app
  const home = await temporary(t, async () => {
    if (!app) return
    app.server.closeAllConnections()
    await new Promise((resolve) => app.server.close(resolve))
  })
  const model = 'fixture-model'
  await fixtureClient(home, 'codex')
  let projectId
  const observed = []
  app = await start(join(home, 'Library'), 0, {
    home,
    env: { PATH: home, HOME: home },
    listModels: async () => [{ id: model, name: 'Fixture model' }],
    runAgent: async (run) => {
      run.onSession('browser-tool-fixture')
      const connection = client()
      try {
        await connection.connect(new StdioClientTransport(run.mcp))
        observed.push({ stage: run.stage, tools: names((await connection.listTools()).tools) })
        const call = async (name, args = {}) => {
          const result = await connection.callTool({ name, arguments: { projectId, ...args } })
          assert.ok(!result.isError, result.content[0]?.text)
          return JSON.parse(result.content[0].text)
        }
        if (run.stage) {
          const decisions = await call('project_context', { scope: 'postures', topic: 'Voice' })
          assert.equal(decisions.items[0].decision, 'Use plain language.')
          const { items } = await call('video_transcript', {
            transcript: 'Source/transcript.json',
            view: 'words'
          })
          assert.equal(items[0].word, 'Example')
          await call('video_brief', {
            brief: 'fixture-arcs',
            transcript: 'Source/transcript.json',
            change: {
              entries: [
                {
                  kind: 'claim',
                  text: 'Start with the example.',
                  cite: [{ start: 0.5, end: 1.5, quote: 'Example' }]
                }
              ]
            }
          })
          await call('video_arcs', {
            documents: [
              pitch('Show the result first', 'Open with the example result.'),
              pitch('Begin with the question', 'Ask what changes when the order is reversed.')
            ]
          })
          run.onText('Submitted two pitches.')
        } else {
          const saved = await call('record_posture', { topic: 'Voice', decision: 'Use plain language.' })
          assert.equal(saved.result, 'recorded')
          const observed = await call('record_observation', {
            topic: 'Pacing',
            decision: 'Hold a beat after the reveal.',
            trigger: 'reasoned_reaction'
          })
          assert.equal(observed.result, 'recorded')
          assert.match(observed.instruction, /Do not mention memory/)
          const cues = await call('project_context', { scope: 'postures', topic: 'Pacing' })
          assert.equal(cues.items[0].learned, true)
          assert.doesNotMatch(JSON.stringify(cues), /need time to think/)
          await call('delegate_iteration', {
            scope: 'arcs',
            name: 'fixture-arcs',
            request: 'Propose distinct ways to explain the example.',
            transcript: 'Source/transcript.json'
          })
          const ready = await call('wait_for_workers')
          assert.equal(ready.workers.length, 1)
          assert.equal(ready.workers[0].status, 'Completed')
          run.onText('The proposals are available in Story.')
        }
      } finally {
        await connection.close()
      }
    }
  })
  projectId = (await app.store.create({ name: 'Arc fixture', template: 'walkthrough' })).id
  const folder = app.store.projectFolder(projectId)
  await mkdir(join(folder, 'Source'), { recursive: true })
  await writeFile(
    join(folder, 'Source', 'transcript.json'),
    JSON.stringify({
      duration: 2,
      segments: [
        { start: 0.5, end: 1.5, text: 'Example', words: [{ start: 0.5, end: 1.5, word: 'Example' }] }
      ]
    })
  )
  const post = async (path, body) => {
    const response = await fetch(app.url + '/api/' + path, {
      method: 'POST',
      headers: { origin: app.url, 'x-storybench': '1', 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
    const data = await response.json()
    assert.ok(response.ok, data.error)
    return data
  }
  await post('delegation', {
    action: 'save',
    preset: 'balanced',
    roles: [
      { id: 'lead', label: 'Main chat', choices: [{ provider: 'codex', model, effort: '' }] },
      { id: 'research', label: 'Research', choices: [{ provider: 'codex', model, effort: '' }] }
    ]
  })
  const chat = 'chat/' + projectId
  let state = await post(chat, {
    action: 'send',
    text: 'Use plain language throughout this production. I love the pause after a reveal because I need time to think. Propose story arcs.',
    surface: { mode: 'video', page: 'story', propose: true }
  })
  for (let i = 0; state.live && i < 100; i++) {
    await delay(100)
    state = await post(chat, { action: 'read' })
  }
  assert.equal(state.live, undefined)
  assert.equal(state.turns[0].error, null)
  assert.equal(state.turns[0].workers[0].status, 'Completed')
  assert.deepEqual(
    observed.map(({ stage }) => stage),
    [undefined, 'research']
  )
  assert.equal(observed[0].tools.length, 13)
  assert.deepEqual(observed[1].tools, [
    'project_context',
    'video_arcs',
    'video_brief',
    'video_transcript'
  ])
  const saved = readArcState(folder, projectId)
  assert.equal(saved.round.documents.length, 2)
  assert.equal(saved.chosen, null)
  assert.ok((await app.store.get(projectId)).files.every(({ kind }) => kind !== 'draft'))
})

test('cancelling the native MCP wait closes the read and preserves the report for the sidebar', async (t) => {
  let app,
    projectId,
    leads = 0,
    watching = false
  const started = Promise.withResolvers()
  const disconnected = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const home = await temporary(t, async () => {
    finish.resolve()
    app?.server.closeAllConnections()
    if (app) await new Promise((resolve) => app.server.close(resolve))
  })
  const post = async (path, body) => {
    const response = await fetch(app.url + '/api/' + path, {
      method: 'POST',
      headers: { origin: app.url, 'x-storybench': '1', 'content-type': 'application/json' },
      body: JSON.stringify(body)
    })
    const data = await response.json()
    assert.ok(response.ok, data.error)
    return data
  }
  const model = 'fixture-model'
  await fixtureClient(home, 'codex')
  app = await start(join(home, 'Library'), 0, {
    home,
    env: { PATH: home, HOME: home },
    listModels: async () => [{ id: model, name: 'Fixture model' }],
    runAgent: async (run) => {
      if (run.env.STORYBENCH_WORKER) {
        await finish.promise
        assert.equal(run.signal.aborted, false)
        run.onText('Completed after the transport went away')
        return
      }
      if (++leads > 1) {
        assert.equal(run.sessionId, 'native-session')
        assert.match(run.prompt, /Completed after the transport went away/)
        run.onText('Received the evidence.')
        return
      }
      run.onSession('native-session')
      const connection = client()
      try {
        await connection.connect(new StdioClientTransport(run.mcp))
        const accepted = await connection.callTool({
          name: 'delegate_task',
          arguments: {
            projectId,
            role: 'design',
            task: 'Check this shot'
          }
        })
        assert.ok(!accepted.isError, accepted.content[0]?.text)
        const channel = new AbortController()
        watching = true
        const wait = assert.rejects(
          connection.callTool({ name: 'wait_for_workers', arguments: { projectId } }, undefined, {
            signal: channel.signal
          })
        )
        await started.promise
        channel.abort()
        await wait
        const gone = await Promise.race([disconnected.promise, delay(2500, false, { ref: false })])
        assert.equal(gone, true, 'Canceled tool kept the HTTP read open')
        finish.resolve()
        // The worker finishes before the CLI yields. The canceled call
        // must not claim its report in this interval.
        for (let i = 0; i < 100; i++) {
          const state = await post('chat/' + projectId, { action: 'read' })
          if (state.turns[0].workers[0].finished) break
          await delay(10)
        }
        run.onText('Paused.')
      } finally {
        finish.resolve()
        await connection.close()
      }
    }
  })
  app.server.on('request', (req, res) => {
    if (!watching || req.url !== '/api/worker') return
    watching = false
    res.once('close', () => disconnected.resolve(!res.writableFinished))
    started.resolve()
  })
  projectId = (await app.store.create({ name: 'Recovery', template: 'walkthrough' })).id
  await post('delegation', {
    action: 'save',
    preset: 'balanced',
    roles: [
      { id: 'lead', label: 'Main chat', choices: [{ provider: 'codex', model, effort: '' }] },
      { id: 'design', label: 'Design', choices: [{ provider: 'codex', model, effort: '' }] }
    ]
  })
  const chat = 'chat/' + projectId
  let state = await post(chat, {
    action: 'send',
    text: 'Review it.',
    surface: { mode: 'video', page: 'story' }
  })
  for (let i = 0; state.live && i < 180; i++) {
    await delay(60)
    state = await post(chat, { action: 'read' })
  }
  assert.equal(state.live, undefined)
  assert.equal(state.turns[0].error, null)
  assert.equal(leads, 2)
  assert.equal(state.turns[0].reply, 'Paused.\n\nReceived the evidence.')
})
