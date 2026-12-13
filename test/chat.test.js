import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { Store } from '../lib/store.js'
import { chatService } from '../lib/chat.js'
import { start } from '../lib/server.js'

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
  const script = join(home, 'codex')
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
  t.after(async () => {
    chat.close()
    await rm(home, { recursive: true, force: true })
  })
  const input = {
    action: 'send',
    surface: { mode: 'video', page: 'story' },
    provider: 'codex',
    text: 'Question'
  }
  return { home, root, store, p, other, options, call, chat, input, script }
}

test('live model catalog, refreshed choices, guarded updater and rejection of stale or unrelated input', async (t) => {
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
  await assert.rejects(call({ ...input, surface: { ...input.surface, files: ['unknown'] } }), /missing/)
})
test('history survives restart, pages, resumes with new choices, and can be deleted independently of the project', async (t) => {
  const { store, p, other, call, chat, input, options } = await setup(t)
  let id, last
  for (let i = 0; i < 42; i++) {
    const sent = await call({ ...input, text: 'Question ' + i, id, last })
    id = sent.current
    last = sent.turns.at(-1).id
  }
  const restarted = chatService(store, options)
  t.after(() => restarted.close())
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
test('approvals are single-use, cancel clears pending requests, chat never accepts a foreign origin', async (t) => {
  const { root, options, p, call, input } = await setup(t, async (x) => {
    x.onText('Starting')
    x.onText((await x.approve({ title: 'Write?', detail: 'demo' })) ? ' Granted' : ' Declined')
    await x.approve({ title: 'Again?', detail: 'demo2' })
  })
  const first = await call(input)
  const reply = { action: 'approve', turn: first.live.id, request: first.live.approval.id, allow: true }
  await assert.rejects(call(input), /running/)
  await assert.rejects(call({ action: 'delete', id: first.current }), /Stop/)
  await assert.rejects(call({ ...reply, turn: 'stale' }), /ended/)
  await call(reply)
  await assert.rejects(call(reply), /expired/)
  const progress = await call({ action: 'read', since: first.key })
  assert.equal(progress.delta.reply, 'Starting Granted')
  assert.equal(progress.turns, undefined)
  await call({ action: 'stop', turn: first.live.id })
  await delay(5)
  assert.equal((await call({ action: 'read' })).turns[0].error, 'Stopped')
  const { url, server } = await start(root, 0, options)
  t.after(() => server.close())
  const response = await fetch(url + '/api/chat/' + p.id, {
    method: 'POST',
    headers: { 'X-Storybench': '1' },
    body: JSON.stringify(input)
  })
  assert.equal(response.status, 403)
})
