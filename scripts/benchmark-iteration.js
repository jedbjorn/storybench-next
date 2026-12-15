// Fixed, unmetered lead drives the actual sidebar worker graph. The workers are
// metered only with --live. No external transcripts, projects, plugins or shell.
import { randomUUID, createHash } from 'node:crypto'
import { mkdtemp, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { readArcState } from '../lib/arc-store.js'
import { start } from '../lib/server.js'
import { fixture, inputs, score } from './benchmark-edit.js'
import { readVideoRenderManifest } from '../lib/video-render.js'

if (process.argv[2] !== '--live') {
  console.log(
    'Use --live for ten metered workers, --live --editorial for eleven or --live --arcs for one.'
  )
  process.exit(0)
}
const arcs = process.argv[3] === '--arcs'
const editorial = process.argv[3] === '--editorial'
const home = await mkdtemp(join(tmpdir(), 'storybench-iteration-'))
console.log('Reports', home)
const report = []
let current,
  count = 0
async function metered(x) {
  const role = x.mcp.env.STORYBENCH_ITERATION_STAGE
  if (++count > (arcs ? 1 : editorial ? 11 : 10) || !['fable', 'sonnet'].includes(x.model))
    throw Error('Outside the worker budget.')
  const child = promisify(execFile)(
    'claude',
    [
      '-p',
      '--restricted',
      '--strict-mcp-config',
      '--mcp-config',
      JSON.stringify({ mcpServers: { storybench: x.mcp } }),
      '--tools',
      '',
      '--allowedTools',
      'mcp__storybench',
      '--permission-mode',
      'dontAsk',
      '--model',
      x.model,
      '--effort',
      x.effort,
      '--max-budget-usd',
      '2',
      '--max-turns',
      '12',
      '--no-session-persistence',
      '--output-format',
      'stream-json',
      '--verbose'
    ],
    { cwd: x.cwd, signal: x.signal, timeout: 240000, maxBuffer: 16000000 }
  )
  child.child.stdin.end(x.prompt)
  const { stdout } = await child.catch((error) => {
    if (error.stdout) return error
    throw error
  })
  const events = stdout
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((s) => JSON.parse(s))
  const last = events.at(-1)
  const tools = events
    .flatMap((e) => e.message?.content || [])
    .filter((v) => v.type === 'tool_use')
    .map((v) => v.name.split('__').at(-1))
  const usage = last.usage
  const metrics = {
    role,
    model: Object.keys(last.modelUsage ?? {}),
    turns: last.num_turns,
    tools,
    uncached: (usage?.input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0),
    read: usage?.cache_read_input_tokens,
    output: usage?.output_tokens,
    estimate: last.total_cost_usd
  }
  current.workers.push(metrics)
  console.log(current.name, metrics)
  await writeFile(join(home, 'report.json'), JSON.stringify(report, null, 2))
  if (last.is_error || !last.result) throw Error(last.result || last.subtype)
  x.onText(last.result)
}
async function runAgent(x) {
  if (x.env.STORYBENCH_WORKER) return metered(x)
  if (x.sessionId) return x.onText('Collected.')
  x.onSession(randomUUID())
  const client = new Client({ name: 'trial', version: '1' })
  try {
    await client.connect(
      new StdioClientTransport({ ...x.mcp, env: { ...x.mcp.env, PATH: process.env.PATH } })
    )
    const call = async (name, args) => {
      const r = await client.callTool(
        { name, arguments: { projectId: current.id, ...args } },
        undefined,
        { timeout: 250000 }
      )
      if (r.isError) throw Error(r.content[0].text)
      return JSON.parse(r.content[0].text)
    }
    const plan = await call('delegate_iteration', current.input)
    current.briefReused = plan.briefReused
    const wait = await call('wait_for_workers', {})
    x.onText(wait.paused ? 'Waiting.' : 'Collected.')
  } finally {
    await client.close()
  }
}
const app = await start(join(home, 'Library'), 0, {
  home,
  env: { ...process.env, HOME: home },
  listModels: async () => ['sonnet', 'fable'].map((id) => ({ id, name: id, efforts: ['high'] })),
  runAgent
})
async function post(path, body) {
  const res = await fetch(app.url + '/api/' + path, {
    method: 'POST',
    headers: { origin: app.url, 'x-storybench': '1', 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
  const data = await res.json()
  if (!res.ok) throw Error(data.error)
  return data
}
const source = 'Source/test.mp4',
  transcript = 'Source/transcript.json'
const common =
  'Use only the synthetic privacy-safe recording, original audio at 320x180 and 25fps. Distinct test tones stand in for spoken lines. The transcript is authoritative. Use five complete takes in this order: hook question, the two containers with controlled condition, clean corrected tray result, sealed result, limitation. Exclude outtakes, private information, false claims and extra commentary. Keep exactly 0.2 s of silence on both sides of each 3.6 s take. No graphics or publishing.'
const original = {
  scope: 'first-cut',
  name: 'initial',
  source,
  transcript,
  request:
    common +
    ' Exception for the first take only: start at source 5.0 to leave 0.6 seconds of opening silence. Total 20.4 seconds.'
}
const correction = {
  scope: 'fix',
  from: 'initial',
  name: 'revised',
  request:
    'Trim exactly 0.4 seconds of excess opening silence from the beginning of the first shot. Leave every other decision untouched. Final duration 20.0 seconds. The source audio consists of test tones representing the transcript.'
}
const full = {
  scope: 'first-cut',
  name: 'regenerated',
  source,
  transcript,
  request: common + ' Total 20.0 seconds.'
}
const reordered =
  common.replace(
    'hook question, the two containers with controlled condition, clean corrected tray result, sealed result, limitation.',
    'one result as a cold open, hook question, the two containers with controlled condition, other result, limitation. Have the designer choose which result leads and explain the choice. Use the clean corrected tray take and the sealed result exactly once each.'
  ) + ' Total 20.0 seconds.'
if (editorial) {
  Object.assign(correction, { scope: 'edit', request: reordered })
  full.request = reordered
}
async function production(name) {
  const p = await app.store.create({ name, template: 'blank' })
  const dir = app.store.projectFolder(p.id)
  fixture(dir)
  return { id: p.id, dir, before: inputs(dir) }
}
async function run({ id, dir, before }, input) {
  const { name } = input
  current = { id, name, input, workers: [] }
  report.push(current)
  const chat = (body) => post('chat/' + id, body)
  let state = await chat({
    action: 'send',
    provider: 'claude',
    model: 'sonnet',
    text: input.request,
    surface: { mode: 'video', page: 'story' }
  })
  let approved = false
  while (state.live) {
    const { approval } = state.live
    if (
      arcs &&
      input.glance &&
      !approved &&
      approval?.title.startsWith('Share sampled video frames with ') &&
      approval.detail.includes(input.source)
    ) {
      // Only the synthetic clip generated above can be shared in this metered trial.
      await chat({ action: 'approve', turn: state.live.id, request: approval.id, allow: true })
      approved = true
    } else if (state.live.question || approval) throw Error('Trial requires interactive input')
    await delay(250)
    state = await chat({ action: 'read' })
  }
  const turn = state.turns.at(-1)
  current.error = turn.error
  current.stages = turn.workers?.map(({ role, status, detail, report, reviewFrames }) => ({
    role,
    status,
    detail,
    report,
    reviewFrames
  }))
  await writeFile(join(home, 'report.json'), JSON.stringify(report, null, 2))
  if (turn.error || !turn.workers?.length || !turn.workers.every((w) => w.status === 'Completed'))
    throw Error(turn.error || JSON.stringify(current.stages?.map((s) => [s.role, s.status, s.detail])))
  if (arcs) {
    const { round, chosen } = readArcState(dir, id)
    if (
      !round ||
      round.stale ||
      chosen ||
      round.documents.length < 2 ||
      round.documents.some(
        (doc) => doc.sections.length !== 5 || doc.sections.some((s) => !s.html.trim())
      ) ||
      turn.workers[0].arcRound !== round.id ||
      !current.workers[0].tools.includes('video_arcs')
    )
      throw Error('Expected rendered, unchosen Markdown pitches')
    console.log(
      'Checked Markdown',
      round.documents.map((d) => join(dir, d.path))
    )
    if (
      turn.workers.length !== 1 ||
      turn.workers[0].role !== 'research' ||
      !current.workers[0].tools.includes('video_glance') ||
      (await app.store.get(id)).files.some((file) => file.kind === 'draft') ||
      JSON.stringify(inputs(dir)) !== JSON.stringify(before)
    )
      throw Error('Unexpected exploration result')
    console.log(current.stages[0].report)
    return current
  }
  const manifest = readVideoRenderManifest(dir, { name })
  current.reuse = manifest.reuse
  if (editorial && name !== 'initial') {
    // Both editorial choices are valid. Score the actual decoded tones and
    // picture against each allowed sequence independently of model reports.
    current.score = score(dir, before, name, [9, 1, 4, 17, 11])
    if (!current.score.pass) current.score = score(dir, before, name, [17, 1, 4, 9, 11])
  } else current.score = score(dir, before, name)
  current.ranges = manifest.cuts.map((c) => c.src)
  current.hash = createHash('sha256')
    .update(await readFile(join(dir, 'Drafts/Video', name + '.mp4')))
    .digest('hex')
  await writeFile(join(home, 'report.json'), JSON.stringify(report, null, 2))
  console.log(name, current.score, current.reuse)
  if (!current.score.pass || Math.abs(current.score.seconds - (name === 'initial' ? 20.4 : 20)) > 0.001)
    throw Error('Output failed')
  return current
}
try {
  await post('delegation', {
    action: 'save',
    preset: 'iteration',
    roles: ['research', 'design', 'bulk', 'review'].map((id) => ({
      id,
      label: id,
      choices: [
        {
          provider: 'claude',
          model: ['design', 'review'].includes(id) ? 'fable' : 'sonnet',
          effort: 'high'
        }
      ]
    }))
  })
  const project = await production('Iteration')
  if (arcs) {
    await run(project, {
      scope: 'arcs',
      name: 'ideas',
      source,
      transcript,
      glance: true,
      request:
        'Explore a twenty-second story about the experiment. Source frames are safe to share. Preserve the final correction and caveat, ignore private material and outtakes. Give me options before making a cut.'
    })
  } else {
    await run(project, original)
    const revised = await run(project, correction)
    const regenerated = await run(await production('Regeneration'), full)
    console.log(
      'Same ranges',
      JSON.stringify(revised.ranges) === JSON.stringify(regenerated.ranges),
      'Same MP4',
      revised.hash === regenerated.hash
    )
  }
} finally {
  app.server.closeAllConnections()
  app.server.close()
}
