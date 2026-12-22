import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chatService } from '../lib/chat.js'
import { costLedger, costTables, priceRun } from '../lib/costs.js'
import { delegationService } from '../lib/delegation.js'
import { fromLiteLLM, fromModelsDev, rateBook } from '../lib/rates.js'
import { start } from '../lib/server.js'
import { Store } from '../lib/store.js'
import { fixtureClient } from './test-platform.js'

// The clocks change inside the reporting test's range in this time zone.
process.env.TZ = 'America/New_York'

const near = (actual, expected) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, actual + ' is not ' + expected)
const million = 1e6
// Below the long-context threshold of the GPT models.
const request100k = 100000
const weekday = Date.UTC(2026, 11, 22, 9)
const lookup = (key) => rateBook({ home: '/nonexistent', read: null }).lookup(key)
const price = (provider, request, rest) =>
  priceRun({ provider, requests: [{ key: 1, at: weekday, ...request }], at: weekday, lookup, ...rest })

async function temporary(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'Storybench costs ')))
  t.after(async () => {
    // Windows cannot remove a folder while its database is still open.
    for (const close of closers.get(t) ?? []) await close()
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  })
  return home
}
const closers = new WeakMap()
const closeFirst = (t, close) => closers.set(t, [...(closers.get(t) ?? []), close])

function ledger(t, home, options = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec(costTables)
  t.after(() => db.close())
  const rates = rateBook({ home, read: null, ...options })
  return { db, costs: costLedger({ history: () => db, root: '/library', rates }) }
}

const output = (id, patch = {}) => ({
  id,
  name: id + '.mp4',
  path: 'Release/Video/' + id + '/' + id + '.mp4',
  kind: 'release',
  mode: 'video',
  sourceId: 'draft-' + id,
  createdAt: new Date().toISOString(),
  ...patch
})
const consumed = (id, patch) =>
  output(id, { consumed: true, consumedAt: new Date().toISOString(), ...patch })

test('Claude cache reads and both write durations have their own price, and reasoning is not added', () => {
  const result = price('claude', {
    model: 'claude-opus-5-6',
    input: million,
    cached: million,
    write: million,
    write1h: million,
    output: million
  })
  near(result.usd, 4 + 0.2 + 5 + 8 + 20)
  assert.equal(result.approximate, false)
  assert.deepEqual(result.lines[0].rates, { input: 4, cached: 0.2, write: 5, write1h: 8, output: 20 })
  // Reasoning is already part of output in saved usage.
  const saved = { input: 0, output: million, reasoning: million / 2, model: 'gpt-6.2-sol' }
  near(priceRun({ provider: 'codex', usage: saved, at: weekday, lookup }).usd, 10)
})

test('long context reprices the whole request above the threshold only', () => {
  const at = price('codex', { model: 'gpt-6.2-sol', input: 2000, cached: 270000, output: 1000 })
  near(at.usd, (2000 * 2 + 270000 * 0.1 + 1000 * 10) / million)
  const over = price('codex', { model: 'gpt-6.2-sol', input: 2001, cached: 270000, output: 1000 })
  near(over.usd, (2001 * 4 + 270000 * 0.2 + 1000 * 15) / million)
  assert.equal(over.lines[0].long, true)
})

test('Ollama doubles its rate on weekdays from 12:00 until 18:00 UTC', () => {
  const model = 'ollama-cloud/deepseek-v4.1-flash:1214'
  const at = (...time) =>
    price('opencode', { model, input: million, output: million, at: Date.UTC(2026, 11, ...time) }).usd
  near(at(22, 11, 59), 0.75)
  near(at(22, 12), 1.5)
  near(at(22, 17, 59), 1.5)
  near(at(22, 18), 0.75)
  // 26 December 2026 is a Saturday.
  near(at(26, 13), 0.75)
})

test('unknown models stay unpriced and priority speed uses its own rate', () => {
  const unknown = price('codex', { model: 'gpt-unlisted', input: 10, output: 10 })
  assert.equal(unknown.usd, null)
  assert.equal(unknown.unpriced, 1)
  near(
    price('codex', { model: 'gpt-6.2-sol', input: request100k, output: 0, speed: 'priority' }).usd,
    0.4
  )
  const odd = price('codex', { model: 'gpt-6.2-sol', input: request100k, output: 0, speed: 'other' })
  near(odd.usd, 0.2)
  assert.equal(odd.approximate, true)
})

test('tokens only in the final total are priced once, and never guessed across models', () => {
  const usage = { input: 300, cachedInput: 100, cacheWrite: 100, output: 50, model: 'claude-opus-5-6' }
  const only = priceRun({ provider: 'claude', usage, at: weekday, lookup })
  near(only.usd, (100 * 4 + 100 * 0.2 + 100 * 8 + 50 * 20) / million)
  assert.equal(only.approximate, true)
  const request = { model: 'claude-opus-5-6', input: 100, cached: 100, write: 100, output: 50 }
  const matched = price('claude', request, { usage })
  near(matched.usd, (100 * 4 + 100 * 0.2 + 100 * 5 + 50 * 20) / million)
  assert.equal(matched.lines.length, 1)
  const mixed = { input: 100, output: 10, models: ['claude-opus-5-6', 'claude-sonnet-5-6'] }
  assert.equal(priceRun({ provider: 'claude', usage: mixed, at: weekday, lookup }).usd, null)
})

test('indexes accept exact, plausible token prices and reject the rest', () => {
  const entry = {
    litellm_provider: 'openai',
    mode: 'chat',
    input_cost_per_token: 0.000002,
    cache_read_input_token_cost: 1e-7,
    output_cost_per_token: 0.00001,
    input_cost_per_token_above_272k_tokens: 0.000004,
    output_cost_per_token_above_272k_tokens: 0.000015
  }
  const models = fromLiteLLM({
    good: entry,
    free: { ...entry, input_cost_per_token: 0 },
    text: { ...entry, output_cost_per_token: '1' },
    huge: { ...entry, output_cost_per_token: 1 },
    image: { ...entry, mode: 'image_generation' },
    reseller: { ...entry, litellm_provider: 'azure' }
  })
  assert.deepEqual(models, {
    'openai/good': {
      input: 2,
      cached: 0.1,
      output: 10,
      long: { above: 272000, input: 4, output: 15 }
    }
  })
  const listed = { host: { models: { 'a/b': { cost: { input: 1, output: 2, cache_read: 0.1 } } } } }
  assert.deepEqual(fromModelsDev(listed, ['host/a/b', 'host/a', 'other/a/b']), {
    'host/a/b': { input: 1, cached: 0.1, output: 2 }
  })
})

test('rates refresh daily, fall back to the second index and survive failures', async (t) => {
  const home = await temporary(t)
  const cost = (input) => ({
    litellm_provider: 'openai',
    mode: 'chat',
    input_cost_per_token: input / million,
    output_cost_per_token: 10 / million
  })
  let now = Date.UTC(2027, 0, 1),
    offline = false
  const reads = []
  const read = async (url) => {
    reads.push(url)
    if (offline) throw Error('offline')
    if (url.includes('litellm')) return { 'gpt-6.2-sol': cost(3), 'deepseek-v4.1-flash:1214': cost(9) }
    return { lab: { models: { new: { cost: { input: 1, output: 2 } } } } }
  }
  const book = rateBook({ home, read, now: () => now })
  const ollama = 'ollama-cloud/deepseek-v4.1-flash:1214'
  assert.equal(book.lookup('openai/gpt-6.2-sol').input, 2)
  await book.refresh(['openai/gpt-6.2-sol', 'lab/new', ollama])
  assert.equal(book.lookup('openai/gpt-6.2-sol').input, 3)
  assert.equal(book.lookup('lab/new').source, 'models.dev')
  assert.equal(book.lookup(ollama).input, 0.15)
  assert.equal(reads.length, 2)
  assert.equal(book.refresh([]), undefined)
  now += 24 * 3600000
  offline = true
  await book.refresh(['openai/gpt-6.2-sol'])
  assert.equal(book.lookup('openai/gpt-6.2-sol').input, 3)
  assert.equal(book.info().asOf, '2027-01-01')
  // A restart keeps the saved rates. A damaged file returns to the bundled copy.
  assert.equal(rateBook({ home, read, now: () => now }).lookup('openai/gpt-6.2-sol').input, 3)
  const file = join(home, '.local/state/storybench-next/rates.json')
  assert.doesNotMatch(await readFile(file, 'utf8'), /Storybench costs/)
  await writeFile(file, '{')
  assert.equal(rateBook({ home, read }).lookup('openai/gpt-6.2-sol').input, 2)
})

test('a new price fills gaps without changing work already priced', async (t) => {
  const home = await temporary(t)
  const cost = {
    litellm_provider: 'openai',
    mode: 'chat',
    input_cost_per_token: 7 / million,
    output_cost_per_token: 7 / million
  }
  const read = async (url) => (url.includes('litellm') ? { 'gpt-6.2-sol': cost, 'gpt-later': cost } : {})
  const { db, costs } = ledger(t, home, { read })
  const run = (model) =>
    costs.measure('codex', { meter: { role: 'lead', project: 'p' }, model }, async (input) => {
      input.onRequest({ key: 1, model, at: Date.now(), input: request100k, output: 0 })
    })
  await run('gpt-6.2-sol')
  assert.equal(costs.settled(), undefined)
  await run('gpt-later')
  await costs.settled()
  await delay(0)
  const rows = db.prepare('SELECT model,usd,unpriced FROM cost_runs ORDER BY model').all()
  assert.deepEqual(
    rows.map((row) => ({ ...row })),
    [
      { model: 'gpt-6.2-sol', usd: 0.2, unpriced: 0 },
      { model: 'gpt-later', usd: 0.7, unpriced: 0 }
    ]
  )
})

test('a run is measured in the same tick, hides its context and keeps partial cost on failure', async (t) => {
  const { db, costs } = ledger(t, await temporary(t))
  let received
  const request = { key: 'a', model: 'gpt-6.2-sol', at: Date.now(), input: request100k, output: 0 }
  const failing = costs.measure(
    'codex',
    { meter: { role: 'bulk', project: 'p', worker: 'w' }, model: 'gpt-6.2-sol' },
    async (input) => {
      received = input
      input.onRequest(request)
      // The same request again replaces its earlier counts.
      input.onRequest({ ...request, output: 100000 })
      throw Error('Provider failed')
    }
  )
  assert.ok(received)
  assert.equal(received.meter, undefined)
  await assert.rejects(failing, /Provider failed/)
  const row = db.prepare('SELECT * FROM cost_runs').get()
  near(row.usd, 1.2)
  assert.equal(row.status, 'failed')
  assert.equal(row.role, 'bulk')
  // A broken ledger never stops the work itself.
  const broken = costLedger({
    history: () => {
      throw Error('database is not open')
    },
    root: '/library',
    rates: rateBook({ home: '/nonexistent', read: null })
  })
  assert.equal(await broken.measure('codex', {}, async () => 'done'), 'done')
})

test('a run keeps its first rate, one ending and what was known at shutdown', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(costTables)
  let input = 2
  const rates = {
    lookup: () => ({ input, output: 1, source: 'test', asOf: '2026-12-22' }),
    pending: () => undefined,
    refresh: () => undefined
  }
  const costs = costLedger({ history: () => db, root: '/library', rates })
  t.mock.timers.enable({ apis: ['Date'], now: weekday })
  const request = (key) => ({ key, model: 'm', at: weekday, input: million, output: 0 })
  const row = () => ({ ...db.prepare('SELECT status,ended,usd FROM cost_runs').get() })
  let late
  await costs.measure('codex', { meter: { role: 'lead' } }, async (run) => {
    run.onRequest(request(1))
    t.mock.timers.tick(6000)
    run.onRequest(request(2))
    assert.equal(row().usd, 4)
    // Newer rates arrive while the agent is still working.
    input = 50
    late = run.onRequest
  })
  const ended = row()
  assert.equal(ended.status, 'completed')
  assert.equal(ended.usd, 4)
  t.mock.timers.tick(60000)
  late(request(3))
  assert.deepEqual(row(), ended)
  db.exec('DELETE FROM cost_runs')
  let release
  const open = costs.measure('codex', { meter: { role: 'learning' } }, (run) => {
    run.onRequest(request(1))
    return new Promise((resolve) => (release = resolve))
  })
  costs.stop()
  const stopped = row()
  assert.equal(stopped.status, 'stopped')
  assert.equal(stopped.usd, 50)
  release()
  await open
  assert.deepEqual(row(), stopped)
})

test('work without a price is named, starts the clock and is never shown as free', async (t) => {
  const { db, costs } = ledger(t, await temporary(t))
  const spend = (...models) =>
    costs.measure('claude', { meter: { role: 'lead', project: 'p' } }, async (run) => {
      for (const model of models)
        run.onRequest({ key: model, model, at: Date.now(), input: million, output: 0 })
    })
  await spend('claude-new')
  db.prepare('UPDATE cost_runs SET started=started-?').run(5 * 86400000)
  costs.syncOutputs([{ id: 'p', files: [consumed('one')] }])
  assert.equal(costs.report().headline.usd, 0)
  assert.equal(costs.report().headline.perDeliverable, null)
  await spend('claude-opus-5-6', 'claude-new')
  const { headline, coverage, series, weeks, roles } = costs.report()
  assert.ok(series.length >= 5)
  assert.equal(headline.gaps, 2)
  near(headline.perDeliverable, 4)
  assert.deepEqual(coverage.models, ['claude-new'])
  assert.equal(weeks.at(-1).gaps > 0, true)
  assert.equal(roles.find((row) => row.priced).gaps, 1)
})

test('a consumed release is remembered before its file is deleted', async (t) => {
  const home = await temporary(t)
  const { url, store, server } = await start(join(home, 'Library'), 0, {
    home,
    env: { HOME: home, PATH: home },
    runAgent: async () => {}
  })
  closeFirst(t, () => {
    server.closeAllConnections()
    return new Promise((resolve) => server.close(resolve))
  })
  const post = async (route, data) => {
    const response = await fetch(url + '/api/' + route, {
      method: 'POST',
      headers: { 'X-Storybench': '1', Origin: url },
      body: JSON.stringify(data)
    })
    assert.equal(response.status, 200, await response.clone().text())
    return response.json()
  }
  const { id } = await store.create({ name: 'Used', template: 'blank' })
  const added = await fetch(url + '/api/add/' + id + '?kind=release&name=used.mp4&mode=video', {
    method: 'POST',
    headers: { 'X-Storybench': '1', Origin: url },
    body: 'video'
  })
  assert.equal(added.status, 200, await added.clone().text())
  const project = await store.get(id)
  const file = project.files.find((item) => item.kind === 'release')
  await post('deliverable/' + id, {
    fileId: file.id,
    revision: project.revision,
    patch: { consumed: true }
  })
  const db = new DatabaseSync(join(home, '.local/state/storybench-next/chats.sqlite'))
  closeFirst(t, () => db.close())
  const saved = () => {
    try {
      return db.prepare('SELECT count(*) n FROM cost_outputs WHERE consumed IS NOT NULL').get().n
    } catch {
      return 0
    }
  }
  for (let i = 0; i < 100 && !saved(); i++) await delay(10)
  assert.equal(saved(), 1)
  await rm(join(store.root, project.folder, file.path))
  assert.equal((await store.get(id)).files.length, project.files.length - 1)
  const { headline } = await post('costs', { range: 0 })
  assert.equal(headline, null)
  assert.equal(saved(), 1)
})

test('all spending counts against consumed deliverables of any type', async (t) => {
  const { costs } = ledger(t, await temporary(t))
  const spend = (project, input) =>
    costs.measure('claude', { meter: { role: 'lead', project } }, async (run) =>
      run.onRequest({ key: 1, model: 'claude-sonnet-5-6', at: Date.now(), input, output: 0 })
    )
  assert.equal(costs.report().headline, null)
  await spend('finished', 5 * million)
  await spend('abandoned', million)
  assert.equal(costs.report().headline.perDeliverable, null)
  const project = {
    id: 'finished',
    files: [
      consumed('long'),
      consumed('brief', { format: 'short', missing: true }),
      consumed('old', { consumedAt: '2020-01-01' }),
      output('waiting'),
      output('dropped', { retired: true }),
      output('gone', { missing: true }),
      { ...output('long-thumb'), name: 'thumb.png', path: 'Release/Video/long/thumb.png' },
      { ...consumed('deck'), mode: 'slides', name: 'deck.zip', path: 'Release/Slides/deck.zip' }
    ]
  }
  costs.syncOutputs([project])
  const { headline, staged, series } = costs.report()
  near(headline.usd, 12)
  assert.deepEqual(headline.types, { video: 1, short: 1, deck: 1 })
  near(headline.perDeliverable, 4)
  assert.equal(staged, 1)
  assert.equal(series.length, 1)
  // Moving a release back to staged takes it out again.
  costs.syncOutputs([{ ...project, files: [output('long'), consumed('brief')] }])
  assert.equal(costs.report().headline.consumed, 2 + 1 - 1)
  // Work in a retired production or Short is no longer waiting.
  assert.equal(costs.report().staged, 1)
  for (const patch of [{ retired: true }, { production: { retired: true } }]) {
    costs.syncOutputs([{ ...project, files: [output('long'), consumed('brief')], ...patch }])
    assert.equal(costs.report().staged, 0)
    assert.equal(costs.report().headline.consumed, 2)
  }
  // Deleting the project changes what waits now, never the past weeks.
  const stagedBefore = costs.report().weeks.reduce((sum, week) => sum + week.staged, 0)
  assert.ok(stagedBefore > 2)
  costs.syncOutputs([])
  assert.equal(costs.report().staged, 0)
  assert.equal(costs.report().headline.consumed, 2)
  assert.equal(
    costs.report().weeks.reduce((sum, week) => sum + week.staged, 0),
    stagedBefore
  )
})

test('the window drops spending and deliverables after 30 days and keeps gaps empty', async (t) => {
  const { db, costs } = ledger(t, await temporary(t))
  const day = (offset) => new Date(2026, 9, 20 + offset, 12).getTime()
  const add = db.prepare(
    `INSERT INTO cost_runs(id,library,project,role,provider,model,effort,started,status,approximate,unpriced,usd,lines)
     VALUES(?,'/library','p','lead','codex','gpt-6.2-sol','',?,'completed',0,0,?,'[]')`
  )
  add.run('a', day(0), 10)
  add.run('b', day(40), 6)
  const done = db.prepare("INSERT INTO cost_outputs VALUES('/library','p',?,'video',?,?)")
  done.run('one', day(1), day(1))
  done.run('two', day(41), day(41))
  assert.notEqual(new Date(day(0)).getTimezoneOffset(), new Date(day(41)).getTimezoneOffset())
  const { series, weeks } = costs.report({ now: day(41) })
  assert.equal(series.length, 42)
  assert.equal(new Set(series.map((point) => point.day)).size, 42)
  assert.equal(series[0].perDeliverable, null)
  assert.equal(series[1].perDeliverable, 10)
  assert.equal(series[29].usd, 10)
  assert.equal(series[30].usd, 0)
  assert.equal(series[31].perDeliverable, null)
  assert.equal(series[41].perDeliverable, 6)
  assert.equal(
    weeks.reduce((sum, week) => sum + week.usd, 0),
    16
  )
  assert.ok(weeks.every((week) => new Date(week.start + 'T12:00').getDay() === 1))
  const recent = costs.report({ range: 5, now: day(41) })
  assert.equal(recent.series.length, 5)
  assert.equal(recent.roles[0].runs, 1)
  assert.equal(recent.headline.usd, 6)
})

test('saved turns are imported once, with gaps kept visible', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE chats(id,library,project,provider,updated);
    CREATE TABLE turns(id,chat,model,effort,error);
    CREATE TABLE turn_usage(turn,usage,started);
    CREATE TABLE work_reports(turn,workers);
    CREATE TABLE turn_presets(turn,preset);`)
  db.exec(costTables)
  const usage = { input: million, output: 0, model: 'gpt-6.2-sol' }
  const chat = db.prepare('INSERT INTO chats VALUES(?,?,?,?,?)')
  chat.run('c1', '/library', 'p', 'codex', weekday)
  chat.run('c2', '/library', 'p', 'external', weekday)
  chat.run('c3', '/other', 'p', 'codex', weekday)
  const turn = db.prepare('INSERT INTO turns VALUES(?,?,?,?,?)')
  for (const [id, chatId] of [
    ['t1', 'c1'],
    ['t2', 'c1'],
    ['t3', 'c2'],
    ['t4', 'c3']
  ])
    turn.run(id, chatId, 'gpt-6.2-sol', '', null)
  const save = db.prepare('INSERT INTO turn_usage VALUES(?,?,?)')
  save.run('t1', JSON.stringify(usage), weekday)
  save.run('t2', 'damaged', weekday)
  save.run('t4', JSON.stringify(usage), weekday)
  // Damaged counts for the lead do not hide its worker.
  db.prepare('INSERT INTO work_reports VALUES(?,?)').run(
    't2',
    JSON.stringify([{ provider: 'codex', role: 'bulk', workerId: 'w0', status: 'Completed', usage }])
  )
  const job = { provider: 'codex', role: 'bulk', model: 'gpt-6.2-sol', status: 'Completed' }
  db.prepare('INSERT INTO work_reports VALUES(?,?)').run(
    't3',
    JSON.stringify([
      { ...job, workerId: 'w1', started: true, usage },
      { ...job, workerId: 'w2', started: true, status: 'Failed' },
      { ...job, workerId: 'w3', started: false, status: 'Stopped' }
    ])
  )
  const rates = rateBook({ home: '/nonexistent', read: null })
  const costs = costLedger({ history: () => db, root: '/library', rates })
  costs.open(db)
  costs.open(db)
  assert.equal(db.prepare('SELECT count(*) n FROM cost_runs').get().n, 7)
  const { coverage, headline } = costs.report({ now: weekday })
  near(headline.usd, 6)
  assert.deepEqual(coverage, {
    runs: 5,
    uncounted: 2,
    unpriced: 0,
    external: 1,
    approximate: 3,
    models: []
  })
  assert.equal(db.prepare('SELECT count(*) n FROM turns').get().n, 4)
})

test('leads, workers and compaction are recorded and outlive their chat', async (t) => {
  const home = await temporary(t)
  const store = new Store(join(home, 'Library'))
  const project = await store.create({ name: 'Costs', template: 'blank' })
  await fixtureClient(home, 'codex')
  const model = 'gpt-6.2-sol'
  const usage = { input: million, cachedInput: 0, output: 0, total: million, model, complete: true }
  let chat, projectId
  chat = chatService(store, {
    home,
    env: { PATH: home, HOME: home },
    listModels: async () => [{ id: model, name: 'Sol', default: true, efforts: [] }],
    runAgent: async (run) => {
      assert.equal(run.meter, undefined)
      run.onUsage?.(usage)
      if (run.compact) return { after: 10 }
      run.onSession?.('session')
      if (run.env.STORYBENCH_WORKER !== '1' && run.prompt.endsWith('Delegate')) {
        const call = (name, args) =>
          chat.dispatch({
            root: store.root,
            session: '00000000-0000-4000-8000-000000000001',
            token: run.mcp.env.STORYBENCH_TURN,
            name,
            args: { projectId, ...args }
          })
        const job = await call('delegate_task', { role: 'design', task: 'Private assignment' })
        await call('agent_status', { workerId: job.workerId, waitSeconds: 5 })
      }
      run.onContext?.(200000)
      run.onText('Private reply')
    }
  })
  closeFirst(t, () => chat.close())
  projectId = project.id
  chat.connect(4716)
  await chat.setup('delegation', {
    action: 'save',
    preset: 'balanced',
    roles: ['lead', 'design'].map((id) => ({
      id,
      label: id,
      choices: [{ provider: 'codex', model, effort: '' }]
    }))
  })
  const call = (data) => chat.action(project.id, data)
  const surface = { mode: 'video', page: 'story' }
  const settled = async (id) => {
    for (let i = 0; i < 200; i++) {
      const state = await call({ action: 'read', id })
      if (!state.live) return state
      await delay(10)
    }
    throw Error('The turn did not finish.')
  }
  const started = await call({ action: 'send', surface, text: 'Delegate' })
  const id = started.current
  const state = await settled(id)
  const file = join(home, '.local/state/storybench-next/chats.sqlite')
  const db = new DatabaseSync(file)
  closeFirst(t, () => db.close())
  // Leave the session idle long enough to compact before the next message.
  db.prepare('UPDATE chat_context SET idle=?').run(Date.now() - 3600000)
  await call({ action: 'send', surface, id, last: state.turns.at(-1).id, text: 'Continue' })
  await settled(id)
  const count = () =>
    Object.fromEntries(
      db
        .prepare('SELECT role,count(*) n FROM cost_runs GROUP BY role')
        .all()
        .map((row) => [row.role, row.n])
    )
  const runs = count()
  assert.equal(runs.design, 1)
  assert.equal(runs.compaction, 1)
  assert.ok(runs.lead >= 2)
  const before = await chat.costs()
  near(before.headline.usd, (runs.lead + 2) * 2)
  await call({ action: 'delete', id })
  chat.purgeProjects([project.id])
  assert.deepEqual(count(), runs)
  assert.equal((await chat.costs()).headline.usd, before.headline.usd)
  assert.doesNotMatch(
    JSON.stringify(db.prepare('SELECT * FROM cost_runs').all()),
    /Private|Continue|Delegate|"session"/
  )
  await assert.rejects(chat.costs({ range: 7 }), /listed range/)
})

test('routing changes are recorded only when the active choices change', async (t) => {
  const home = await temporary(t)
  await mkdir(join(home, '.local/state/storybench-next'), { recursive: true })
  const events = []
  const service = delegationService({
    home,
    discover: () => [],
    inspect: async () => ({ models: [] }),
    onChange: (event) => events.push(event)
  })
  await service.action({ action: 'read' })
  await service.action({ action: 'select', preset: 'balanced' })
  // Rows without choices are the recommendations already in use.
  const defaults = [{ id: 'design', label: 'Creative design' }]
  await service.action({ action: 'save', preset: 'balanced', roles: defaults })
  await service.action({ action: 'reset', preset: 'balanced' })
  assert.equal(events.length, 0)
  await service.action({ action: 'select', preset: 'eco' })
  const roles = [{ id: 'design', label: 'Creative design', choices: [] }]
  await service.action({ action: 'save', preset: 'eco', roles })
  await service.action({ action: 'save', preset: 'eco', roles })
  await service.action({ action: 'reset', preset: 'eco' })
  assert.deepEqual(
    events.map(({ action, preset }) => action + ' ' + preset),
    ['select eco', 'save eco', 'reset eco']
  )
  const { costs } = ledger(t, home)
  costs.routing(events[0])
  await costs.measure('codex', { meter: { role: 'lead' } }, async (run) =>
    run.onRequest({ key: 1, model: 'gpt-6.2-sol', at: Date.now(), input: 1, output: 0 })
  )
  assert.equal(costs.report().routing[0].preset, 'eco')
})
