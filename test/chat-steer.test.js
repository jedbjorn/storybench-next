import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Store } from '../lib/store.js'
import { chatService } from '../lib/chat.js'
import { fixtureClient } from './test-platform.js'

const request = (prompt) => prompt.split('Creator request:\n').at(-1)

async function setup(t, runAgent, extra) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'storybench-steer-')))
  const store = new Store(join(home, 'Library'))
  const p = await store.create({ name: 'Demo', template: 'walkthrough' })
  await fixtureClient(home, 'codex')
  const options = {
    home,
    env: { HOME: home, PATH: home },
    runAgent,
    listModels: async () => [{ id: 'studio', name: 'Studio', efforts: [], default: true }],
    ...extra
  }
  const chat = chatService(store, options)
  t.after(async () => {
    chat.close()
    await rm(home, { recursive: true, force: true })
  })
  const call = (data) => chat.action(p.id, data)
  const surface = { mode: 'video', page: 'story' }
  const until = async (condition) => {
    for (let i = 0; i < 400; i++) {
      const state = await call({ action: 'read' })
      if (condition(state)) return state
      await delay(5)
    }
    assert.fail('Expected state not reached')
  }
  const start = () => call({ action: 'send', text: 'Draft it', surface })
  const steer = (state, text, view = surface) =>
    call({ action: 'steer', id: state.current, turn: state.live.id, text, surface: view })
  return { p, store, chat, options, call, surface, until, start, steer }
}

test('a message sent during a turn reaches the running agent and is kept with that turn', async (t) => {
  const received = Promise.withResolvers()
  const calls = []
  const { start, steer, until, call, p } = await setup(t, async (x) => {
    calls.push(x.prompt)
    x.onSession('session')
    x.onText('Starting. ')
    x.onSteerable(async (prompt, id) => {
      received.resolve({ prompt, id })
      return true
    })
    const { prompt } = await received.promise
    await delay(10)
    x.onText('Now: ' + request(prompt))
  })
  const state = await start()
  assert.equal(state.live.steerable, true)
  await assert.rejects(steer({ ...state, live: { id: randomUUID() } }, 'Shorter'), /just finished/)
  await assert.rejects(steer(state, '  '), /24,000/)
  await steer(state, 'Make it shorter', {
    mode: 'video',
    page: 'story',
    beatId: p.beats[1].id
  })
  const { prompt } = await received.promise
  assert.match(prompt, /while you are working/)
  // The creator moved to another beat, so its context goes along.
  assert(prompt.includes(p.beats[1].id))
  const done = await until((s) => !s.live)
  assert.equal(calls.length, 1, 'The running turn took the message')
  const [turn] = done.turns
  assert.equal(turn.error, null)
  assert.equal(turn.reply, 'Starting. Now: Make it shorter')
  assert.equal(turn.steers.length, 1)
  assert.equal(turn.steers[0].text, 'Make it shorter')
  assert.equal(turn.steers[0].at, 'Starting. '.length)
  assert.deepEqual(Object.keys(turn.steers[0]).sort(), ['at', 'context', 'id', 'text'])
  assert.deepEqual(done.queue, [])
  await assert.rejects(steer(state, 'Too late'), { status: 409 })
  // History survives a restart.
  const again = await call({ action: 'read', id: done.current })
  assert.equal(again.turns[0].steers[0].text, 'Make it shorter')
})

test('a message the client could not take continues the same session, once', async (t) => {
  const calls = []
  const finish = Promise.withResolvers()
  const { start, steer, until } = await setup(t, async (x) => {
    calls.push(x)
    x.onSession('session')
    if (calls.length === 1) {
      x.onSteerable(async () => false)
      await finish.promise
      return x.onText('Which caption should I use?')
    }
    x.onText('Changed.')
  })
  const state = await start()
  await steer(state, 'Use the first one')
  const waiting = await steer(state, 'And keep it short')
  assert(waiting.turns[0].steers.every((x) => x.at === undefined))
  finish.resolve()
  const done = await until((s) => !s.live)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].sessionId, 'session')
  assert.equal(calls[1].prompt.split('Use the first one').length, 2)
  assert.match(calls[1].prompt, /Use the first one[\s\S]+And keep it short/)
  assert.equal(done.turns.length, 1)
  assert.equal(done.turns[0].reply, 'Which caption should I use?\n\nChanged.')
  assert(done.turns[0].steers.every((x) => x.at === 'Which caption should I use?\n\n'.length))
})

test('stopping keeps an undelivered message as a paused follow-up', async (t) => {
  const { start, steer, until, call } = await setup(t, async (x) => {
    x.onSession('session')
    x.onText('Working')
    await delay(60000, null, { signal: x.signal })
  })
  const state = await start()
  await steer(state, 'Change the ending')
  await call({ action: 'stop', turn: state.live.id })
  const done = await until((s) => !s.live)
  assert.equal(done.turns[0].error, 'Stopped')
  assert.deepEqual(done.turns[0].steers, [])
  assert.deepEqual(
    done.queue.map((x) => x.text),
    ['Change the ending']
  )
})

test('work that needs other tools waits for the next turn', async (t) => {
  const finish = Promise.withResolvers()
  const prompts = []
  const { start, steer, until } = await setup(t, async (x) => {
    prompts.push(request(x.prompt))
    x.onSession('session')
    x.onSteerable(async () => assert.fail('Must not steer'))
    if (prompts.length === 1) await finish.promise
    x.onText('Done.')
  })
  const state = await start()
  const next = await steer(state, 'Propose options', { mode: 'video', page: 'story', propose: true })
  assert.equal(next.queue.length, 1)
  assert.equal(next.turns[0].steers, undefined)
  finish.resolve()
  await until((s) => !s.live && prompts.length === 2)
  assert.deepEqual(prompts, ['Draft it', 'Propose options'])
})

async function delegating(t, lead, work, readDevice) {
  const session = randomUUID()
  const calls = []
  const fixture = await setup(
    t,
    async (x) => {
      if (x.env.STORYBENCH_WORKER) return work(x)
      calls.push(x)
      x.onSession('session')
      const dispatch = (name, args = {}, waitMs) =>
        fixture.chat.dispatch(
          {
            root: fixture.store.root,
            session,
            token: x.mcp.env.STORYBENCH_TURN,
            name,
            args: { projectId: fixture.p.id, ...args }
          },
          { waitMs }
        )
      await lead(x, dispatch, calls.length)
    },
    { readDevice }
  )
  fixture.chat.connect(4716)
  await fixture.chat.setup('delegation', {
    action: 'save',
    preset: 'balanced',
    roles: [
      { id: 'design', label: 'Design', choices: [{ provider: 'codex', model: 'studio', effort: '' }] }
    ]
  })
  return { ...fixture, calls }
}

test('a message interrupts waiting for workers without stopping them', async (t) => {
  for (const inside of [true, false]) {
    const finish = Promise.withResolvers()
    let aborted = false
    const { start, steer, until, calls } = await delegating(
      t,
      async (x, dispatch, count) => {
        if (count === 1) {
          await dispatch('delegate_task', { role: 'design', task: 'Check the cut' })
          if (!inside) return x.onText('Waiting.')
          x.onSteerable(async () => true)
          const woken = await dispatch('wait_for_workers', {}, 5000)
          assert.equal(woken.paused, false)
          assert.match(woken.instruction, /new message/)
          assert.equal(woken.workers[0].finished, false)
          finish.resolve()
          const result = await dispatch('wait_for_workers', {}, 5000)
          assert.equal(result.workers[0].report, 'Checked')
          return x.onText('Handled.')
        }
        if (count === 2) {
          assert.match(x.prompt, /still running/)
          assert.equal(request(x.prompt), 'Also fix the title')
          finish.resolve()
          return x.onText('Title fixed.')
        }
        x.onText('Report in.')
      },
      async (x) => {
        x.signal.addEventListener('abort', () => (aborted = true))
        await finish.promise
        x.onText('Checked')
      }
    )
    const state = await start()
    await until((s) => s.live?.status === 'Waiting for workers')
    await steer(state, 'Also fix the title')
    const done = await until((s) => !s.live)
    assert.equal(done.turns[0].error, null)
    assert.equal(aborted, false)
    assert.equal(done.turns[0].workers[0].status, 'Completed')
    assert.equal(calls.length, inside ? 1 : 3)
    if (!inside) assert.match(calls[2].prompt, /Checked/)
  }
})

test('a busy device stacks workers and runs them one after another', async (t) => {
  let running = 0,
    most = 0
  const { start, until } = await delegating(
    t,
    async (x, dispatch) => {
      const plan = await dispatch('delegation_plan')
      for (let i = 0; i < plan.limit; i++)
        await dispatch('delegate_task', { role: 'design', task: 'Job ' + i })
      await assert.rejects(dispatch('delegate_task', { role: 'design', task: 'Extra' }), /limit/)
      const { workers } = await dispatch('wait_for_workers', {}, 5000)
      assert.deepEqual(
        workers.map((job) => job.report),
        Array(8).fill('Done')
      )
      x.onText('All done.')
    },
    async (x) => {
      assert.equal(x.background, true)
      most = Math.max(most, ++running)
      await delay(30)
      running--
      x.onText('Done')
    },
    async () => ({ cores: 16, busy: 0.98, load: 1, available: 16e9, total: 32e9 })
  )
  await start()
  const queued = await until((s) => s.turns[0].workers?.some((job) => job.status === 'Queued'))
  assert.match(
    queued.turns[0].workers.find((job) => job.status === 'Queued').detail,
    /^Processor is busy\. Starts automatically/
  )
  const done = await until((s) => !s.live)
  assert.equal(done.turns[0].error, null)
  assert.equal(most, 1)
})
