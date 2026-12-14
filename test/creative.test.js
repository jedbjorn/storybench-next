import { realpathSync } from 'node:fs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createMcp } from '../lib/mcp.js'
import { pluginDirectory, pluginName } from '../lib/agents.js'
import { Store } from '../lib/store.js'

async function session(t) {
  const root = mkdtempSync(join(tmpdir(), 'storybench-creative-'))
  const client = new Client({ name: 'creative-integration', version: '1' })
  const server = createMcp(root)
  t.after(async () => {
    await client.close()
    await server.close()
    rmSync(root, { force: true, recursive: true })
  })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  await client.connect(b)
  const call = async (name, args) => {
    const reply = await client.callTool({ name, arguments: args })
    if (reply.isError) throw new Error(reply.content[0].text)
    return JSON.parse(reply.content[0].text)
  }
  const store = new Store(root)
  const project = await store.create({ name: 'The night train', template: 'presentation' })
  return { root, store, project, call }
}

test('Creative direction survives mode switches and edits from older agents', async (t) => {
  const { root, store, project, call } = await session(t)
  const projectId = project.id
  const story = () => call('project_context', { projectId, scope: 'story' })
  const { items, revision } = await story()
  const first = items[0]
  assert.equal(first.speakerNotes, undefined)
  const visualIdea = 'Trace stops as we travel, then hold the full route.'
  const speakerNotes = 'Pause here.\nAsk which city comes next.'
  const saved = await call('update_project', {
    projectId,
    revision,
    mode: 'video',
    beats: [{ ...first, speakerNotes, visualIdea }, ...items.slice(1)]
  })
  assert.equal(saved.mode, 'video')
  assert.deepEqual((await story()).items[0], { ...first, speakerNotes, visualIdea })
  await store.update(projectId, { mode: 'slides', beats: items.reverse() })
  const restored = await new Store(root).get(projectId)
  assert.equal(restored.beats.at(-1).speakerNotes, speakerNotes)
  assert.equal(restored.beats.at(-1).visualIdea, visualIdea)
  await assert.rejects(store.update(projectId, { beats: [{ ...first, visualIdea: 'x'.repeat(4001) }] }))
  await assert.rejects(store.update(projectId, { beats: [{ ...first, speakerNotes: null }] }))
  const edit = { projectId, revision: restored.revision }
  await assert.rejects(
    call('update_project', { ...edit, beats: [{ ...first, speakerNotes: 'x'.repeat(16001) }] })
  )
  const cleared = items.map((b) => (b.id === first.id ? { ...b, speakerNotes: '', visualIdea: '' } : b))
  await call('update_project', { ...edit, beats: cleared })
  assert.deepEqual((await story()).items, items)
})

test('Live deck registration retains the original directory and rejects arbitrary nested files', async (t) => {
  const { root, project, store, call } = await session(t)
  const projectId = project.id
  const folder = join(root, project.folder)
  const relative = 'Drafts/Slides/Night train v1/index.html'
  const deck = join(folder, relative)
  mkdirSync(join(dirname(deck), 'assets'), { recursive: true })
  writeFileSync(deck, '<!doctype html><title>Map</title>')
  writeFileSync(join(dirname(deck), 'assets', 'route.svg'), '<svg/>')
  const register = (path) => call('register_artifact', { projectId, path })
  const entry = await register(relative)
  assert.equal(entry.path, relative)
  assert.equal(await store.path(projectId, entry.fileId), realpathSync.native(deck))
  assert.deepEqual(await register(relative), entry)
  const target = { fileId: entry.fileId, slide: 3, slideKey: 'route', stage: 2, stageLabel: 'The coast' }
  await store.update(projectId, { notes: [{ ...target, text: 'Hold this map a second longer.' }] })
  const feedback = await call('project_context', { projectId, scope: 'feedback', mode: 'slides' })
  const [note] = feedback.items
  for (const [key, value] of Object.entries(target)) assert.equal(note[key], value)
  assert.equal(note.path, relative)
  assert.equal(existsSync(join(folder, 'Drafts', 'Slides', 'index.html')), false)
  for (const path of [
    'Drafts/Slides/Night train v1/assets/route.svg',
    'Drafts/Slides/Night train v1/other.html',
    'Drafts/Slides/../index.html',
    'Release/Slides/Night train v1/index.html',
    'Drafts/Video/Night train v1/index.html'
  ])
    await assert.rejects(register(path))
})

test('Creative pipeline guidance is scoped to production steps', async (t) => {
  const { root, project, call } = await session(t)
  const checkout = join(root, '.pipeline-fixture')
  const before = process.env.STORYBENCH_PLUGINS
  process.env.STORYBENCH_PLUGINS = checkout
  t.after(() => {
    if (before === undefined) delete process.env.STORYBENCH_PLUGINS
    else process.env.STORYBENCH_PLUGINS = before
  })
  for (const [mode, plugin, entry, step] of [
    ['video', 'video-pipeline', 'channel.py', 'draft'],
    ['slides', 'presentation-pipeline', 'deck.py', 'build']
  ]) {
    const base = join(pluginDirectory(checkout), pluginName(plugin))
    for (const relative of [
      'delegation.md',
      'tools/' + entry,
      'skills/setup/SKILL.md',
      'skills/' + step + '/SKILL.md'
    ]) {
      const file = join(base, relative)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, 'fixture')
    }
    const guidance = async (step) =>
      (await call('pipeline_skill', { projectId: project.id, mode, step })).handoff.join(' ')
    const creative = await guidance(step)
    assert.match(creative, /visualIdea.*speakerNotes.*original SVG/)
    assert.doesNotMatch(await guidance('setup'), /visualIdea/)
    if (mode === 'slides') {
      assert.match(creative, /build\.py.*--out/)
      assert.match(creative, /check\.py all/)
      assert.match(creative, /Drafts\/Slides\/<version>\/index\.html/)
    }
  }
})
