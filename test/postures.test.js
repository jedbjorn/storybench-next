import test from 'node:test'
import assert from 'node:assert/strict'
import {
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { z } from 'zod'
import { createMcp } from '../lib/mcp.js'
import {
  changePosture,
  observationShape,
  postureContext,
  readPostures,
  recordObservation
} from '../lib/postures.js'
import { Store } from '../lib/store.js'
import { directoryLink } from './test-platform.js'

const opening = {
  topic: 'Opening',
  decision: 'Lead with the finished map.',
  rationale: 'Show the goal.',
  source: 'Creator review'
}

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'storybench-postures-')))
  const store = new Store(root)
  const sessions = []
  t.after(async () => {
    for (const { client, server } of sessions) {
      await client.close()
      await server.close()
    }
    store.close()
    await rm(root, { force: true, recursive: true })
  })
  const { id } = await store.create({ name: 'Atlas', template: 'walkthrough' })
  const folder = store.projectFolder(id)
  return {
    connect: (bound) => connect(root, sessions, bound),
    store,
    id,
    folder,
    read: (options) => readPostures(folder, id, options),
    change: (data) => changePosture(folder, id, data)
  }
}

async function connect(root, sessions, bound) {
  const server = createMcp(root, bound)
  const client = new Client({ name: 'postures-fixture', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  await client.connect(b)
  sessions.push({ client, server })
  async function call(name, args) {
    const result = await client.callTool({ name, arguments: args })
    if (result.isError) throw Error(result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  return {
    properties: async (name) =>
      (await client.listTools()).tools.find((item) => item.name === name).inputSchema.properties,
    overview: (search) => call('workspace_overview', { search }),
    record: (projectId, input) => call('record_posture', { projectId, ...input }),
    recall: (projectId, options) => call('project_context', { projectId, scope: 'postures', ...options })
  }
}

test('agent schemas leave headroom while accepting creative decisions at the true limits', async (t) => {
  const { connect, id, store } = await fixture(t)
  const { properties, record } = await connect(id)
  const schema = await properties('record_posture')
  const learned = z.toJSONSchema(z.strictObject(observationShape)).properties
  for (const fields of [schema, learned]) {
    assert.equal(fields.topic.maxLength, 57)
    assert.equal(fields.decision.maxLength, 450)
  }
  assert.equal(schema.rationale.maxLength, 450)
  assert.equal(schema.source.maxLength, 162)
  const decision = 'd'.repeat(500)
  const explicit = { topic: 't'.repeat(64), decision, rationale: decision, source: 's'.repeat(180) }
  assert.equal((await record(id, explicit)).result, 'recorded')
  await assert.rejects(record(id, { ...explicit, decision: decision + 'x' }))
  const observation = {
    projectId: id,
    topic: 'Tone',
    trigger: 'reasoned_reaction',
    decision: 'v'.repeat(500)
  }
  assert.equal(recordObservation(store, observation, () => {}).result, 'recorded')
  for (const invalid of [
    { decision: decision + '!' },
    { decision: 'first\nsecond' },
    { trigger: 'routine_edit' },
    { trigger: undefined },
    { scope: 'output' },
    { source: 'Creator' },
    { evidence: 'private' }
  ]) {
    let captured = false
    assert.throws(() =>
      recordObservation(store, { ...observation, ...invalid }, () => (captured = true))
    )
    assert.equal(captured, false)
  }
})

test('learning captures privately before commit, respects retirements and pins creator edits', async (t) => {
  const { id, store, read, change, folder } = await fixture(t)
  const input = {
    projectId: id,
    topic: 'Opening',
    decision: opening.decision,
    trigger: 'repeated_correction'
  }
  assert.throws(
    () =>
      recordObservation(store, input, () => {
        throw Error('Turn closed')
      }),
    /Turn closed/
  )
  assert.equal(read().revision, 0)
  let captured
  const result = recordObservation(store, input, (projectId, observationId) => {
    assert.equal(projectId, id)
    assert.equal(read().revision, 0)
    captured = observationId
  })
  assert.deepEqual(result, { result: 'recorded' })
  const pref = read().items[0]
  assert.equal(pref.id, captured)
  assert.equal(pref.source, 'Learned')
  assert.equal(pref.learned, true)
  assert.equal(pref.scope, 'production')
  assert.equal(postureContext(folder, id).recent[0].learned, true)
  assert.doesNotMatch(JSON.stringify(read({ history: true })), /learning|trigger|repeated_correction/)
  const duplicate = { ...input, topic: 'Hook', decision: 'LEAD   with the finished map!' }
  assert.equal(recordObservation(store, duplicate, assert.fail).result, 'dedup')
  change({ revision: 1, action: 'retire', id: captured })
  assert.equal(recordObservation(store, duplicate, assert.fail).result, 'dedup')
  assert.equal(postureContext(folder, id), undefined)
  const restored = change({ revision: 2, action: 'restore', id: captured }).items[0]
  assert.equal(restored.learned, undefined)
  assert.equal(restored.source, 'Creator')
  recordObservation(store, { ...input, topic: 'Voice', decision: 'Whisper.' }, () => {})
  const edited = change({ revision: 4, action: 'edit', id: read().items[0].id, decision: 'Speak up.' })
  assert.equal(edited.items[0].source, 'Creator')
  assert.equal(edited.items[0].learned, undefined)
  assert.throws(() => change({ revision: 5, action: 'add', ...opening, learned: true }))
})

test('explicit direction takes priority and only the current output can see its own exceptions', async (t) => {
  const { id, folder, store, connect, change, read } = await fixture(t)
  const { id: sibling } = await store.createOutput(id, { name: 'Preview' })
  const other = store.projectFolder(sibling)
  const { record, recall } = await connect()
  const input = {
    projectId: id,
    topic: 'Hook',
    decision: 'Open on a result.',
    trigger: 'deliberate_rejection'
  }
  change({ action: 'add', revision: 0, ...opening, scope: 'output' })
  assert.equal(recordObservation(store, input, assert.fail).result, 'skipped')
  assert.equal(recordObservation(store, { ...input, projectId: sibling }, () => {}).result, 'recorded')
  assert.equal((await recall(sibling)).items[0].learned, true)
  assert.equal((await recall(sibling)).total, 1)
  assert.ok(!JSON.stringify(postureContext(other, sibling)).includes(opening.decision))
  for (const revision of [2, 3, 4])
    change({ action: 'add', revision, topic: 'Light', decision: 'Cue ' + revision })
  const recent = postureContext(folder, id).recent
  assert.equal(recent.length, 5)
  assert.equal(recent[3].learned, true)
  assert.equal(recent[4].decision, opening.decision)
  assert.equal(
    (await record(sibling, { topic: 'Opening', decision: input.decision })).result,
    'recorded'
  )
  assert.ok(read().items.every((item) => !item.learned))
  assert.equal((await recall(sibling, { topic: 'Hook' })).items[0].source, 'Lead chat')
  assert.equal(
    recordObservation(
      store,
      { ...input, projectId: sibling, decision: 'Use natural light for openings.' },
      () => {}
    ).result,
    'recorded'
  )
  change({ action: 'add', revision: 7, topic: 'Opening', decision: 'Use one title card.' })
  assert.ok(
    read().items.some((item) => item.learned && item.decision === 'Use natural light for openings.')
  )
})

test('creator changes preserve provenance and restore a decision independently of other choices in the same topic', async (t) => {
  const { read, change, folder, id } = await fixture(t)
  assert.deepEqual(read(), { revision: 0, items: [] })
  assert.equal(postureContext(folder, id), undefined)
  assert.throws(() => change({ action: 'add', revision: 0, ...opening, decision: ' ' }))
  assert.throws(() => change({ action: 'add', revision: 0, ...opening, outputId: id }))
  const first = change({ action: 'add', revision: 0, ...opening }).items[0]
  assert.throws(() => change({ action: 'add', revision: 0, ...opening }), { status: 409 })
  assert.throws(() => change({ action: 'add', revision: 1, ...opening }), /already active/)
  const second = change({ action: 'add', revision: 1, topic: 'Opening', decision: 'Use natural light.' })
    .items[0]
  assert.throws(() => change({ action: 'edit', revision: 2, id: first.id, scope: 'output' }), /scope/)
  const edited = change({
    action: 'edit',
    revision: 2,
    id: first.id,
    topic: 'Lead line',
    decision: 'Ask a question.'
  })
  assert.equal(edited.items[0].source, opening.source)
  assert.ok(!JSON.stringify(edited).includes(opening.decision))
  const restored = change({ action: 'restore', revision: 3, id: first.id })
  assert.equal(restored.items.length, 2)
  assert.equal(restored.items[0].decision, opening.decision)
  assert.equal(restored.items[1].id, second.id)
  assert.equal(restored.items[0].lineage, undefined)
  const history = read({ history: true, topic: 'lead line' }).items
  assert.deepEqual(
    history.map(({ status }) => status),
    ['active', 'superseded', 'superseded']
  )
  assert.ok(history.every((item) => item.lineage === first.id))
  assert.equal(history[0].restoredFrom, first.id)
  assert.equal(read({ topic: 'LEAD LINE' }).items.length, 0)
  assert.equal(change({ action: 'retire', revision: 4, id: second.id }).items.length, 1)
  assert.equal(read({ history: true }).items.find((item) => item.id === second.id).status, 'retired')
  assert.throws(() => change({ action: 'edit', revision: 5, id: second.id, decision: 'Gone' }), {
    status: 409
  })
  assert.equal(change({ action: 'restore', revision: 5, id: second.id }).items.length, 2)
})

test('receipts support semantic deduplication, coexistence, refinement and supersession with one lead tool', async (t) => {
  const { connect, id, read } = await fixture(t)
  const { record, recall } = await connect(id)
  assert.deepEqual(await record(id, opening), { result: 'recorded' })
  assert.deepEqual(
    await record(id, { ...opening, topic: 'opening', decision: 'Lead   with the finished map.' }),
    { result: 'dedup' }
  )
  const same = await record(id, { topic: 'Hook', decision: 'Start on the completed atlas.' })
  assert.equal(same.candidates[0].decision, opening.decision)
  assert.equal(read().revision, 1)
  await assert.rejects(record(id, { receipt: same.receipt, resolve: 'supersede 2' }), /candidate/)
  await assert.rejects(record(id, { receipt: same.receipt, resolve: 'supersede 1', ...opening }), /only/)
  assert.deepEqual(await record(id, { receipt: same.receipt, resolve: 'dedup 1' }), { result: 'dedup' })
  await assert.rejects(record(id, { receipt: same.receipt, resolve: 'supersede 1' }), /Unknown receipt/)
  assert.equal(read().revision, 1)
  const independent = await record(id, { topic: 'Opening', decision: 'No narration.' })
  await record(id, { receipt: independent.receipt, resolve: 'coexist' })
  const precise = await record(id, {
    topic: 'Opening',
    decision: 'Lead with the finished map for two seconds.'
  })
  assert.equal(precise.candidates[0].decision, opening.decision)
  await record(id, { receipt: precise.receipt, resolve: 'refine 1' })
  assert.equal(read().items[0].rationale, opening.rationale)
  const reversal = await record(id, { topic: 'Opening', decision: 'Hold the map back until the end.' })
  assert.ok(!JSON.stringify(reversal).includes(opening.decision))
  await record(id, { receipt: reversal.receipt, resolve: 'supersede 1' })
  const current = await recall(id)
  assert.equal(current.total, 2)
  assert.equal(current.items[0].rationale, '')
  assert.ok(current.items.every((item) => item.status === 'active'))
  assert.ok(!JSON.stringify(current).includes(opening.decision))
  const history = await recall(id, { includeHistory: true, topic: 'opening' })
  assert.equal(history.total, 4)
  assert.equal(history.items[0].lineage, history.items.at(-1).lineage)
  assert.equal(history.items.at(-1).source, opening.source)
})

test('output exceptions stay local in recall, receipts, chat summaries and history', async (t) => {
  const { connect, store, id, read, change } = await fixture(t)
  const { id: sibling } = await store.createOutput(id, { name: 'Teaser' })
  const { id: other } = await store.create({ name: 'Unrelated', template: 'walkthrough' })
  const { overview, record, recall } = await connect()
  await store.renameProduction(id, { previous: 'Atlas', name: 'Field Notes' })
  const results = await overview('field')
  assert.deepEqual(results.items.map((row) => row.name).sort(), ['Atlas', 'Teaser'])
  assert.ok(results.items.every((row) => row.productionName === 'Field Notes'))
  assert.equal((await recall(sibling, { scope: 'summary' })).productionName, 'Field Notes')
  await record(sibling, opening)
  assert.equal(read().items[0].decision, opening.decision)
  const exception = { topic: opening.topic, decision: 'Tease the hidden island.', scope: 'output' }
  assert.equal((await record(sibling, exception)).result, 'recorded')
  assert.equal((await record(id, { ...exception, decision: 'Explain the scale.' })).result, 'recorded')
  const own = await recall(sibling, { includeHistory: true })
  assert.equal(own.total, 2)
  assert.equal(own.items[0].decision, exception.decision)
  assert.equal((await recall(other)).total, 0)
  const summary = await recall(id, { scope: 'summary' })
  assert.equal(summary.creativeDirection.recent[1].rationale, undefined)
  assert.deepEqual(summary.creativeDirection.topics, [{ topic: 'Opening', count: 2, output: 1 }])
  for (const data of [summary, read({ history: true }), await recall(id, { includeHistory: true })])
    assert.ok(!JSON.stringify(data).includes(exception.decision))
  assert.throws(() => change({ action: 'retire', revision: read().revision, id: own.items[0].id }), {
    status: 404
  })
  const pending = await record(id, { ...exception, decision: 'Explain the grid.' })
  assert.equal(pending.candidates.length, 1)
  assert.equal(pending.candidates[0].decision, 'Explain the scale.')
  const resolve = { receipt: pending.receipt, resolve: 'supersede 1' }
  await assert.rejects(record(sibling, resolve), /Unknown receipt/)
  const bound = await connect(id)
  await assert.rejects(bound.record(id, resolve), /Unknown receipt/)
  await assert.rejects(bound.record(sibling, opening), /bound/)
  change({
    action: 'add',
    revision: read().revision,
    topic: 'Voice',
    decision: 'Address viewers directly.'
  })
  await assert.rejects(record(id, resolve), /changed.*Record the original proposal again/)
  assert.ok(read().items.some((item) => item.decision === 'Explain the scale.'))
})

test('a pending production choice can become an output exception after checking local candidates', async (t) => {
  const { connect, store, id, read } = await fixture(t)
  const { id: sibling } = await store.createOutput(id, { name: 'Trailer' })
  const { record, recall } = await connect()
  await record(id, opening)
  async function local(decision) {
    const shared = await record(sibling, { topic: 'Opening', decision })
    assert.equal(shared.scope, 'production')
    assert.match(shared.next, /"exception"/)
    return record(sibling, { receipt: shared.receipt, resolve: 'exception' })
  }
  const decision = 'Start on the boats.'
  assert.deepEqual(await local(decision), { result: 'exception' })
  assert.equal((await recall(sibling)).items[0].scope, 'output')
  assert.deepEqual(await local(decision), { result: 'dedup' })
  assert.equal(read().revision, 2)
  const pending = await local('Open with the ferry.')
  assert.equal(pending.scope, 'output')
  assert.deepEqual(
    pending.candidates.map((item) => item.decision),
    [decision]
  )
  await assert.rejects(record(sibling, { receipt: pending.receipt, resolve: 'exception' }), /candidate/)
  await record(sibling, { receipt: pending.receipt, resolve: 'supersede 1' })
  assert.equal((await recall(sibling)).items[0].decision, 'Open with the ferry.')
  assert.equal(read({ history: true }).items.length, 1)
  assert.equal(read().items[0].decision, opening.decision)
})

test('candidate search ignores shared filler words but keeps short terms and editorial variants', async (t) => {
  const { connect, id } = await fixture(t)
  const { record } = await connect(id)
  await record(id, { topic: 'Voiceover', decision: 'Use a narrator with each video.' })
  const independent = await record(id, {
    topic: 'Artwork',
    decision: 'Use an AI sketch with each video.'
  })
  assert.equal(independent.result, 'recorded')
  const vo = await record(id, { topic: 'VO', decision: 'Prefer natural sound.' })
  assert.deepEqual(
    vo.candidates.map((item) => item.topic),
    ['Voiceover']
  )
  const ai = await record(id, { topic: 'Illustration', decision: 'Avoid AI images.' })
  assert.deepEqual(
    ai.candidates.map((item) => item.topic),
    ['Artwork']
  )
})

test('eager shared decisions bring along older local exceptions and flag overflow for topic recall', async (t) => {
  const { connect, id, folder, store, change } = await fixture(t)
  const { id: other } = await store.createOutput(id, { name: 'Teaser' })
  change({ action: 'add', revision: 0, topic: 'Voice', scope: 'output', decision: 'Use a whisper.' })
  for (let i = 1; i <= 4; i++)
    change({
      action: 'add',
      revision: i,
      topic: i % 2 ? 'Hook' : 'opening',
      scope: 'output',
      decision: 'Local ' + i
    })
  change({ action: 'add', revision: 5, topic: 'Music', decision: 'Solo piano.' })
  change({ action: 'add', revision: 6, topic: 'Voice', decision: 'Project clearly.' })
  change({ action: 'add', revision: 7, ...opening })
  const context = postureContext(folder, id)
  assert.equal(context.recent.length, 6)
  assert.ok(context.recent.some((row) => row.decision === 'Use a whisper.'))
  assert.ok(context.recent.some((row) => row.decision === 'Local 4'))
  assert.equal(context.topics[0].moreExceptions, 2)
  assert.equal(context.topics[0].output, 4)
  const { recall } = await connect()
  assert.equal((await recall(id, { topic: 'Opening' })).total, 5)
  const sibling = postureContext(store.projectFolder(other), other)
  assert.equal(sibling.recent.length, 3)
  assert.equal(sibling.topics[0].output, undefined)
})

test('chat signals missing or unreadable production history while explicit reads and writes fail', async (t) => {
  const { store, id, folder, read, change } = await fixture(t)
  const { id: child } = await store.createOutput(id, { name: 'Excerpt' })
  const output = store.projectFolder(child)
  const proposal = { action: 'add', revision: 0, ...opening }
  change(proposal)
  const index = join(folder, '.storybench-postures', 'index.json')
  await writeFile(index, 'invalid')
  assert.deepEqual(postureContext(folder, id), { unavailable: true })
  assert.throws(() => read())
  assert.throws(() => change(proposal))
  assert.equal(await readFile(index, 'utf8'), 'invalid')
  await rename(join(folder, '.storybench.json'), join(folder, 'offline.json'))
  assert.deepEqual(postureContext(output, child), { unavailable: true })
  assert.throws(() => readPostures(output, child), { status: 404 })
  assert.throws(() => changePosture(output, child, proposal), { status: 404 })
  await assert.rejects(readFile(join(output, '.storybench-postures', 'index.json')), { code: 'ENOENT' })
})

test('recent active choices are eager and older ones discoverable by topic, with paginated recall', async (t) => {
  const { connect, id, folder, change } = await fixture(t)
  change({ action: 'add', revision: 0, ...opening })
  for (let i = 1; i <= 5; i++)
    change({ action: 'add', revision: i, topic: 'Music', decision: 'Cue ' + i })
  const context = postureContext(folder, id)
  assert.deepEqual(
    context.recent.map((item) => item.decision),
    ['Cue 5', 'Cue 4', 'Cue 3']
  )
  assert.deepEqual(context.topics, [
    { topic: 'Music', count: 5 },
    { topic: 'Opening', count: 1 }
  ])
  assert.ok(!JSON.stringify(context).includes(opening.decision))
  const { recall } = await connect()
  const single = await recall(id, { topic: 'opening' })
  assert.equal(single.items[0].decision, opening.decision)
  assert.equal(single.items[0].rationale, opening.rationale)
  const first = await recall(id, { topic: 'music', limit: 3 })
  const next = await recall(id, { topic: 'music', offset: first.nextOffset })
  assert.equal(first.total, 5)
  assert.equal(next.items.length, 2)
  assert.equal(next.items[0].decision, 'Cue 2')
})

test('hidden decision storage rejects directory links, hardlinks and another production’s metadata', async (t) => {
  const { store, id, folder, read, change } = await fixture(t)
  const { id: other } = await store.create({ name: 'Other', template: 'walkthrough' })
  const dir = join(folder, '.storybench-postures')
  const dest = join(store.projectFolder(other), '.storybench-postures')
  await mkdir(dest)
  await symlink(dest, dir, directoryLink)
  assert.throws(() => read(), /directory/)
  assert.throws(() => change({ action: 'add', revision: 0, ...opening }), /directory/)
  await rm(dir)
  change({ action: 'add', revision: 0, ...opening })
  const index = join(dir, 'index.json')
  const copy = join(dest, 'index.json')
  await link(index, copy)
  assert.throws(() => read(), /Invalid decision history/)
  await rm(copy)
  await copyFile(index, copy)
  assert.throws(() => readPostures(store.projectFolder(other), other), /another production/)
  assert.equal((await store.get(id)).files.length, 0)
})
