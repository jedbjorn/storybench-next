import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chatService } from '../lib/chat.js'
import { combineUsage } from '../lib/chat-usage.js'
import { Store } from '../lib/store.js'
import { fixtureClient } from './test-platform.js'

test('usage preserves provider-reported zeros and marks sums of incomplete observations', () => {
  const first = { input: 20, cachedInput: 0, output: 4, total: 24, complete: true }
  const second = { input: 25, output: 5, total: 30, complete: true }
  assert.deepEqual(combineUsage([first, second]), {
    input: 45,
    cachedInput: 0,
    output: 9,
    total: 54,
    complete: true,
    partial: ['cachedInput']
  })
  assert.deepEqual(combineUsage([first, undefined]), {
    ...first,
    complete: false,
    partial: ['input', 'cachedInput', 'output', 'total']
  })
  assert.equal(combineUsage([undefined]), undefined)
})

test('lead and worker usage survive restart and chat totals include turns outside the history page', async (t) => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'Storybench usage ')))
  const store = new Store(join(home, 'Library'))
  const project = await store.create({ name: 'Usage', template: 'blank' })
  await fixtureClient(home, 'codex')
  const { promise: wait, resolve: release } = Promise.withResolvers()
  let lead
  const model = 'fixture-model'
  const completed = { input: 20, cachedInput: 10, output: 5, total: 25, model, complete: true }
  const options = {
    home,
    env: { PATH: home, HOME: home },
    listModels: async () => [{ id: model, name: 'Fixture model', default: true }],
    runAgent: async (run) => {
      if (run.env.STORYBENCH_WORKER === '1') {
        run.onUsage({ ...completed, input: 4, cachedInput: 2, output: 1, total: 5, complete: false })
        run.onUsage(completed)
      } else if (run.prompt.endsWith('Measured lead')) {
        lead = run
        await wait
        run.onUsage(completed)
      } else if (!run.prompt.endsWith('Old turn')) run.onUsage(completed)
      run.onText('Completed')
    }
  }
  const chat = chatService(store, options)
  let reopened
  t.after(async () => {
    release()
    chat.close()
    reopened?.close()
    await rm(home, { recursive: true, force: true })
  })
  chat.connect(4716)
  await chat.setup('delegation', {
    action: 'save',
    preset: 'balanced',
    roles: [
      { id: 'lead', label: 'Main chat', choices: [{ provider: 'codex', model, effort: '' }] },
      { id: 'design', label: 'Design', choices: [{ provider: 'codex', model, effort: '' }] }
    ]
  })
  const input = {
    action: 'send',
    surface: { mode: 'video', page: 'story' }
  }
  const call = (data) => chat.action(project.id, data)
  const old = await call({ ...input, text: 'Old turn' })
  const id = old.current
  const settled = async () => {
    for (let i = 0; i < 50; i++) {
      const state = await call({ action: 'read', id })
      if (!state.live) return state
      await delay(10)
    }
    throw Error('The turn did not finish.')
  }
  assert.equal(old.turns[0].usage, undefined)
  const begin = await call({ ...input, id, last: old.turns[0].id, text: 'Measured lead' })
  lead.onUsage({ ...completed, input: 5, output: 1, total: 6, complete: false })
  const progress = await call({ action: 'read', id, since: begin.key })
  assert.equal(progress.delta.usage.total, 6)
  assert.equal(progress.usageTotals.total, 6)

  const session = randomUUID()
  const worker = (name, args) =>
    chat.dispatch({
      root: store.root,
      session,
      token: lead.mcp.env.STORYBENCH_TURN,
      name,
      args: { projectId: project.id, ...args }
    })
  const job = await worker('delegate_task', { role: 'design', task: 'Review timeline' })
  const status = await worker('agent_status', { workerId: job.workerId, waitSeconds: 2 })
  assert.equal(status.status, 'Completed')
  const withWorker = await call({ action: 'read', id, since: progress.key })
  assert.deepEqual(withWorker.delta.workers[0].usage, completed)
  assert.equal(withWorker.usageTotals.total, 31)
  release()

  let state = await settled()
  assert.deepEqual(state.turns[1].workers[0].usage, completed)
  assert.equal(state.turns[1].workers[0].task, 'Review timeline')
  assert.equal(state.turns[1].usageTotals.total, 50)
  assert.equal(state.usageTotals.complete, false)
  const last = state.turns.at(-1).id
  await assert.rejects(call({ action: 'mark-cut', id, last: randomUUID() }), /latest turn/)
  await call({ action: 'mark-cut', id, last })
  for (let i = 0; i < 40; i++) {
    state = await call({ ...input, id, last: state.turns.at(-1).id, text: 'Follow-up ' + i })
  }
  state = await settled()
  assert.equal(state.turns.length, 40)
  assert.equal(state.usageTotals.total, 1050)
  assert.equal(state.usageTotals.lead.reported, 41)
  assert.equal(state.usageTotals.lead.invocations, 42)
  assert.equal(state.usageTotals.workers.total, 25)

  reopened = chatService(store, options)
  const read = (data) => reopened.action(project.id, { id, ...data })
  assert.deepEqual((await read({ action: 'read' })).usageTotals, state.usageTotals)
  const report = await read({ action: 'usage-report' })
  assert.deepEqual(report.totals, state.usageTotals)
  assert.equal(report.turns.length, 42)
  assert.equal(report.turns[1].preset, 'balanced')
  assert.equal(report.turns[1].acceptedCutTotals.total, 50)
  assert.deepEqual((await read({ action: 'read' })).acceptedCut, report.turns[1].acceptedCutTotals)
  await read({ action: 'clear-cut', last: state.turns.at(-1).id })
  assert.equal((await read({ action: 'read' })).acceptedCut, undefined)
  assert.equal(report.turns[1].revision, project.revision)
  assert.equal(report.turns[1].workers[0].role, 'design')
  assert.doesNotMatch(
    JSON.stringify(report),
    /Measured lead|Review timeline|Completed work|native-thread/
  )
  assert.equal((await reopened.action(randomUUID(), { action: 'usage-report' })).turns.length, 0)
  const earlier = await read({ action: 'older', before: state.turns[0].id })
  assert.equal(earlier.turns[0].usage, undefined)
  assert.equal(earlier.turns[1].usageTotals.total, 50)
})
