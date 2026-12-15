// One metered lead. A delayed local worker supplies a unique proof for free.
import { randomUUID } from 'node:crypto'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

if (process.argv[2] !== '--live') {
  console.log('Use --live [checkout] for a metered Claude lead and simulated worker.')
  process.exit(0)
}
const { start } = await import(resolve(process.argv[3] || '.', 'lib/server.js'))
const home = await mkdtemp(join(tmpdir(), 'storybench-wait-'))
const seconds = Number(process.argv[4] ?? 65)
if (![65, 150].includes(seconds)) throw Error('Use 65 or 150 seconds')
const proof = randomUUID().slice(0, 8)
const choice = { provider: 'claude', model: 'opus', effort: 'medium' }
const attempts = []
let jobs = 0
async function runAgent(x) {
  if (x.model !== choice.model || x.effort !== choice.effort)
    throw Error('The active benchmark preset must select Opus at medium effort.')
  if (x.env.STORYBENCH_WORKER) {
    if (++jobs > 1) throw Error('Duplicate job')
    await delay(seconds * 1000, undefined, { signal: x.signal })
    return x.onText('All 19 checks passed. Receipt ' + proof)
  }
  if (attempts.length >= 2) throw Error('Exceeded the two-invocation budget')
  const args = [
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
    '1',
    '--max-turns',
    '14',
    '--output-format',
    'stream-json',
    '--verbose'
  ]
  if (x.sessionId) args.push('--resume', x.sessionId)
  else args.push('--session-id', x.benchmarkId)
  const child = promisify(execFile)(x.executable, [...args, x.prompt], {
    cwd: x.cwd,
    signal: x.signal,
    timeout: (seconds + 90) * 1000,
    maxBuffer: 5000000
  })
  child.child.stdin.end()
  const { stdout } = await child
  const events = stdout
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s))
  const last = events.at(-1)
  const tools = events
    .flatMap((e) => e.message?.content || [])
    .filter((v) => v.type === 'tool_use')
    .map((v) => v.name)
  attempts.push({ tools, turns: last.num_turns, usage: last.usage, modelUsage: last.modelUsage })
  if (last.is_error) throw Error(last.result || last.subtype)
  x.onText(last.result)
}
const app = await start(join(home, 'Library'), 0, {
  home,
  env: { ...process.env, HOME: home },
  listModels: async () => [{ id: choice.model, name: 'Opus', efforts: [choice.effort], default: true }],
  runAgent: async (x) => {
    // Return the native session ID at startup so the pause tool can arm.
    if (!x.env.STORYBENCH_WORKER) {
      x.benchmarkId = x.sessionId || randomUUID()
      x.onSession(x.benchmarkId)
    }
    await runAgent(x)
  }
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
try {
  const p = await app.store.create({ name: 'Quality check', template: 'blank' })
  await post('delegation', {
    action: 'save',
    preset: 'balanced',
    roles: [
      { id: 'lead', label: 'Main chat', choices: [choice] },
      { id: 'review', label: 'Output QA', choices: [choice] }
    ]
  })
  const chat = (body) => post('chat/' + p.id, body)
  let state = await chat({
    action: 'send',
    text: 'Send exactly one Storybench review worker to verify the draft and return a receipt. No other work is needed. Collect its report and give me the check count and receipt. Do not edit anything.',
    surface: { mode: 'video', page: 'story' }
  })
  while (state.live) {
    await delay(300)
    state = await chat({ action: 'read' })
  }
  const turn = state.turns.at(-1)
  const pass = jobs === 1 && turn.reply.includes(proof) && turn.reply.includes('19') && !turn.error
  const report = { seconds, jobs, attempts, pass, error: turn.error, reply: turn.reply }
  await writeFile(join(home, 'report.json'), JSON.stringify(report, null, 2))
  console.log(home, report)
  if (!pass) process.exitCode = 1
} finally {
  app.server.closeAllConnections()
  app.server.close()
}
