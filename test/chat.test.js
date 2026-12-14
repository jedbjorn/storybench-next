import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { Store } from '../lib/store.js'
import { chatService } from '../lib/chat.js'
import { start } from '../lib/server.js'
import { fixtureClient, shellFixture, windows } from './test-platform.js'

async function setup(
  t,
  runAgent = async (x) => {
    x.onSession('session')
    x.onText('Answered')
  }
) {
  const home = await realpath(await mkdtemp(join(tmpdir(), "Storybench client's test ")))
  const root = join(home, 'Library')
  const store = new Store(root)
  const p = await store.create({ name: 'Demo', template: 'walkthrough' })
  const other = await store.create({ name: 'Another', template: 'blank' })
  const script = windows ? await fixtureClient(home, 'codex') : join(home, 'codex')
  if (!windows)
    await writeFile(
      script,
      `#!/bin/sh
case "$*" in
  --version) echo 'codex-cli 1.2.3' ;;
  --help) echo '  update  Update CLI' ;;
  "update --help") echo 'Usage: update' ;;
  update) echo invoked > "$HOME/invoked" ;;
  *) exit 1 ;;
esac`,
      { mode: 0o700 }
    )
  const options = {
    home,
    env: { HOME: home, PATH: home },
    runAgent,
    listModels: async () => [
      {
        id: 'custom[1m]',
        name: 'Custom',
        efforts: ['tiny', 'enormous'],
        default: true,
        ignored: 'secret'
      },
      { id: 'second', name: 'Other', efforts: [] }
    ]
  }
  const chat = chatService(store, options)
  const call = (data) => chat.action(p.id, data)
  const cleanup = []
  t.after(async () => {
    for (const dispose of cleanup) await dispose()
    chat.close()
    await rm(home, { recursive: true, force: true })
  })
  const input = {
    action: 'send',
    surface: { mode: 'video', page: 'story' },
    provider: 'codex',
    text: 'Question'
  }
  return { home, root, store, p, other, options, call, chat, input, script, cleanup }
}

test(
  'live model catalog, refreshed choices, guarded updater and rejection of stale or unrelated input',
  shellFixture,
  async (t) => {
    const { home, call, script, input } = await setup(t)
    const client = { provider: 'codex', action: 'catalog' }
    const catalog = await call(client)
    assert.equal(catalog.version, '1.2.3')
    assert.equal(catalog.update, 'update')
    assert.deepEqual(catalog.models[0].efforts, ['tiny', 'enormous'])
    assert.ok(!JSON.stringify(catalog).includes('secret'))
    const update = { action: 'update-client', provider: 'codex', stamp: catalog.stamp }
    await assert.rejects(call(update), /active chats/)
    await assert.rejects(call({ ...update, confirm: true, stamp: 'forged' }), /Refresh/)
    await assert.rejects(readFile(join(home, 'invoked')))
    await call({ ...update, confirm: true })
    assert.equal(await readFile(join(home, 'invoked'), 'utf8'), 'invoked\n')
    await call(client)
    await writeFile(script, '#!/bin/sh\necho 2.0.0\n')
    await assert.rejects(call({ ...update, confirm: true }), /changed/)
    const next = await call(client)
    assert.equal(next.version, '2.0.0')
    assert.equal(next.update, undefined)
    await assert.rejects(call({ ...input, model: 'second', effort: 'tiny' }), /unavailable/)
    await assert.rejects(call({ ...input, model: '--bad' }), /Check the agent/)
    await assert.rejects(call({ ...input, provider: 'not-installed' }), /Check the agent/)
    await assert.rejects(call({ ...input, cwd: '/' }), /Check the agent/)
    await assert.rejects(
      call({ ...input, surface: { ...input.surface, files: ['unknown'] } }),
      /missing/
    )
  }
)
test('history survives restart, pages, resumes with new choices, and can be deleted independently of the project', async (t) => {
  const { store, p, other, call, chat, input, options, cleanup } = await setup(t)
  let id, last
  for (let i = 0; i < 42; i++) {
    const sent = await call({ ...input, text: 'Question ' + i, id, last })
    id = sent.current
    last = sent.turns.at(-1).id
  }
  const restarted = chatService(store, options)
  cleanup.push(() => restarted.close())
  const read = await restarted.action(p.id, { action: 'read' })
  assert.equal(read.current, id)
  assert.equal(read.turns.length, 40)
  assert.equal(read.older, true)
  const older = await call({ action: 'older', id, before: read.turns[0].id })
  assert.deepEqual(
    older.turns.map((t) => t.message),
    ['Question 0', 'Question 1']
  )
  await assert.rejects(chat.action(other.id, { action: 'read', id }), /not found/)
  await assert.rejects(call({ ...input, id, last: older.turns[1].id }), /Chat changed/)
  const next = await call({ ...input, id, last, model: 'custom[1m]', effort: 'enormous' })
  assert.equal(next.turns.at(-1).effort, 'enormous')
  assert.equal(next.turns.at(-2).effort, '')
  await call({ action: 'delete', id })
  assert.equal((await call({ action: 'read' })).threads.length, 0)
  assert.equal((await store.get(p.id)).revision, p.revision)
})
test('tool requests are allowed by default and malformed or stopped requests are denied', async (t) => {
  const { call, chat, input } = await setup(t, async (x) => {
    agent = x
    await delay(60000, null, { signal: x.signal })
  })
  let agent
  assert.equal((await call({ action: 'read' })).toolPermissions, 'allow')
  const started = await call(input)
  const request = { title: 'Write?', detail: 'demo' }
  assert.equal(await agent.approve(request), true)
  assert.equal((await call({ action: 'read' })).live.approval, undefined)
  for (const invalid of [null, {}, { ...request, title: 12 }, { ...request, detail: 'x'.repeat(24001) }])
    assert.equal(await agent.approve(invalid), false)
  assert.equal(chat.busy(), true)
  await call({ action: 'stop', turn: started.live.id })
  assert.equal(await agent.approve(request), false)
})

test('tool permissions are saved per library and shared across its productions', async (t) => {
  const { home, store, p, other, options, call, chat, cleanup } = await setup(t)
  const select = (toolPermissions) => call({ action: 'set-permissions', toolPermissions })
  await assert.rejects(select('always'), { status: 400 })
  await assert.rejects(select(undefined), { status: 400 })
  assert.deepEqual(await select('ask'), { toolPermissions: 'ask' })
  assert.equal((await chat.action(other.id, { action: 'read' })).toolPermissions, 'ask')
  const reopened = chatService(store, options)
  cleanup.push(() => reopened.close())
  assert.equal((await reopened.action(p.id, { action: 'read' })).toolPermissions, 'ask')
  const separate = new Store(join(home, 'Separate library'))
  const production = await separate.create({ name: 'Separate', template: 'blank' })
  const another = chatService(separate, options)
  cleanup.push(() => another.close())
  assert.equal((await another.action(production.id, { action: 'read' })).toolPermissions, 'allow')
  assert.deepEqual(await select('allow'), { toolPermissions: 'allow' })
  assert.equal((await reopened.action(p.id, { action: 'read' })).toolPermissions, 'allow')
})

test('manual approvals are single-use, use the turn setting and clear on cancel', async (t) => {
  const { root, options, p, call, input, cleanup } = await setup(t, async (x) => {
    x.onText('Starting')
    x.onText((await x.approve({ title: 'Write?', detail: 'demo' })) ? ' Granted' : ' Declined')
    await x.approve({ title: 'Again?', detail: 'demo2' })
  })
  await call({ action: 'set-permissions', toolPermissions: 'ask' })
  const first = await call(input)
  const reply = { action: 'approve', turn: first.live.id, request: first.live.approval.id, allow: true }
  await call({ action: 'set-permissions', toolPermissions: 'allow' })
  assert.equal((await call({ action: 'read', since: first.key })).toolPermissions, 'allow')
  await assert.rejects(call(input), /running/)
  await assert.rejects(call({ action: 'delete', id: first.current }), /Stop/)
  await assert.rejects(call({ ...reply, turn: 'stale' }), /ended/)
  await call(reply)
  await assert.rejects(call(reply), /expired/)
  const progress = await call({ action: 'read', since: first.key })
  assert.equal(progress.live.approval.title, 'Again?')
  assert.equal(progress.delta.reply, 'Starting Granted')
  assert.equal(progress.turns, undefined)
  await call({ action: 'stop', turn: first.live.id })
  await delay(5)
  assert.equal((await call({ action: 'read' })).turns[0].error, 'Stopped')
  const { url, server } = await start(root, 0, options)
  cleanup.push(() => new Promise((resolve) => server.close(resolve)))
  const response = await fetch(url + '/api/chat/' + p.id, {
    method: 'POST',
    headers: { 'X-Storybench': '1' },
    body: JSON.stringify({ action: 'set-permissions', toolPermissions: 'ask' })
  })
  assert.equal(response.status, 403)
})

test('worker tool permissions never authorize a worker launch or an external worker request', async (t) => {
  const { chat, p, call, input, store } = await setup(t, async (x) => {
    if (x.env.STORYBENCH_WORKER === '1') {
      x.onText((await x.approve({ title: 'Use CLI tool?', detail: 'demo' })) ? 'Allowed' : 'Denied')
    } else {
      token = x.mcp.env.STORYBENCH_TURN
      await delay(60000, null, { signal: x.signal })
    }
  })
  let token
  chat.connect(4716)
  await chat.setup('delegation', {
    action: 'save',
    policy: {
      mode: 'ask',
      limit: 1,
      allowed: ['codex'],
      fallback: 'self',
      roles: [
        {
          id: 'design',
          label: 'Design',
          choices: [{ provider: 'codex', model: 'custom[1m]', effort: '' }]
        }
      ]
    }
  })
  const session = randomUUID()
  const dispatch = (name, args, leadToken) =>
    chat.dispatch({
      root: store.root,
      session,
      token: leadToken,
      name,
      args: { projectId: p.id, ...args }
    })
  const delegate = (leadToken) =>
    dispatch('delegate_task', { role: 'design', task: 'Review a slide' }, leadToken)
  const status = (workerId, leadToken) =>
    dispatch('agent_status', { workerId, waitSeconds: 2 }, leadToken)
  const approve = (state, allow) =>
    call({ action: 'approve', turn: state.live.id, request: state.live.approval.id, allow })
  const read = () => call({ action: 'read' })
  const lead = await call(input)
  const internal = await delegate(token)
  assert.equal(internal.status, 'Needs permission')
  assert.match((await read()).live.approval.title, /^Delegate to /)
  await approve(await read(), true)
  assert.equal((await status(internal.workerId, token)).report, 'Allowed')
  await call({ action: 'stop', turn: lead.live.id })

  const external = await delegate()
  assert.equal(external.status, 'Needs permission')
  assert.match((await read()).live.approval.title, /^External request · Delegate to /)
  await approve(await read(), true)
  let prompt
  for (let i = 0; i < 100; i++) {
    prompt = await read()
    if (prompt.live?.approval) break
    await delay(10)
  }
  assert.match(prompt.live?.approval?.title, /Use CLI tool\?$/)
  await approve(prompt, false)
  assert.equal((await status(external.workerId)).report, 'Denied')
})

test('queued follow-ups persist across restarts without running on startup, and belong to one chat', async (t) => {
  const calls = []
  const { chat, store, options, p, other, input, call, cleanup } = await setup(t, async (x) => {
    calls.push(x.prompt)
    if (calls.length === 1) return delay(60000, null, { signal: x.signal })
    x.onText('Completed')
  })
  const start = await call(input)
  const id = start.current
  const queue = { action: 'queue', id, text: 'Next', surface: input.surface }
  await assert.rejects(chat.action(other.id, queue), /not found/)
  for (let i = 0; i < 12; i++) await call({ ...queue, text: 'Next ' + i })
  await assert.rejects(call(queue), /full/)
  await call({ action: 'stop', turn: start.live.id })
  await delay(15)
  chat.close()
  const movie = join(store.root, p.folder, 'Drafts/Video/Queued.mp4')
  await writeFile(movie, 'video fixture')
  const { files } = await store.get(p.id)
  const fileId = files.find((f) => f.name === 'Queued.mp4').id
  await store.update(p.id, { notes: [{ fileId, text: 'Fix captions' }] })
  const restarted = chatService(store, options)
  cleanup.push(() => restarted.close())
  const act = (data) => restarted.action(p.id, data)
  const after = await act({ action: 'read' })
  assert.equal(after.queue.length, 12)
  assert.equal(calls.length, 1)
  await act({ action: 'dequeue', id, queueId: after.queue[0].id })
  await act({ action: 'resume-queue', id })
  for (let tries = 0; tries < 50 && (await act({ action: 'read' })).live; tries++) await delay(10)
  const final = await act({ action: 'read' })
  assert.doesNotMatch(calls[0], /Open feedback on active reviews/)
  assert.match(calls[1], /Open feedback on active reviews.*Queued.mp4/)
  assert.doesNotMatch(calls[1], /Fix captions/)
  await store.deliverable(p.id, fileId, { retired: true })
  const brief = await act({ action: 'brief', surface: input.surface })
  assert.doesNotMatch(brief.brief, /Open feedback on active reviews|Queued.mp4/)
  assert.equal(final.queue.length, 0)
  assert.equal(final.turns.length, 12)
  assert.deepEqual(
    calls.slice(1).map((s) => s.split('\n').at(-1)),
    Array.from({ length: 11 }, (_, i) => 'Next ' + (i + 1))
  )
})

test('questions expire without approval and accept one reply only from the active turn', async (t) => {
  const { ask } = await import('../lib/questions.js')
  const run = { controller: new AbortController(), pending: [], version: 0, questions: [] }
  assert.equal(await ask(run, { prompt: 'Timed prompt' }, undefined, '', 10), null)
  assert.equal(run.pending.length, 0)
  const { call, input } = await setup(t, async (x) => {
    const a = await x.ask({
      prompt: 'Which one?',
      choices: [{ label: 'A' }, { label: 'B' }],
      custom: false
    })
    x.onText(a?.join() || 'Nothing')
  })
  const start = await call(input)
  const answer = {
    action: 'answer',
    turn: start.live.id,
    request: start.live.question.id,
    answers: ['A']
  }
  assert.equal(start.live.approval, undefined)
  await assert.rejects(call({ ...answer, action: 'approve', allow: true }), /expired/)
  await assert.rejects(call({ ...answer, turn: 'stale' }), /expired/)
  await assert.rejects(call({ ...answer, answers: ['A', 'B'] }), /shorter/)
  await assert.rejects(call({ ...answer, answers: ['C'] }), /listed/)
  await call(answer)
  await assert.rejects(call(answer), /expired/)
  const read = await call({ action: 'read' })
  assert.equal(read.turns[0].reply, 'A')
  assert.deepEqual(read.turns[0].questions[0].answers, ['A'])
})
