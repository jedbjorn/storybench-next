import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { appendFile, copyFile, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { captureArcDraft } from '../lib/arc-store.js'
import { createMcp } from '../lib/mcp.js'
import { runtimeEnv } from '../lib/platform.js'
import { Store } from '../lib/store.js'
import { captureVideoInput } from '../lib/video-input.js'
import { readVideoRenderManifest } from '../lib/video-render.js'
import { videoReviewTool } from '../lib/video-review.js'

const exec = promisify(execFile)
const source = 'Source/recording.mp4'
const transcript = 'Work/transcript.json'
const brief = 'interview'

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'storybench-arc-inputs-'))
  const store = new Store(root)
  t.after(async () => {
    store.close()
    await rm(root, { force: true, recursive: true })
  })
  const { id } = await store.create({ name: 'Arc input pins', template: 'walkthrough' })
  return { root, store, id, folder: store.projectFolder(id) }
}

async function connect(t, server, projectId) {
  const client = new Client({ name: 'arc-input-tests', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  await client.connect(b)
  t.after(() => Promise.all([client.close(), server.close()]))
  return async (name, args) => {
    const result = await client.callTool({ name, arguments: { projectId, ...args } })
    if (result.isError) throw Error(result.content[0].text)
    return { data: JSON.parse(result.content[0].text), images: result.content.slice(1) }
  }
}

function arcServer(root, id, arc, values) {
  const env = {
    STORYBENCH_WORKER: '1',
    STORYBENCH_ITERATION_STAGE: arc === 'research' ? 'research' : 'design',
    STORYBENCH_ARC: arc,
    ...values
  }
  const previous = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]))
  try {
    Object.assign(process.env, env)
    return createMcp(root, id)
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
}

function transcriptJSON(text) {
  return JSON.stringify({ duration: 2, segments: [{ start: 0.1, end: 1.5, text }] })
}

test('arc research binds transcript and brief reads to the captured file fingerprint', async (t) => {
  const { root, id, folder } = await fixture(t)
  const file = path.join(folder, transcript)
  const original = 'Original approved words.'
  await writeFile(file, transcriptJSON(original))
  const ref = captureVideoInput(folder, transcript, 'json')
  const newResearch = (extra = {}) =>
    connect(
      t,
      arcServer(root, id, 'research', {
        STORYBENCH_ARC_BRIEF: brief,
        STORYBENCH_ARC_TRANSCRIPT: transcript,
        ...extra
      }),
      id
    )
  const pinned = await newResearch({ STORYBENCH_ARC_TRANSCRIPT_REF: JSON.stringify(ref) })
  const anonymous = await newResearch()
  await assert.rejects(pinned('video_transcript', { transcript: 'Work/other.json' }))
  assert.equal((await pinned('video_transcript', { transcript })).data.items[0].text, original)
  await pinned('video_brief', {
    brief,
    change: {
      entries: [{ kind: 'claim', text: original, cite: [{ start: 0, end: 2, quote: original }] }]
    }
  })
  assert.equal((await pinned('video_brief', { brief })).data.total, 1)

  const next = path.join(folder, 'Work/replacement.json')
  await writeFile(next, transcriptJSON('Different text at the same path.'))
  await rename(next, file)
  await assert.rejects(pinned('video_transcript', { transcript }), /Video input changed/)
  await assert.rejects(pinned('video_brief', { brief }), /Video input changed/)
  assert.equal(
    (await anonymous('video_transcript', { transcript })).data.items[0].text,
    'Different text at the same path.'
  )
})

test('arc research cannot read a brief linked to a different transcript when the path is omitted', async (t) => {
  const { root, id, folder } = await fixture(t)
  const other = 'Work/other.json'
  await writeFile(path.join(folder, transcript), transcriptJSON('Assigned recording.'))
  await writeFile(path.join(folder, other), transcriptJSON('Unrelated recording.'))
  const call = await connect(t, createMcp(root, id), id)
  await call('video_brief', {
    brief,
    transcript: other,
    change: {
      entries: [
        {
          kind: 'claim',
          text: 'Unrelated recording.',
          cite: [{ start: 0, end: 2, quote: 'Unrelated recording.' }]
        }
      ]
    }
  })
  const pinned = await connect(
    t,
    arcServer(root, id, 'research', {
      STORYBENCH_ARC_BRIEF: brief,
      STORYBENCH_ARC_TRANSCRIPT_REF: JSON.stringify(captureVideoInput(folder, transcript, 'json'))
    }),
    id
  )
  await assert.rejects(pinned('video_brief', { brief, includeQuotes: true }), /assigned transcript/)
})

test('arc draft preview rejects replaced render metadata and in-flight draft swaps', async (t) => {
  const { root, store, id, folder } = await fixture(t)
  await exec(
    'ffmpeg',
    [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=blue:s=96x64:r=25:d=2',
      '-c:v',
      'libx264',
      '-threads',
      '2',
      path.join(folder, source)
    ],
    { env: runtimeEnv(), timeout: 30000 }
  )
  const call = await connect(t, createMcp(root, id), id)
  const name = 'prior-draft'
  await call('video_rough_cut', {
    name,
    sources: [source],
    shots: [{ sourceIndex: 0, src: [0, 1.6] }],
    width: 96,
    height: 64,
    fps: 25
  })
  const { draft, manifest } = captureArcDraft(folder, name)
  const saved = readVideoRenderManifest(folder, { name })
  const { timeline, revision } = saved.settings
  const evidence = {
    inputs: { from: name, sources: saved.sources },
    draft,
    render: { manifest, timeline, revision, timelineFingerprint: saved.timelineFingerprint }
  }

  const server = new McpServer({ name: 'arc-draft-test', version: '1' })
  videoReviewTool(server, store, id, { name, draft, loadEvidence: async () => evidence })
  const review = await connect(t, server, id)
  const args = { name, times: [0.5] }
  assert.equal((await review('video_review', args)).images[0].mimeType, 'image/png')
  await appendFile(path.join(folder, manifest.path), '\n')
  await assert.rejects(review('video_review', args), /Draft render manifest changed/)

  const scoped = arcServer(root, id, 'draft', {
    STORYBENCH_ARC_DRAFT: name,
    STORYBENCH_ARC_DRAFT_REF: JSON.stringify(draft)
  })
  const pinned = await connect(t, scoped, id)
  await assert.rejects(pinned('video_review', { ...args, name: 'another-draft' }))
  assert.equal((await pinned('video_review', args)).images.length, 1)

  const file = path.join(folder, draft.path)
  const replacement = path.join(folder, 'Work/replacement.mp4')
  await copyFile(file, replacement)
  evidence.render.manifest = captureVideoInput(folder, manifest.path, 'json')
  const originalPath = store.path.bind(store)
  let swapped = false
  t.mock.method(store, 'path', async (...args) => {
    const target = await originalPath(...args)
    await rename(replacement, target)
    swapped = true
    return target
  })
  await assert.rejects(review('video_review', args), /Video input changed/)
  assert.equal(swapped, true)
  await assert.rejects(pinned('video_review', args), /Video input changed/)
})
