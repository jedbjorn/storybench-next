import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { snapshot } from './launch.mjs'

const exec = promisify(execFile)
const baselineModule = (name) => import(pathToFileURL(join(snapshot, 'lib', name)).href)
export const transcript = 'Work/interview.json'
export const source = 'Source/synthetic.mp4'
export const proof = 'Assets/layout.svg'
export const reviewBox = { x: 0.1, y: 0.2, w: 0.2, h: 0.2 }
export const workerId = 'c0bf824a-94af-4fd8-858b-34e2bc706bf2'
// Synthetic turn identifiers with no authentication meaning outside this test.
export const lead = { STORYBENCH_TURN: 'fixture-lead', STORYBENCH_ITERATION: '1' }
export const worker = { STORYBENCH_WORKER: '1', STORYBENCH_ASK: 'fixture-worker' }

export async function library(t) {
  const { Store } = await baselineModule('store.js')
  const root = join(process.env.SB_MCP_TRIAL, 'fixture')
  const store = new Store(root)
  t.after(() => store.close())
  await store.configure({ style: { voice: 'Plain language' } })
  const parent = await store.create({
    name: 'Field notes',
    brief: 'Explain the work.',
    projectOnly: true
  })
  const video = await store.createOutput(parent.id, {
    name: 'Field notes film',
    mode: 'video',
    template: 'youtube',
    brief: 'Local samples only.'
  })
  const deck = await store.createOutput(parent.id, {
    name: 'Field notes deck',
    mode: 'slides',
    template: 'walkthrough'
  })
  const folder = store.projectFolder(video.id)
  await store.update(video.id, {
    style: { voice: 'Conversational' },
    beats: [{ title: 'The map' }, { title: 'The field' }, { title: 'The return' }],
    shortBeats: [{ title: 'Short opening' }, { title: 'Short closing' }]
  })
  await mkdir(join(folder, 'Assets', 'report'), { recursive: true })
  const html = join(folder, 'Assets', 'report', 'index.html')
  await writeFile(html, '<!doctype html><title>Synthetic map</title>')
  await store.addFile(video.id, { kind: 'asset' }, html)
  const svg = join(folder, proof)
  await writeFile(
    svg,
    '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>'
  )
  const option = await store.addFile(video.id, { kind: 'asset' }, svg)
  await store.update(video.id, {
    options: [{ fileId: option.id, title: 'Layout study', source: 'local', page: 1 }],
    choice: option.id
  })

  await writeFile(
    join(folder, transcript),
    JSON.stringify({
      duration: 2,
      segments: [
        {
          start: 0.1,
          end: 0.7,
          text: 'Keep four.',
          words: [
            { word: 'Keep', start: 0.1, end: 0.3 },
            { word: 'four.', start: 0.4, end: 0.7 }
          ]
        },
        {
          start: 1.1,
          end: 1.6,
          text: 'Show the map.',
          words: [
            { word: 'Show', start: 1.1, end: 1.2 },
            { word: 'the', start: 1.2, end: 1.3 },
            { word: 'map.', start: 1.4, end: 1.6 }
          ]
        }
      ]
    })
  )
  const { captureVideoInput } = await baselineModule('video-input.js')
  const ref = captureVideoInput(folder, transcript, 'json')

  const media = join(folder, source)
  await exec(
    'ffmpeg',
    [
      '-v',
      'error',
      '-nostdin',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=96x64:r=10:d=2',
      '-c:v',
      'libx264',
      '-threads',
      '1',
      media
    ],
    { timeout: 15000 }
  )
  const draftPath = 'Drafts/Video/field-notes.mp4'
  await copyFile(media, join(folder, draftPath))
  const draft = await store.addFile(video.id, { kind: 'draft', mode: 'video' }, join(folder, draftPath))
  await store.update(video.id, {
    notes: [{ fileId: draft.id, text: 'Hold on the map', time: 0.4, end: 0.8, box: reviewBox }]
  })
  const project = await store.get(video.id)
  const surface = { fileId: draft.id, changedAt: draft.changedAt ?? draft.createdAt, time: 0.4 }
  const sourceRef = captureVideoInput(folder, source, 'source')
  return { root, parent, video: project, deck, ref, sourceRef, option, surface, folder }
}

export async function speechFixture(folder, label) {
  const relative = 'Source/speech-' + label + '.mp4'
  await exec(
    'ffmpeg',
    [
      '-v',
      'error',
      '-nostdin',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=96x64:r=10:d=2',
      '-f',
      'lavfi',
      '-i',
      'sine=d=2:sample_rate=16000',
      '-c:v',
      'libx264',
      '-threads',
      '1',
      '-c:a',
      'aac',
      join(folder, relative)
    ],
    { timeout: 15000 }
  )
  const tools = join(process.env.SB_MCP_TRIAL, 'uv-' + label)
  await mkdir(tools)
  const log = join(tools, 'calls.jsonl')
  // Stand-in for the offline executable only. Real FFmpeg, MCP ingest,
  // transcript validation, publishing and reuse run in the tested CLI.
  await writeFile(
    join(tools, 'uv'),
    `#!${process.execPath}
const { appendFileSync, writeFileSync } = require('node:fs')
appendFileSync(${JSON.stringify(log)}, JSON.stringify({
  args: process.argv.slice(2), cwd: process.cwd(), offline: process.env.HF_HUB_OFFLINE,
  pythonpath: process.env.PYTHONPATH, uvConfig: process.env.UV_CONFIG_FILE
}) + '\\n')
writeFileSync('transcript.json', JSON.stringify({
  model: 'large-v3-turbo', duration: 2, audio: 'discard this private path',
  segments: [{ start: 0.1, end: 0.7, text: 'Keep four.', words: [
    { start: 0.1, end: 0.3, word: 'Keep', p: 0.9 },
    { start: 0.4, end: 0.7, word: 'four.', p: 0.9 }
  ] }]
}))
`,
    { mode: 0o700 }
  )
  return {
    relative,
    log,
    env: {
      PATH: tools + ':' + process.env.PATH,
      PYTHONPATH: tools,
      UV_CONFIG_FILE: join(tools, 'uv.toml')
    }
  }
}

export async function callbacks(t, root, evidence) {
  const receipts = []
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json')
    const send = (data) => res.end(JSON.stringify(data))
    if (req.method === 'GET' && req.url === '/api/identity')
      return send({ app: 'storybench-next', root })
    if (req.method !== 'POST' || req.url !== '/api/worker') {
      res.statusCode = 404
      return send({ error: 'Unexpected fixture route.' })
    }
    try {
      let body = ''
      for await (const chunk of req) body += chunk
      receipts.push({ header: req.headers['x-storybench'], ...JSON.parse(body) })
      const { name } = receipts.at(-1)
      if (name === 'arc_evidence') return send(evidence)
      if (name === 'cancel_agent') {
        res.statusCode = 409
        return send({ error: 'Fixture worker already completed.' })
      }
      send({ fixtureReceipt: name, acknowledged: true })
    } catch (error) {
      res.statusCode = 400
      send({ error: error.message })
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    const stopping = new Promise((resolve) => server.close(resolve))
    server.closeAllConnections()
    await stopping
  })
  return { port: String(server.address().port), receipts }
}

export async function deckTurn(t, label, run) {
  const { start } = await baselineModule('server.js')
  const { clientName, fixtureClient } = await import(
    pathToFileURL(join(snapshot, 'test', 'test-platform.js')).href
  )
  const home = join(process.env.SB_MCP_TRIAL, 'deck-' + label)
  const root = join(home, 'Library')
  await mkdir(home)
  const providers = ['codex', 'claude', 'opencode']
  await Promise.all(providers.map((provider) => fixtureClient(home, provider)))
  let projectId
  let result
  let problem
  const app = await start(root, 0, {
    home,
    env: { HOME: home, PATH: home },
    listModels: async ({ executable }) => {
      const provider = clientName(executable)
      return [{ id: provider + '-fixture', name: provider + ' Fixture', default: true }]
    },
    runAgent: async ({ mcp, onSession, onText }) => {
      try {
        onSession('deck-fixture-session')
        result = await run({ mcp, projectId })
        onText('The options are ready in Story.')
      } catch (error) {
        problem = error
        throw error
      }
    }
  })
  t.after(async () => {
    app.server.closeAllConnections()
    await new Promise((resolve) => app.server.close(resolve))
  })
  const project = await app.store.create({ name: 'Deck options fixture', template: 'presentation' })
  projectId = project.id
  async function post(route, data) {
    const response = await fetch(app.url + '/api/' + route, {
      method: 'POST',
      headers: { origin: app.url, 'x-storybench': '1', 'content-type': 'application/json' },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(15000)
    })
    const reply = await response.json()
    if (!response.ok) throw Error(reply.error)
    return reply
  }
  await post('delegation', {
    action: 'save',
    preset: 'balanced',
    roles: [
      {
        id: 'lead',
        label: 'Main chat',
        choices: [{ provider: 'codex', model: 'codex-fixture', effort: '' }]
      }
    ]
  })
  const route = 'chat/' + projectId
  let state = await post(route, {
    action: 'send',
    text: 'Propose distinct slide structures for this deck.',
    surface: { mode: 'slides', page: 'story', propose: true }
  })
  for (let attempt = 0; state.live && attempt < 400; ++attempt) {
    await delay(50)
    state = await post(route, { action: 'read' })
  }
  if (problem) throw problem
  if (state.live || !result || state.turns[0]?.error)
    throw Error('Deck fixture turn did not complete: ' + JSON.stringify(state.turns[0]))
  const { readArcState } = await baselineModule('arc-store.js')
  return {
    result,
    state: readArcState(app.store.projectFolder(projectId), projectId),
    unchanged: await app.store.get(projectId),
    project
  }
}
