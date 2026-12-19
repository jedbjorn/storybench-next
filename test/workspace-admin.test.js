import { execFileSync } from 'node:child_process'
import { runtimeEnv } from '../lib/platform.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createMcp } from '../lib/mcp.js'
import { Store } from '../lib/store.js'
import { stageInbox } from '../lib/inbox.js'
import { adminHandoff } from '../lib/workspace-admin.js'
import { handoff } from '../lib/chat-context.js'
import { readArcState } from '../lib/arc-store.js'

async function connect(t, store, bound, mode) {
  const prev = process.env.STORYBENCH_CHAT_MODE
  let server
  try {
    if (mode) process.env.STORYBENCH_CHAT_MODE = mode
    server = createMcp(store.root, bound)
  } finally {
    if (prev === undefined) delete process.env.STORYBENCH_CHAT_MODE
    else process.env.STORYBENCH_CHAT_MODE = prev
  }
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'workspace-test', version: '1' })
  await server.connect(a)
  await client.connect(b)
  t.after(() => client.close())
  async function call(name, args) {
    const reply = await client.callTool({ name, arguments: args })
    if (reply.isError) throw Error(reply.content[0].text)
    return JSON.parse(reply.content[0].text)
  }
  const tools = (await client.listTools()).tools
  if (['library', 'project'].includes(mode))
    assert.deepEqual(
      tools.map((x) => x.name),
      ['workspace_admin']
    )
  const admin = (operation, parameters) =>
    call('workspace_admin', { operation, ...(parameters && { parameters }) })
  const operations = tools.find((x) => x.name === 'workspace_admin').inputSchema.properties.operation
    .enum
  for (const op of operations) assert.equal((await admin(op)).inputSchema.type, 'object')
  return { admin, call, operations }
}

async function setup(t) {
  const root = await mkdtemp(join(tmpdir(), 'storybench-administration-'))
  const store = new Store(root)
  t.after(async () => {
    store.close()
    await rm(root, { force: true, recursive: true })
  })
  return store
}

test('library → project → production administration respects membership, batches and reservations', async (t) => {
  const store = await setup(t)
  const { admin } = await connect(t, store, 'library', 'library')
  const { projectId } = await admin('create_project', { name: 'Garden', brief: 'For beginners' })
  const outside = await admin('create_project', { name: 'Unrelated' })
  const {
    items: [other]
  } = await admin('create_productions', {
    projectId: outside.projectId,
    items: [{ name: 'Private', mode: 'video' }]
  })
  const { admin: inside, operations } = await connect(t, store, projectId, 'project')
  assert(!operations.includes('create_project'))
  assert.equal((await inside('project', {})).brief, 'For beginners')
  await assert.rejects(inside('project', { projectId: outside.projectId }))
  await assert.rejects(inside('production', { productionId: other.productionId, scope: 'story' }))
  await assert.rejects(
    inside('create_productions', {
      projectId: outside.projectId,
      items: [{ mode: 'slides', name: 'No' }]
    })
  )
  await inside('save_brief', { previous: 'For beginners', brief: 'For chefs' })
  await assert.rejects(inside('save_brief', { previous: 'For beginners', brief: 'Conflict' }), /changed/)
  const project = await inside('project', {})
  await inside('edit_project', {
    revision: project.revision,
    name: 'Kitchen',
    style: { voice: 'Direct' }
  })
  const batch = await inside('create_productions', {
    items: [
      { name: 'Basil', mode: 'video' },
      { name: 'Basil', mode: 'video' },
      { name: 'Mint', mode: 'slides' }
    ]
  })
  assert.equal(batch.failed, 1)
  const { productionId } = batch.items[0]
  const {
    items: [copy]
  } = await inside('create_productions', {
    items: [{ name: 'Basil', mode: 'slides', sourceId: productionId }]
  })
  assert.equal((await store.get(copy.productionId)).sourceId, productionId)
  assert.equal((await inside('discover', { limit: 1 })).total, 4)
  assert.equal((await inside('discover', { search: 'Private' })).total, 0)
  const { admin: local, operations: localOps } = await connect(t, store, productionId, 'video')
  assert(!localOps.includes('discover'))
  await assert.rejects(local('releases', { productionId: other.productionId }))
  await assert.rejects(local('create_project', { name: 'No' }))
  const entry = await stageInbox(store, projectId, 'fresh.txt', Readable.from('basil'))
  const asset = { id: entry.id, productionId, kind: 'asset' }
  assert.equal((await local('inbox', {})).total, 0)
  assert.equal((await inside('inbox', {})).total, 1)
  await assert.rejects(
    inside('import_files', { items: [{ ...asset, productionId: other.productionId }] })
  )
  assert.equal((await inside('import_files', { items: [asset] })).imported, 1)
  assert.equal((await inside('import_files', { items: [asset] })).duplicates, 1)
  assert.equal((await store.get(other.productionId)).files.length, 0)
  const p = await store.get(productionId)
  assert.throws(() =>
    handoff(p, store.projectFolder(productionId), { mode: 'library', page: 'library' })
  )
  assert.throws(() => adminHandoff({ id: projectId }, { mode: 'library', page: 'library' }))
  const edit = { productionId, revision: p.revision, archived: true }
  await inside('edit_production', edit)
  assert.equal((await inside('discover', {})).total, 3)
  await assert.rejects(inside('edit_production', { ...edit, archived: false }), /changed/)
  const archived = await inside('discover', { includeArchived: true, search: 'Basil' })
  const item = archived.items.find((row) => row.productionId === productionId)
  assert.equal(item.archived, true)
  const restored = await admin('edit_production', {
    productionId,
    revision: item.revision,
    archived: false
  })
  assert.equal(restored.archived, false)
  await assert.rejects(local('edit_production', { ...edit, productionId: copy.productionId }))
  await assert.rejects(inside('edit_production', { ...edit, productionId: other.productionId }))
  await assert.rejects(local('edit_production', { revision: restored.revision, retired: true }))
  const current = await local('edit_production', { revision: restored.revision, archived: true })
  assert.equal(current.archived, true)
  assert.equal((await store.get(productionId)).files[0].id, p.files[0].id)
  assert.equal((await store.get(projectId)).retired, undefined)
  assert.equal((await store.get(copy.productionId)).archived, undefined)
  const active = await local('edit_production', {
    revision: current.revision,
    archived: false,
    name: 'Fresh basil'
  })
  assert.equal(active.name, 'Fresh basil')
  assert.equal(active.archived, false)
})

test('project agents can find and copy shared HTML folders and production agents see the selection', async (t) => {
  const store = await setup(t)
  const { id: productionId, productionId: projectId } = await store.create({
    name: 'Guides',
    projectOnly: true,
    initial: { name: 'Walkthrough', mode: 'slides' }
  })
  await store.addHtmlFolder(projectId, [
    new File(['<script src="map.js"></script>'], 'Tour/index.html'),
    new File(['// map'], 'Tour/map.js')
  ])
  const { admin } = await connect(t, store, projectId, 'project')
  const { assets } = await admin('project', { htmlOnly: true })
  assert.equal(assets.total, 1)
  const [page] = assets.items
  assert.equal(page.html.folder, 'Assets/Tour')
  const result = await admin('copy_shared', { items: [{ productionId, fileId: page.fileId }] })
  const list = await admin('production', { productionId, scope: 'html' })
  assert.equal(list.items.length, 1)
  assert.equal(list.items[0].id, result.items[0].fileId)
  const project = await store.get(productionId)
  assert.equal(project.files.length, 2)
  const { brief } = handoff(project, store.projectFolder(productionId), {
    mode: 'slides',
    page: 'assets',
    files: [list.items[0].id]
  })
  assert.match(brief, /project_context scope html/)
  assert.match(brief, /"html":\{"folder":"Assets\/Tour"\}/)
})

test('cross-production staged inventory and single item MCP handoff agree on format', async (t) => {
  const store = await setup(t)
  const video = await store.create({
    name: 'Testing',
    projectOnly: true,
    initial: { name: 'First', mode: 'video' }
  })
  const prod = await connect(t, store, video.id, 'video')
  const { admin } = await connect(t, store, video.productionId, 'project')
  const other = await store.create({
    name: 'Another',
    projectOnly: true,
    initial: { name: 'Second', mode: 'video' }
  })
  for (const p of [video, other]) {
    const file = await store.addFile(
      p.id,
      { kind: 'draft', mode: 'video', name: 'Cut.mp4' },
      Readable.from('sample')
    )
    await store.release(p.id, file.id, { format: 'short' })
    await store.deliverable(p.id, file.id, { retired: false })
    await store.release(p.id, file.id)
  }
  const list = await admin('releases', {})
  assert.equal(list.total, 2)
  const external = await connect(t, store)
  assert.equal((await external.admin('releases', { offset: 1, limit: 2 })).total, 4)
  assert.equal((await external.admin('releases', { offset: 1, limit: 2 })).items.length, 2)
  const { revision, items } = await prod.admin('releases', {})
  assert.deepEqual(items.map((x) => x.format).sort(), ['short', 'unclassified'])
  const result = await prod.admin('edit_releases', {
    revision,
    items: items.map((x) => ({ fileId: x.fileId, format: 'long', tags: ['garden'] }))
  })
  assert.equal(result.updated, 2)
  const ids = items.map((x) => x.fileId)
  const p = await store.get(video.id)
  const { brief } = handoff(p, store.projectFolder(video.id), {
    mode: 'video',
    page: 'release',
    publishing: true,
    files: ids
  })
  assert(JSON.parse(brief.split('\n')[1]).selected.every((x) => x.format === 'long'))
  const get = async () =>
    prod.call('project_context', {
      projectId: video.id,
      scope: 'files',
      kind: 'release',
      fileId: ids[0]
    })
  assert.equal((await get()).items[0].format, 'long')
  await prod.call('update_release', {
    projectId: video.id,
    fileId: ids[0],
    revision: p.revision,
    patch: { format: 'short' }
  })
  assert.equal((await get()).items[0].format, 'short')
  await assert.rejects(
    prod.admin('edit_releases', { revision, items: [{ fileId: ids[0], consumed: true }] })
  )
})

const pitch = (title) =>
  '# ' +
  title +
  '\n\n## TLDR Summary\nA walk.\n\n## Open\nWake up.\n\n## Beats\n1. Go out.\n2. Come home.\n\n## Close\nRest.\n\n## Why this arc\nClear contrast.\n'
test('workspace proposals stay in the target Story and preserve the current beats', async (t) => {
  const store = await setup(t)
  const deck = await store.create({
    name: 'Test',
    projectOnly: true,
    initial: { mode: 'slides', name: 'Deck', template: 'presentation' }
  })
  const video = await store.createOutput(deck.productionId, { name: 'Walk', mode: 'video' })
  const { admin } = await connect(t, store, deck.productionId, 'project')
  const transcript = 'Source/test.json'
  await writeFile(
    join(store.projectFolder(video.id), transcript),
    JSON.stringify({ segments: [{ start: 0, end: 1, text: 'Wake up' }] })
  )
  assert.equal(
    (await admin('transcript', { productionId: video.id, transcript })).items[0].text,
    'Wake up'
  )
  for (const p of [deck, video]) {
    const productionId = p.id
    const story = await admin('production', { productionId, scope: 'story' })
    const input = {
      productionId,
      baseRevision: story.baseRevision,
      documents: [pitch('A walk'), pitch('First steps')],
      ...(p === video && { transcript })
    }
    const result = await admin('propose', input)
    assert.equal(result.options.length, 2)
    assert.equal(readArcState(store.projectFolder(p.id), p.id).round.id, result.round)
    await assert.rejects(admin('propose', input), /changed/)
    assert.deepEqual((await store.get(p.id)).beats, p.beats)
  }
  const productionId = video.id
  const story = (storyFormat) => admin('production', { productionId, scope: 'story', storyFormat })
  const baseRevision = (await story('long')).baseRevision
  const shortBaseRevision = (await story('short')).baseRevision
  const both = {
    productionId,
    storyFormat: 'both',
    baseRevision,
    shortBaseRevision,
    transcript,
    documents: ['One', 'Two', 'Three'].map(pitch),
    shortDocuments: ['Mini', 'Micro', 'Small'].map(pitch)
  }
  await assert.rejects(admin('propose', { ...both, shortBaseRevision: 1 }), /changed/)
  await assert.rejects(
    admin('propose', { ...both, shortDocuments: ['invalid', ...both.shortDocuments.slice(1)] })
  )
  assert.equal((await story('long')).baseRevision, baseRevision)
  assert.equal((await story('short')).baseRevision, shortBaseRevision)
  const saved = await admin('propose', both)
  assert.equal(saved.options.length, 3)
  assert.equal(saved.shortOptions.length, 3)
  assert.equal(
    readArcState(store.projectFolder(video.id), video.id, undefined, 'short').round.id,
    saved.shortRound
  )
})

test('batch ingest measures local media and reports bad entries without hiding successful results', async (t) => {
  const store = await setup(t)
  const p = await store.create({
    name: 'Film',
    projectOnly: true,
    initial: { mode: 'video', name: 'Demo' }
  })
  const { admin } = await connect(t, store, p.productionId, 'project')
  const productionId = p.id
  const source = 'Source/Test.mp4'
  execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-nostdin',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=96x64:r=10:d=2',
      '-c:v',
      'libx264',
      '-threads',
      '2',
      join(store.projectFolder(p.id), source)
    ],
    { env: runtimeEnv(), timeout: 30000 }
  )
  const { items, failed } = await admin('ingest', {
    items: [
      { productionId, source: 'Source/missing.mp4' },
      { productionId, source }
    ]
  })
  assert.equal(failed, 1)
  assert.equal(items[1].duration, 2)
  assert.equal(items[1].width, 96)
  assert.equal(items[1].height, 64)
  await assert.rejects(admin('ingest', { items: [{ productionId, source: '../other/test.mp4' }] }))
})

test('Retired projects disappear from agent discovery and release lists until restored', async (t) => {
  const store = await setup(t)
  const child = await store.create({
    name: 'Guide',
    projectOnly: true,
    initial: { name: 'Talk', mode: 'video' }
  })
  await store.addFile(
    child.id,
    { kind: 'release', name: 'Movie.mp4', mode: 'video' },
    Readable.from('release')
  )
  const { call, admin } = await connect(t, store)
  const owner = await store.get(child.productionId)
  const retired = await store.retireProject(owner.id, true, owner.revision)
  for (const projectsOnly of [true, false])
    assert.equal((await call('workspace_overview', { projectsOnly })).total, 0)
  assert.equal((await admin('discover', { includeArchived: true })).total, 0)
  await assert.rejects(
    admin('edit_production', { productionId: child.id, revision: child.revision, archived: true }),
    /Restore the parent/
  )
  assert.equal((await admin('releases', {})).total, 0)
  await store.retireProject(owner.id, false, retired.revision)
  assert.equal((await admin('discover', {})).total, 2)
  assert.equal((await admin('releases', {})).total, 1)
})

test('discover filters productions and counts work within the requested format', async (t) => {
  const store = await setup(t)
  const owner = await store.create({ name: 'Travel', projectOnly: true })
  const film = await store.createOutput(owner.id, { name: 'Island', mode: 'video' })
  const draft = (name) => store.addFile(film.id, { kind: 'draft', name }, Readable.from('clip'))
  const video = await draft('Feature.mp4')
  const clip = await draft('Preview.mp4')
  await store.release(film.id, video.id, { format: 'long' })
  const short = await store.release(film.id, clip.id, { format: 'short' })
  await store.deliverable(film.id, short.id, { consumed: true })
  const { admin } = await connect(t, store, owner.id, 'project')
  const find = (section, status) => admin('discover', { section, status })
  assert.equal((await find('decks')).total, 0)
  assert.equal((await find('shorts', 'pending')).total, 0)
  const done = await find('shorts', 'done')
  assert.equal(done.items[0].productionId, film.id)
  assert.equal(done.items[0].published, true)
  assert.equal(done.items[0].staged, 0)
  const pending = await find('videos', 'unpublished')
  assert.equal(pending.items[0].staged, 1)
  assert.equal(pending.items[0].published, false)
  assert.equal((await find(undefined, 'pending')).total, 1)
  assert.equal((await find('productions', 'published')).items[0].pending, true)
  await assert.rejects(find('other'))
})

test('Retired productions stay out of agent discovery even with archived items included', async (t) => {
  const store = await setup(t)
  const child = await store.create({
    name: 'Guide',
    projectOnly: true,
    initial: { name: 'Tour', mode: 'video' }
  })
  const { admin } = await connect(t, store)
  await store.retireProduction(child.id, true, child.revision)
  const rows = await admin('discover', { includeArchived: true })
  assert.equal(rows.total, 1)
  assert.equal(rows.items[0].productions, 0)
  await assert.rejects(
    admin('edit_production', { productionId: child.id, revision: child.revision, archived: true }),
    /Restore/
  )
})
