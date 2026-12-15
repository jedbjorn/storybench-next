import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { workerProgress, workerTools } from '../lib/worker-tools.js'
import { awaitWorkers } from '../lib/worker-activity.js'

test('progress is private to the worker channel, coalesced, and carries only the project ID', async (t) => {
  const prior = process.env
  const root = process.cwd()
  const token = randomUUID()
  const sent = []
  const received = Promise.withResolvers()
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json')
    if (req.url === '/api/identity') return res.end(JSON.stringify({ root, app: 'storybench-next' }))
    let data = ''
    for await (const chunk of req) data += chunk
    sent.push(JSON.parse(data))
    // Progress is optional. A failed delivery must not fail a render or cause retries.
    res.writeHead(409)
    res.end('{}')
    received.resolve()
  })
  t.after(() => {
    process.env = prior
    server.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  process.env = {
    ...prior,
    STORYBENCH_WORKER: '1',
    STORYBENCH_ASK: token,
    STORYBENCH_PORT: String(server.address().port)
  }
  const names = []
  workerTools((name) => names.push(name), root, 'bound-project')
  assert.ok(!names.includes('worker_progress'))
  for (let i = 0; i < 30; i++) workerProgress()
  await Promise.race([received.promise, delay(3000, undefined, { ref: false })])
  await delay(50)
  workerProgress()
  await delay(50)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].name, 'worker_progress')
  assert.equal(sent[0].token, token)
  assert.deepEqual(sent[0].args, { projectId: 'bound-project' })
})

test('queued and finished jobs stay out of an advisory and a wait alone never consumes reports', async () => {
  const run = {}
  const jobs = Array.from({ length: 4 }, () => {
    const { promise, resolve } = Promise.withResolvers()
    return { done: promise, resolve, info: {} }
  })
  for (const job of jobs.slice(0, 3)) job.info.quiet = { minutes: 5 }
  jobs[0].finished = true
  jobs[0].resolve()
  assert.deepEqual(await awaitWorkers(run, jobs), jobs.slice(1, 3))
  assert.ok(jobs.every((job) => !job.collected))
  for (const job of jobs.slice(1, 3)) job.quietReported = true
  assert.deepEqual(await awaitWorkers(run, jobs, { windowMs: 1 }), [])
  assert.equal(run.notifyQuiet, undefined)
  const reports = awaitWorkers(run, jobs)
  for (const job of jobs.slice(1)) {
    job.finished = true
    job.resolve()
  }
  assert.equal(await reports, null)
  assert.equal(run.notifyQuiet, undefined)
  assert.ok(jobs.every((job) => !job.collected))
})
