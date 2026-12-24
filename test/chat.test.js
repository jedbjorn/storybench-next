import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../lib/store.js'
import { chatService } from '../lib/chat.js'
import { start } from '../lib/server.js'
import { clientName, fixtureClient, shellFixture, windows } from './test-platform.js'

async function setup(
  t,
  runAgent = async (x) => {
    x.onSession('session')
    x.onText('Answered')
  },
  workerQuietMs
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
    workerQuietMs,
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
    await assert.rejects(call({ ...input, model: 'second', effort: 'tiny' }), /Edit presets/)
    await assert.rejects(call({ ...input, model: '--bad' }), /Check the agent/)
    await assert.rejects(call({ ...input, provider: 'not-installed' }), /Check the agent/)
    await assert.rejects(call({ ...input, cwd: '/' }), /Check the agent/)
    await assert.rejects(
      call({ ...input, surface: { ...input.surface, files: ['unknown'] } }),
      /missing/
    )
  }
)
test('the app-wide lead comes from live catalogs without starting a turn', async (t) => {
  const { home, store, p, options, cleanup } = await setup(t)
  await fixtureClient(home, 'claude')
  await fixtureClient(home, 'opencode')
  const seen = []
  const signedOut = new Set()
  const models = {
    codex: [{ id: 'gpt-6.2-sol' }],
    claude: [{ id: 'sonnet' }],
    opencode: [{ id: 'cloud/claude-sonnet-5' }]
  }
  const service = chatService(store, {
    ...options,
    listModels: async ({ executable, onSignInRequired }) => {
      const name = clientName(executable)
      seen.push(name)
      if (signedOut.has(name)) onSignInRequired()
      if (!models[name]) throw Error('Not connected')
      return models[name]
    }
  })
  cleanup.push(() => service.close())
  const catalog = (discoverLead = true) =>
    service.action(p.id, {
      action: 'catalog',
      provider: 'codex',
      refresh: true,
      discoverLead
    })
  assert.equal((await catalog()).model, 'gpt-6.2-sol')
  assert.deepEqual(seen, ['codex'])
  models.codex = [{ id: 'gpt-6-astra', default: true }]
  assert.equal((await catalog(false)).models[0].id, 'gpt-6-astra')
  assert.deepEqual(seen, ['codex', 'codex'])
  const next = await catalog()
  assert.equal(next.id, 'claude')
  assert.equal(next.model, 'sonnet')
  assert.deepEqual(seen.slice(-2), ['codex', 'claude'])
  signedOut.add('codex')
  models.codex = [{ id: 'gpt-6.2-sol', efforts: ['high'] }]
  assert.equal((await catalog()).id, 'claude')
  const explicit = await catalog(false)
  assert.equal(explicit.id, 'codex')
  assert.equal(explicit.signInRequired, true)
  assert.equal(explicit.recommendedModel, undefined)
  assert.equal(explicit.models.length, 1)
  const plan = await service.setup('delegation', { action: 'read' })
  assert.deepEqual(plan.catalogs.find((c) => c.id === 'codex').models, [])
  assert.ok(plan.warnings.some((w) => w.includes('signed out')))
  signedOut.clear()
  models.codex = [{ id: 'gpt-6-astra', default: true }]
  models.claude = undefined
  assert.equal((await catalog()).id, 'opencode')
  models.opencode = []
  assert.equal((await catalog()).id, 'codex')
  signedOut.add('codex')
  assert.equal((await catalog()).id, 'claude')
  signedOut.clear()
  models.codex = undefined
  models.claude = [{ id: 'opus' }]
  assert.equal((await catalog()).id, 'claude')
  models.claude = []
  assert.equal((await catalog()).id, 'codex')
  assert.deepEqual((await service.action(p.id, { action: 'read' })).threads, [])
})

function setLead(service, model, effort, preset = 'balanced') {
  return service.setup('delegation', {
    action: 'save',
    preset,
    roles: [{ id: 'lead', label: 'Main chat', choices: [{ provider: 'codex', model, effort }] }]
  })
}

test('an upgrade starts on Balanced and old chats cannot restore model choices', async (t) => {
  const sent = []
  const { home, store, p, other, input, options, cleanup } = await setup(t, async (x) => {
    sent.push([x.model, x.effort])
    x.onText('Answered')
  })
  let sol = 'gpt-6.2-sol'
  const service = chatService(store, {
    ...options,
    listModels: async () => [
      { id: 'gpt-6-astra', default: true, efforts: ['high'] },
      { id: sol, efforts: ['low'] }
    ]
  })
  cleanup.push(() => service.close())
  const call = (overrides = {}) => service.action(p.id, { ...input, ...overrides })
  const catalog = (project = p.id) => service.action(project, { action: 'catalog', discoverLead: true })
  const first = await call()
  const resume = { id: first.current, last: first.turns[0].id }
  const stateDir = join(home, '.local/state/storybench-next')
  // Simulate a 2.x conversation with a stored premium model and an old preset file.
  const legacy = new DatabaseSync(join(stateDir, 'chats.sqlite'))
  legacy.exec(`DELETE FROM chat_routes;
    UPDATE chats SET model='gpt-6-astra',effort='high';
    UPDATE turns SET model='gpt-6-astra',effort='high';`)
  legacy.close()
  await writeFile(
    join(stateDir, 'delegation-presets.json'),
    JSON.stringify({ format: 1, preset: 'quality', edits: {} })
  )
  const initial = await service.action(p.id, { action: 'read' })
  assert.equal(initial.current, undefined)
  assert.equal(initial.threads.length, 1)
  const previous = await service.action(p.id, { action: 'read', id: resume.id })
  assert.equal(previous.turns[0].model, 'gpt-6-astra')
  assert.equal(previous.override, undefined)
  const balanced = await catalog()
  assert.equal(balanced.state.preset, 'balanced')
  assert.equal(balanced.model, sol)
  for (const override of [
    { provider: 'codex' },
    { model: 'gpt-6-astra' },
    { model: '' },
    { effort: 'high' },
    { automatic: false }
  ])
    await assert.rejects(call(override), /Edit presets/)
  const resumed = await call({ ...resume, expected: balanced.selection })
  assert.equal(resumed.turns.at(-1).model, sol)
  await setLead(service, 'gpt-6-astra', 'high')
  await assert.rejects(call({ expected: balanced.selection }), { status: 409 })
  const edited = await catalog(other.id)
  assert.equal(edited.model, 'gpt-6-astra')
  assert.equal(edited.effort, 'high')
  assert.notEqual(edited.state.revision, balanced.state.revision)
  const updated = await call({
    id: resume.id,
    last: resumed.turns.at(-1).id,
    expected: edited.selection
  })
  assert.equal(updated.turns.at(-1).effort, 'high')
  await service.setup('delegation', { action: 'select', preset: 'eco' })
  await assert.rejects(call({ expected: edited.selection }), { status: 409 })
  sol = 'gpt-6.3-sol'
  await service.action(p.id, { action: 'catalog', discoverLead: true, refresh: true })
  await call({ id: resume.id, last: updated.turns.at(-1).id })
  assert.deepEqual(sent, [
    ['gpt-6.2-sol', ''],
    ['gpt-6.2-sol', ''],
    ['gpt-6-astra', 'high'],
    [sol, '']
  ])
})

test('Main chat overrides stay with one native session and retain exact selectors across restarts', async (t) => {
  const calls = []
  const { home, input, chat, call, store, p, options, cleanup } = await setup(t, async (x) => {
    calls.push([clientName(x.executable), x.model, x.effort, x.sessionId, x.automatic])
    x.onSession('session')
    x.onText('Answered')
  })
  await fixtureClient(home, 'claude')
  const catalog = { action: 'catalog', discoverLead: true }
  const preset = await call(catalog)
  assert.deepEqual(preset.choice, { provider: 'codex', model: '', effort: '' })
  const override = { provider: 'claude', model: '', effort: 'enormous' }
  const preview = await call({ ...catalog, override })
  assert.equal(preview.id, 'claude')
  assert.equal(preview.model, 'custom[1m]')
  assert.deepEqual(preview.choice, override)
  assert.deepEqual(preview.models[0].efforts, ['tiny', 'enormous'])
  assert.equal(preview.models[0].ignored, undefined)
  const first = await call({ ...input, override, expected: preview.selection })
  const id = first.current
  assert.deepEqual(first.override, override)
  assert.deepEqual(chat.presetState(), preset.state)
  chat.close()
  const restarted = chatService(store, options)
  cleanup.push(() => restarted.close())
  const act = (data) => restarted.action(p.id, data)
  const restored = await act({ action: 'read' })
  assert.deepEqual(restored.override, override)
  assert.deepEqual((await act({ action: 'read', since: restored.key })).override, override)
  const resume = { ...input, id, last: restored.turns[0].id }
  await assert.rejects(act({ ...resume, expected: preset.selection }), /Start a new chat/)
  const changed = { provider: 'claude', model: 'second', effort: '' }
  const { selection } = await act({ ...catalog, override: changed })
  await act({ ...resume, override: changed, expected: selection })
  const other = await act({ ...input, expected: preset.selection })
  assert.equal(other.override, undefined)
  assert.deepEqual((await act({ action: 'read', id })).override, changed)
  assert.deepEqual(calls, [
    ['claude', '', 'enormous', undefined, false],
    ['claude', 'second', '', 'session', false],
    ['codex', '', '', undefined, true]
  ])
})

test('a Main chat override needs its own current preview and an available model and effort', async (t) => {
  const { input, store, p, options, cleanup } = await setup(t)
  let signedOut = false
  let models = await options.listModels()
  const service = chatService(store, {
    ...options,
    listModels: async ({ onSignInRequired }) => {
      if (signedOut) onSignInRequired()
      return models
    }
  })
  cleanup.push(() => service.close())
  const call = (data) => service.action(p.id, data)
  const preview = (override) => call({ action: 'catalog', discoverLead: true, override })
  const override = { provider: 'codex', model: 'custom[1m]', effort: 'tiny' }
  await setLead(service, override.model, override.effort)
  const { selection: expected } = await preview(override)
  assert.notEqual((await preview()).selection, expected)
  await assert.rejects(call({ ...input, override }), /Preview/)
  await assert.rejects(call({ ...input, expected }), { status: 409 })
  await assert.rejects(call({ ...input, expected, override: { ...override, effort: 'enormous' } }), {
    status: 409
  })
  for (const invalid of [null, {}, { ...override, model: '--bad' }, { ...override, automatic: true }]) {
    await assert.rejects(preview(invalid), { status: 400 })
    await assert.rejects(call({ ...input, expected, override: invalid }), { status: 400 })
  }
  await assert.rejects(preview({ ...override, provider: 'missing' }), /unavailable/)
  const send = () => call({ ...input, expected, override })
  signedOut = true
  await assert.rejects(send(), /signed out/)
  signedOut = false
  models[0].efforts = ['enormous']
  await assert.rejects(send(), /does not offer effort/)
  models = [models[1]]
  await assert.rejects(send(), /unavailable/)
  assert.deepEqual((await call({ action: 'read' })).threads, [])
})

test('changing a client default when high effort is unavailable invalidates a preview before any turn runs', async (t) => {
  const { store, p, input, options, cleanup } = await setup(t)
  let effort = 'low'
  const service = chatService(store, {
    ...options,
    listModels: async () => [
      { id: 'gpt-6-sol', default: true, efforts: ['low', 'medium'], defaultEffort: effort }
    ]
  })
  cleanup.push(() => service.close())
  const catalog = () => service.action(p.id, { action: 'catalog', discoverLead: true, refresh: true })
  const preview = await catalog()
  effort = 'medium'
  const changed = await catalog()
  assert.equal(changed.effort, 'medium')
  assert.notEqual(changed.selection, preview.selection)
  await assert.rejects(service.action(p.id, { ...input, expected: preview.selection }), { status: 409 })
  assert.deepEqual((await service.action(p.id, { action: 'read' })).threads, [])
})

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
  await setLead(chat, 'custom[1m]', 'enormous')
  const next = await call({ ...input, id, last })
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

test('in-app workers start automatically while external workers need separate approvals', async (t) => {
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
    preset: 'balanced',
    roles: [
      {
        id: 'design',
        label: 'Design',
        choices: [{ provider: 'codex', model: 'custom[1m]', effort: '' }]
      }
    ]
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
  assert.notEqual(internal.status, 'Needs permission')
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

const generate = (...files) => ({
  action: 'send',
  text: 'Generate Publish Info',
  surface: { mode: 'video', page: 'release', publishing: true, files: files.map((f) => f.id) }
})

test('Generate Publish Info follows Canva availability at execution and stays scoped to staged videos', async (t) => {
  const calls = []
  const finish = Promise.withResolvers()
  const { store, p, options, cleanup } = await setup(t, async ({ prompt, mcp, onText }) => {
    calls.push({ prompt, canva: mcp.env.STORYBENCH_CANVA })
    if (calls.length === 1) await finish.promise
    onText('Done')
  })
  let connected = true
  const service = chatService(store, {
    ...options,
    canva: { forTurn: () => (connected ? async () => {} : undefined) }
  })
  service.connect(1234)
  cleanup.push(() => service.close())
  const call = (data) => service.action(p.id, data)
  await writeFile(join(store.root, p.folder, 'Drafts/Video/Cut.mp4'), 'fixture')
  const draft = (await store.get(p.id)).files.find((f) => f.name === 'Cut.mp4')
  const first = await store.release(p.id, draft.id)
  await store.deliverable(p.id, draft.id, { retired: false })
  const second = await store.release(p.id, draft.id)
  await store.deliverable(p.id, second.id, { canvaUrl: 'https://www.canva.com/design/Saved/edit' })
  await assert.rejects(call(generate(draft)), { status: 409 })
  await assert.rejects(call(generate(first, first)), /only once/)
  const { current: id, live } = await call(generate(first))
  assert.deepEqual(live.publishing, [first.id])
  await assert.rejects(call(generate(first)), { status: 409, message: /already in progress/ })
  await assert.rejects(call({ ...generate(second, first), id, action: 'queue' }), { status: 409 })
  const pending = await call({ ...generate(second), id, action: 'queue' })
  assert.deepEqual(pending.queue[0].publishing, [second.id])
  assert.deepEqual(pending.publishingQueue, [second.id])
  connected = false
  finish.resolve()
  for (let i = 0; i < 100 && service.busy(); i++) await delay(10)
  assert.equal(calls.length, 2)
  for (const { prompt } of calls) {
    assert.match(prompt, /three title options and a finished description/)
    assert.match(prompt, /three distinct thumbnail images/)
    assert.match(prompt, /register_artifact/)
    assert.match(prompt, /update_release/)
    assert.match(prompt, /thumbnailIds/)
  }
  assert.match((await call({ action: 'read', id })).turns[0].reply, /missing editable Canva link/)
  assert.match(calls[0].prompt, /attach-thumbnail-board/)
  assert.equal(calls[0].canva, '1')
  assert.match(calls[0].prompt, /canva tool as lead for all thumbnail creation and revisions/)
  assert.match(calls[0].prompt, /unless the creator explicitly opts out of Canva/)
  assert.doesNotMatch(calls[0].prompt, /fill remaining image slots locally/)
  assert.match(calls[0].prompt, /canvaUrl/)
  assert.match(calls[0].prompt, /export-design/)
  assert.match(calls[0].prompt, /save-page/)
  assert.match(calls[0].prompt, /Never use Canva AI/)
  assert.doesNotMatch(calls[0].prompt, /Ask before uploading files/)
  assert.equal(calls[1].canva, undefined)
  assert.match(calls[1].prompt, /native thumbnail\.py/)
  assert.match(calls[1].prompt, /source local/)
  assert.doesNotMatch(calls[1].prompt, /export-design|save-page/)
  await store.deliverable(p.id, first.id, { consumed: true })
  await assert.rejects(call(generate(first)), { status: 409 })
})

test('overlapping publish requests share one queue reservation across chats in the same production', async (t) => {
  const { call, chat, input, store, p, other } = await setup(t)
  await writeFile(join(store.root, p.folder, 'Drafts/Video/Cut.mp4'), 'fixture')
  const draft = (await store.get(p.id)).files.find((f) => f.name === 'Cut.mp4')
  const first = await store.release(p.id, draft.id)
  await store.deliverable(p.id, draft.id, { retired: false })
  const second = await store.release(p.id, draft.id)
  const a = await call(input)
  const b = await call(input)
  const queue = (chat, ...files) => call({ ...generate(...files), action: 'queue', id: chat.current })
  const attempts = await Promise.allSettled([queue(a, first), queue(b, first)])
  assert.equal(attempts.filter((r) => r.status === 'fulfilled').length, 1)
  assert.equal(attempts.find((r) => r.status === 'rejected').reason.status, 409)
  const [owner, idle] = attempts[0].status === 'fulfilled' ? [a, b] : [b, a]
  const readIdle = () => call({ action: 'read', id: idle.current, since: idle.key })
  const state = await readIdle()
  assert.deepEqual(state.queue, [])
  assert.deepEqual(state.publishingQueue, [first.id])
  assert.deepEqual((await chat.action(other.id, { action: 'read' })).publishingQueue, [])
  await assert.rejects(queue(idle, second, first), { status: 409 })
  await assert.rejects(call(generate(second, first)), { status: 409 })
  const pending = await queue(idle, second)
  assert.deepEqual(pending.queue[0].publishing, [second.id])
  await call({ action: 'dequeue', id: idle.current, queueId: pending.queue[0].id })
  assert.deepEqual((await readIdle()).publishingQueue, [first.id])
  await call({ action: 'resume-queue', id: owner.current, last: owner.turns.at(-1).id })
  assert.deepEqual((await readIdle()).publishingQueue, [])
  assert.equal((await queue(idle, first)).queue.length, 1)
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
  await assert.rejects(call({ ...queue, model: 'second' }), /Edit presets/)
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
  await act({ action: 'resume-queue', id, last: after.turns.at(-1).id })
  for (let tries = 0; tries < 50 && (await act({ action: 'read' })).live; tries++) await delay(10)
  const final = await act({ action: 'read' })
  assert.doesNotMatch(calls[0], /Open feedback on active reviews/)
  assert.match(calls[1], /Open feedback on active reviews.*Queued.mp4/)
  assert.doesNotMatch(calls[1], /Fix captions/)
  await store.deliverable(p.id, fileId, { retired: true })
  const brief = await act({ action: 'brief', surface: input.surface })
  assert.doesNotMatch(brief.brief, /Open feedback on active reviews|Queued.mp4/)
  assert.match(brief.brief, /recreate retired Shorts.*creator explicitly requests/)
  assert.equal(final.queue.length, 0)
  assert.equal(final.turns.length, 12)
  assert.deepEqual(
    calls.slice(1).map((s) => s.split('\n').at(-1)),
    Array.from({ length: 11 }, (_, i) => 'Next ' + (i + 1))
  )
})

test('queued replies reuse the Main chat override until a new preview is accepted', async (t) => {
  const sent = []
  const finish = Promise.withResolvers()
  const { call, input, chat } = await setup(t, async (x) => {
    sent.push(x.effort)
    if (sent.length === 1) await finish.promise
    x.onText(sent.length === 2 ? 'Continue?' : 'Done')
  })
  const route = async (effort) => {
    const override = { provider: 'codex', model: 'custom[1m]', effort }
    const { selection } = await call({ action: 'catalog', discoverLead: true, override })
    return { override, expected: selection }
  }
  const first = await route('tiny')
  const { current: id } = await call({ ...input, ...first })
  const queue = { action: 'queue', id, text: 'Follow up', surface: input.surface }
  await assert.rejects(call({ ...queue, override: first.override }), /Edit presets/)
  await call(queue)
  await call(queue)
  finish.resolve()
  for (let tries = 0; tries < 100 && chat.busy(); tries++) await delay(10)
  assert.deepEqual(sent, ['tiny', 'tiny'])
  const pending = await call({ action: 'read', id })
  const resume = { action: 'resume-queue', id, last: pending.turns.at(-1).id }
  const next = await route('enormous')
  await assert.rejects(call({ ...resume, override: next.override }), /Preview/)
  await assert.rejects(call({ ...resume, ...next, expected: first.expected }), { status: 409 })
  await assert.rejects(call({ ...resume, ...next, last: pending.turns[0].id }), /Chat changed/)
  assert.equal(pending.queue.length, 1)
  assert.deepEqual(pending.override, first.override)
  const resumed = await call({ ...resume, ...next })
  assert.deepEqual(resumed.override, next.override)
  assert.equal(resumed.queue.length, 0)
  const followPreset = await call({ ...input, id, last: resumed.turns.at(-1).id })
  assert.equal(followPreset.override, undefined)
  assert.deepEqual(sent, ['tiny', 'tiny', 'enormous', ''])
})

test('switching a preset pauses unattended follow-ups until the user resumes with the new route', async (t) => {
  const sent = []
  let finish
  const { chat, input, call } = await setup(t, async (x) => {
    sent.push(x.effort)
    if (sent.length === 1)
      await new Promise((resolve) => {
        finish = resolve
      })
    x.onText('Done')
  })
  const preview = () => call({ action: 'catalog', discoverLead: true })
  const old = await preview()
  const { current: id } = await call(input)
  await call({ action: 'queue', id, text: 'Follow up', surface: input.surface })
  await setLead(chat, 'custom[1m]', 'tiny', 'eco')
  finish()
  let state
  for (let i = 0; i < 100; i++) {
    state = await call({ action: 'read' })
    if (!state.live) break
    await delay(10)
  }
  assert.match(state.queueIssue, /changed/)
  assert.equal(state.queue.length, 1)
  assert.deepEqual(sent, [''])
  await assert.rejects(call({ action: 'resume-queue', id, model: 'second' }), /Edit presets/)
  await assert.rejects(call({ action: 'resume-queue', id, expected: old.selection }), { status: 409 })
  const resumed = await call({
    action: 'resume-queue',
    id,
    last: state.turns.at(-1).id,
    expected: (await preview()).selection
  })
  assert.equal(resumed.queue.length, 0)
  assert.deepEqual(sent, ['', 'tiny'])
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

test('waiting on a worker resumes the lead once, in the same turn, with the final evidence', async (t) => {
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  let leads = 0
  let workerId
  const session = randomUUID()
  const dispatch = (token, name, args = {}) =>
    chat.dispatch(
      { root: store.root, session, token, name, args: { projectId: p.id, ...args } },
      { waitMs: 5 }
    )
  const { chat, store, p, call, input } = await setup(t, async (x) => {
    if (x.env.STORYBENCH_WORKER) {
      x.onUsage({ input: 400, output: 9, complete: true })
      await finish.promise
      x.onText('Work in progress. '.repeat(400))
      x.onText('Proof at Work/check.json')
      return
    }
    leads++
    x.onUsage({ input: 50, output: 1, complete: false })
    x.onUsage({ input: 99, output: 8, complete: true })
    const token = x.mcp.env.STORYBENCH_TURN
    if (leads === 1) {
      x.onSession('native-thread')
      const a = await dispatch(token, 'delegate_task', { role: 'design', task: 'Review the timeline' })
      workerId = a.workerId
      const status = await dispatch(token, 'agent_status', { workerId })
      assert.equal(status.task, undefined)
      assert.equal(status.usage, undefined)
      await assert.rejects(dispatch(undefined, 'wait_for_workers'), /resumable/)
      await assert.rejects(dispatch(randomUUID(), 'wait_for_workers'), /ended/)
      const pause = await dispatch(token, 'wait_for_workers', { workerIds: [workerId] })
      assert.equal(pause.paused, true)
      await assert.rejects(dispatch(token, 'wait_for_workers'), /already scheduled/)
      x.onText('I’ll wait for the review.')
      started.resolve()
    } else {
      assert.equal(x.sessionId, 'native-thread')
      assert.match(x.prompt, /Proof at Work\/check.json/)
      const done = await dispatch(token, 'wait_for_workers', { workerIds: [workerId] })
      assert.equal(done.paused, false)
      assert.equal(done.workers.length, 1)
      x.onText('Review verified.')
    }
  })
  chat.connect(4716)
  await chat.setup('delegation', {
    action: 'save',
    preset: 'balanced',
    roles: [
      {
        id: 'design',
        label: 'Design',
        choices: [{ provider: 'codex', model: 'custom[1m]', effort: '' }]
      }
    ]
  })
  const lead = await call(input)
  await Promise.race([started.promise, delay(2500, undefined, { ref: false })])
  await delay(5)
  const waiting = await call({ action: 'read' })
  assert.equal(waiting.live?.status, 'Waiting for workers', waiting.turns.at(-1)?.error)
  assert.equal(waiting.live.id, lead.live.id)
  finish.resolve()
  for (let i = 0; i < 100 && (await call({ action: 'read' })).live; i++) await delay(5)
  const result = await call({ action: 'read' })
  assert.equal(leads, 2)
  assert.equal(result.turns.length, 1)
  const turn = result.turns[0]
  assert.equal(turn.error, null)
  assert.equal(turn.reply, 'I’ll wait for the review.\n\nReview verified.')
  assert.equal(turn.usage.input, 198)
  assert.equal(turn.workers[0].task, 'Review the timeline')
  assert.equal(turn.workers[0].report.length, 4000)
  assert.equal(result.usageTotals.input, 598)
})

test('Stop during a local wait cancels the worker without another lead request', async (t) => {
  let leads = 0
  const { chat, store, call, p, input } = await setup(t, async (x) => {
    if (x.env.STORYBENCH_WORKER) return delay(60000, null, { signal: x.signal })
    leads++
    x.onSession('thread-1')
    const session = randomUUID()
    const invoke = (name, args) =>
      chat.dispatch({
        session,
        root: store.root,
        token: x.mcp.env.STORYBENCH_TURN,
        name,
        args: { projectId: p.id, ...args }
      })
    await invoke('delegate_task', { role: 'design', task: 'Review' })
    await invoke('wait_for_workers', {})
    x.onText('Waiting for review.')
  })
  chat.connect(4716)
  await chat.setup('delegation', {
    action: 'save',
    preset: 'balanced',
    roles: [
      {
        id: 'design',
        label: 'Design',
        choices: [{ provider: 'codex', model: 'custom[1m]', effort: '' }]
      }
    ]
  })
  const lead = await call(input)
  const read = () => call({ action: 'read' })
  for (let i = 0; i < 100 && (await read()).live?.status !== 'Waiting for workers'; i++) await delay(10)
  assert.equal((await read()).live.status, 'Waiting for workers')
  await call({ action: 'stop', turn: lead.live.id })
  for (let i = 0; i < 100 && (await read()).live; i++) await delay(10)
  const turn = (await read()).turns[0]
  assert.equal(turn.error, 'Stopped')
  assert.equal(turn.workers[0].status, 'Stopped')
  assert.equal(leads, 1)
})

async function notificationFixture(t, work, start, quietMs) {
  const calls = []
  const session = randomUUID()
  const send = (token, name, args = {}, waitMs) =>
    chat.dispatch(
      { root: store.root, session, token, name, args: { projectId: p.id, ...args } },
      { waitMs }
    )
  const { chat, store, p, call, input } = await setup(
    t,
    async (x) => {
      if (x.env.STORYBENCH_WORKER) return work(x, send.bind(null, x.mcp.env.STORYBENCH_ASK))
      calls.push(x)
      x.onUsage({ input: 20, output: 4, complete: true })
      if (calls.length === 1) {
        x.onSession('test-thread')
        const dispatch = send.bind(null, x.mcp.env.STORYBENCH_TURN)
        const job = await dispatch('delegate_task', { role: 'design', task: 'Review the rough cut' })
        await start(x, dispatch, job)
      } else {
        x.onText(x.prompt.includes('Possible stall') ? 'The worker is quiet.' : 'Report received.')
      }
    },
    quietMs
  )
  chat.connect(4716)
  await chat.setup('delegation', {
    action: 'save',
    preset: 'balanced',
    roles: [
      {
        id: 'design',
        label: 'Design',
        choices: [{ provider: 'codex', model: 'custom[1m]', effort: '' }]
      }
    ]
  })
  const read = () => call({ action: 'read' })
  const until = async (condition) => {
    for (let i = 0; i < 500; i++) {
      const state = await read()
      if (condition(state)) return state
      assert.ok(state.live, state.turns[0]?.error || 'Turn ended early')
      await delay(8)
    }
    assert.fail('No expected change in worker activity')
  }
  const { live } = await call(input)
  return { calls, until, read, call, send, turn: live.id }
}

test('a sidebar lead that yields without waiting still receives completion and errors once', async (t) => {
  for (const fails of [false, true]) {
    const { calls, until } = await notificationFixture(
      t,
      async (x) => {
        if (fails) throw Error('Review failed on shot 3')
        x.onText('Reviewed shot 3')
      },
      async (x, dispatch, job) => {
        assert.match(job.instruction, /will deliver completion, errors and possible stalls/)
        assert.match(job.instruction, /Do not poll/)
        // No wait tool call and no intermediate chat text.
      }
    )
    const state = await until((s) => !s.live)
    assert.equal(state.turns[0].error, null)
    assert.equal(calls.length, 2)
    assert.equal(calls[1].sessionId, 'test-thread')
    assert.match(calls[1].prompt, fails ? /Review failed on shot 3/ : /Reviewed shot 3/)
    assert.equal(state.turns[0].reply, 'Report received.')
    assert.equal(state.turns[0].usage.input, 40)
    assert.equal(state.turns[0].workers[0].status, fails ? 'Failed' : 'Completed')
  }
})

test('one quiet notice after a tool pause, activity clears it, and completion still arrives', async (t) => {
  const finish = Promise.withResolvers()
  let worker, workerId, signal
  const { calls, until, call, read, send, turn } = await notificationFixture(
    t,
    async (x, dispatch) => {
      worker = x
      signal = dispatch
      x.onStatus('Encoding')
      await finish.promise
      x.onText('Finished encoding')
    },
    async (x, dispatch, job) => {
      workerId = job.workerId
      const status = await dispatch('agent_status', { workerId })
      assert.match(status.instruction, /Do not poll/)
      const response = await dispatch('wait_for_workers', {}, 1)
      assert.equal(response.paused, true)
      assert.match(response.instruction, /will resume/)
      x.onText('Working.')
    },
    90
  )
  const quiet = (s) => s.turns[0].workers[0]?.quiet
  const first = await until((s) => quiet(s) && calls.length === 2)
  assert.equal(first.turns[0].workers[0].status, 'Running')
  assert.match(calls[1].prompt, /Possible stall/)
  assert.match(calls[1].prompt, /Encoding/)
  assert.equal(calls[1].sessionId, 'test-thread')
  await assert.rejects(call({ action: 'keep-waiting', workerId, turn: randomUUID() }), /turn has ended/)
  await assert.rejects(call({ action: 'keep-waiting', workerId: randomUUID(), turn }), /unavailable/)
  await assert.rejects(send(undefined, 'worker_progress'), /progress channel/)
  await assert.rejects(send(calls[0].mcp.env.STORYBENCH_TURN, 'worker_progress'), /progress channel/)
  await assert.rejects(signal('worker_progress', { output: 'private' }), /output/)
  worker.onStatus('Encoding')
  worker.onStatus('Retrying connection')
  assert.ok(quiet(await read()))
  await call({ action: 'keep-waiting', workerId, turn })
  assert.equal(quiet(await read()), undefined)
  await until(quiet)
  worker.onActivity()
  assert.equal(quiet(await read()), undefined)
  await until(quiet)
  assert.deepEqual(await signal('worker_progress'), { received: true })
  assert.equal(quiet(await read()), undefined)
  await until(quiet)
  assert.equal(calls.length, 2)
  assert.equal(worker.signal.aborted, false)
  finish.resolve()
  const state = await until((s) => !s.live)
  assert.equal(state.turns[0].error, null)
  assert.equal(state.turns[0].workers[0].quiet, undefined)
  assert.equal(calls.length, 3)
  assert.match(calls[2].prompt, /Finished encoding/)
  assert.equal(calls[2].sessionId, 'test-thread')
  await assert.rejects(signal('worker_progress'), /progress channel/)
})

test('a quiet notice returned inside the tool call is never sent as another model request', async (t) => {
  const { calls, until, call, turn } = await notificationFixture(
    t,
    async (x) => delay(60000, null, { signal: x.signal }),
    async (x, dispatch) => {
      const status = await dispatch('wait_for_workers')
      assert.equal(status.paused, true)
      assert.match(status.instruction, /Possible stall/)
      assert.equal(status.workers[0].status, 'Running')
      x.onText('I will keep waiting.')
    },
    60
  )
  const paused = await until((s) => s.turns[0].reply?.includes('keep waiting'))
  await delay(140)
  assert.equal(calls.length, 1)
  await call({ action: 'cancel-worker', workerId: paused.turns[0].workers[0].workerId, turn })
  const state = await until((s) => !s.live)
  assert.equal(state.turns[0].error, null)
  assert.equal(state.turns[0].workers[0].quiet, undefined)
  assert.equal(calls.length, 2)
  assert.match(calls[1].prompt, /Stopped/)
})

test('native and Storybench questions suspend quiet detection until the user responds', async (t) => {
  const { calls, until, call, read, turn } = await notificationFixture(
    t,
    async (x, dispatch) => {
      await x.ask({ prompt: 'Choose a font?' })
      await dispatch('ask_creator', { prompt: 'Is this readable?' })
      x.onText('Decisions received')
    },
    async (x) => x.onText('Waiting for answers.'),
    50
  )
  for (const expected of ['Choose a font?', 'Is this readable?']) {
    const state = await until((s) => s.live?.question?.prompt === expected)
    await delay(105)
    assert.equal((await read()).turns[0].workers[0].quiet, undefined)
    assert.equal(calls.length, 1)
    await call({ action: 'answer', turn, request: state.live.question.id, answers: ['Yes'] })
  }
  const state = await until((s) => !s.live)
  assert.equal(state.turns[0].error, null)
  assert.equal(calls.length, 2)
  assert.match(calls[1].prompt, /Decisions received/)
})

test('a report collected after a tool pause does not trigger a redundant continuation', async (t) => {
  const finish = Promise.withResolvers()
  const { calls, until } = await notificationFixture(
    t,
    async (x) => {
      await finish.promise
      x.onText('Reviewed')
    },
    async (x, dispatch, { workerId }) => {
      const pause = await dispatch('wait_for_workers', {}, 1)
      assert.equal(pause.paused, true)
      finish.resolve()
      const done = await dispatch('agent_status', { workerId, waitSeconds: 2 })
      assert.equal(done.report, 'Reviewed')
      x.onText('Already collected.')
    }
  )
  const state = await until((s) => !s.live)
  assert.equal(state.turns[0].error, null)
  assert.equal(calls.length, 1)
})

test('the sidebar takes over orphaned reads and still receives the first quiet advisory', async (t) => {
  const finish = Promise.withResolvers()
  let wait, status
  const { calls, until } = await notificationFixture(
    t,
    async (x) => {
      await finish.promise
      x.onText('Review completed')
    },
    async (x, dispatch, job) => {
      // Simulate a provider exiting without canceling either open transport.
      wait = assert.rejects(dispatch('wait_for_workers', {}, 20), { name: 'AbortError' })
      status = assert.rejects(dispatch('agent_status', { workerId: job.workerId, waitSeconds: 2 }), {
        name: 'AbortError'
      })
      x.onText('Waiting.')
    },
    85
  )
  await until(() => calls.length === 2)
  await Promise.all([wait, status])
  assert.match(calls[1].prompt, /Possible stall/)
  finish.resolve()
  const state = await until((s) => !s.live)
  assert.equal(state.turns[0].error, null)
  assert.equal(calls.length, 3)
  assert.match(calls[2].prompt, /Review completed/)
})

test('an advisory keeps the selected job independent of another outstanding report', async (t) => {
  const one = Promise.withResolvers(),
    two = Promise.withResolvers()
  let first, second
  const { calls, until } = await notificationFixture(
    t,
    async (x) => {
      if (x.prompt.includes('Unrelated job')) {
        second = x
        await two.promise
        x.onText('Other report')
      } else {
        first = x
        await one.promise
        x.onText('Selected report')
      }
    },
    async (x, dispatch, job) => {
      await dispatch('delegate_task', { role: 'design', task: 'Unrelated job' })
      // A slow machine can take a while to get here. If the job already looked
      // quiet, the wait itself would carry the advisory this test expects later.
      first?.onActivity()
      const response = await dispatch('wait_for_workers', { workerIds: [job.workerId] }, 1)
      assert.equal(response.paused, true)
      assert.equal(response.workers, undefined)
      x.onText('Waiting.')
    },
    400
  )
  await until(() => calls.length === 2)
  assert.match(calls[1].prompt, /Possible stall/)
  second.onActivity()
  one.resolve()
  await until(() => calls.length >= 3)
  assert.match(calls[2].prompt, /Selected report/)
  assert.doesNotMatch(calls[2].prompt, /Other report/)
  two.resolve()
  const state = await until((s) => !s.live)
  assert.equal(state.turns[0].error, null)
  assert.match(calls.at(-1).prompt, /Other report/)
})

test('OpenCode sends the desktop default when resuming after a preset change', async (t) => {
  const values = []
  const { home, store, p, input, options, cleanup } = await setup(t, async (x) => {
    values.push([x.model, x.sessionId])
    x.onSession('session')
    x.onText('Answered')
  })
  await fixtureClient(home, 'opencode')
  const service = chatService(store, {
    ...options,
    listModels: async ({ executable }) =>
      clientName(executable) === 'opencode'
        ? [{ id: 'local/model', default: true }, { id: 'local/other' }]
        : []
  })
  cleanup.push(() => service.close())
  await service.setup('delegation', {
    action: 'save',
    preset: 'quality',
    roles: [
      {
        id: 'lead',
        label: 'Main chat',
        choices: [{ provider: 'opencode', model: 'local/other', effort: '' }]
      }
    ]
  })
  const first = await service.action(p.id, input)
  await service.setup('delegation', { action: 'select', preset: 'balanced' })
  await service.action(p.id, { ...input, id: first.current, last: first.turns[0].id })
  assert.deepEqual(values, [
    ['local/other', undefined],
    ['local/model', 'session']
  ])
})

test('an invalid preset file leaves history readable but blocks model sends', async (t) => {
  const { home, call, chat, input } = await setup(t)
  const sent = await call(input)
  await writeFile(join(home, '.local/state/storybench-next/delegation-presets-v2.json'), '{')
  assert.deepEqual(chat.presetState(), { revision: 'unavailable' })
  assert.equal((await call({ action: 'read' })).current, sent.current)
  await assert.rejects(call(input), /Unreadable delegation/)
})

test('a large lead session compacts once before the first message after a long idle', async (t) => {
  const calls = []
  let sizes = [200000, 32000, 40000, 160000]
  let compactResult = async () => ({ after: 30000 })
  let gate
  const { home, call, input, cleanup } = await setup(t, async (x) => {
    if (x.compact) {
      calls.push(['compact', x.sessionId])
      await gate
      return compactResult()
    }
    calls.push(['turn'])
    x.onSession('session')
    x.onContext(sizes.shift())
    x.onText('Answered')
  })
  let db
  // Close before setup removes the folder. Windows cannot delete an open file.
  cleanup.push(() => db?.close())
  const settle = async () => {
    let state
    for (let i = 0; i < 200; i++) {
      state = await call({ action: 'read' })
      if (!state.live) return state
      await delay(5)
    }
    throw Error('The turn did not finish')
  }
  const age = (minutes) => db.prepare('UPDATE chat_context SET idle=idle-?').run(minutes * 60000)
  const send = async (state) => call({ ...input, id: state.current, last: state.turns.at(-1).id })

  let state = await call(input)
  state = await settle()
  db = new DatabaseSync(join(home, '.local/state/storybench-next', 'chats.sqlite'))
  const context = () => db.prepare('SELECT tokens,idle FROM chat_context').get()
  assert.equal(context().tokens, 200000)
  // Codex waits 20 minutes. Nothing happens before that.
  age(19)
  await send(state)
  state = await settle()
  assert.deepEqual(calls, [['turn'], ['turn']])
  assert.equal(state.turns.at(-1).compaction, undefined)
  assert.equal(context().tokens, 32000)

  // Below the 150k floor, even a long idle sends the message unchanged.
  age(90)
  await send(state)
  state = await settle()
  assert.equal(calls.length, 3)
  assert.equal(context().tokens, 40000)

  db.prepare('UPDATE chat_context SET tokens=?').run(210000)
  age(21)
  let open
  gate = new Promise((resolve) => (open = resolve))
  await send(state)
  const live = await call({ action: 'read' })
  for (let i = 0; i < 100 && !live.live?.compacting; i++) {
    await delay(5)
    Object.assign(live, await call({ action: 'read' }))
  }
  assert.equal(live.live.compacting, true)
  assert.equal(live.live.status, 'Compacting conversation')
  assert.deepEqual(live.turns.at(-1).compaction, {
    idleMinutes: 21,
    before: 210000,
    status: 'running'
  })
  open()
  state = await settle()
  assert.deepEqual(calls.slice(3), [['compact', 'session'], ['turn']])
  assert.deepEqual(state.turns.at(-1).compaction, {
    idleMinutes: 21,
    before: 210000,
    status: 'done',
    after: 30000
  })
  assert.equal(context().tokens, 160000)

  // A failed compaction still sends the message with the full conversation.
  db.prepare('UPDATE chat_context SET tokens=?').run(180000)
  age(25)
  sizes = [181000]
  compactResult = async () => {
    throw Error('offline')
  }
  await send(state)
  state = await settle()
  assert.deepEqual(calls.slice(5), [['compact', 'session'], ['turn']])
  assert.equal(state.turns.at(-1).compaction.status, 'failed')
  assert.equal(state.turns.at(-1).reply, 'Answered')
  // The saved line survives a fresh read of the whole chat.
  const all = await call({ action: 'read', id: state.current })
  assert.equal(all.turns.at(-2).compaction.after, 30000)
})

test('a retrying client retracts only the partial text of its own invocation', async (t) => {
  const { call, input } = await setup(t, async (x) => {
    x.onSession('session')
    x.onText('Partial ')
    x.onDiscard(8)
    x.onText('Final')
    // Never past the start of this invocation.
    x.onDiscard(100)
    x.onText('Final answer')
  })
  await call(input)
  let reply
  for (let i = 0; i < 100 && reply !== 'Final answer'; i++) {
    reply = (await call({ action: 'read' })).turns[0]?.reply
    await delay(20)
  }
  assert.equal(reply, 'Final answer')
})
