import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { appendFile, copyFile, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { runtimeEnv } from '../lib/platform.js'
import { captureVideoInput } from '../lib/video-input.js'
import { scoutVideo, videoScoutTool } from '../lib/video-scout.js'
import { directoryLink } from './test-platform.js'

const exec = promisify(execFile)
const run = (args, options) =>
  exec('ffmpeg', ['-v', 'error', '-filter_complex_threads', '1', ...args], {
    env: runtimeEnv(),
    ...options
  })

async function fixture(
  t,
  scenes = [
    ['red', 3],
    ['blue', 3]
  ]
) {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'storybench-scout-'))
  t.after(() => rm(folder, { force: true, recursive: true }))
  await mkdir(path.join(folder, 'Source'))
  const source = 'Source/silent.mp4'
  const output = path.join(folder, source)
  const filter =
    scenes.map((_, index) => '[' + index + ':v]').join('') + 'concat=n=' + scenes.length + ':v=1:a=0[v]'
  await run([
    ...scenes.flatMap(([color, duration]) => [
      '-f',
      'lavfi',
      '-i',
      `color=${color}:s=96x54:r=2:d=${duration}`
    ]),
    '-filter_complex',
    filter,
    '-map',
    '[v]',
    '-c:v',
    'libx264',
    '-threads',
    '1',
    output
  ])
  return { folder, source, output, ref: captureVideoInput(folder, source, 'source') }
}

async function rgb(folder, image, width) {
  const file = path.join(folder, 'sheet.jpg')
  await writeFile(file, image)
  const { stdout } = await run(
    ['-i', file, '-pix_fmt', 'rgb24', '-threads', '1', '-frames:v', '1', '-f', 'rawvideo', '-'],
    { encoding: 'buffer', maxBuffer: 2 * 1024 * 1024 }
  )
  return (x, y) => Array.from(stdout.subarray((y * width + x) * 3, (y * width + x + 1) * 3))
}

test('overviews a silent scene change, respects focused timestamps and sends images only on request', async (t) => {
  const { folder, ref, source } = await fixture(t)
  const first = await scoutVideo(folder, [ref], { limit: 3 })
  assert.equal(first.image, undefined)
  assert.equal(first.metadata.sources[0].strategy, 'scan')
  assert.equal(first.metadata.sources[0].duration, 6)
  assert.equal(first.metadata.sources[0].candidates, 12)
  const jump = first.metadata.samples.find(({ time }) => time === 3)
  assert.equal(jump?.source, source)
  assert.equal(first.metadata.coverage.partial, true)
  const preview = await scoutVideo(folder, [ref], { limit: 3, preview: true })
  assert.deepEqual(preview.metadata, first.metadata)
  assert.ok(preview.image?.length < 100 * 1024)
  const pixel = await rgb(folder, preview.image, preview.metadata.sheet.width)
  assert.ok(pixel(70, 60)[0] > 220)
  assert.ok(pixel(265, 60)[2] > 220)
  const focus = await scoutVideo(folder, [ref], { focus: { start: 3.25, end: 4.8 }, preview: true })
  assert.ok(focus.metadata.samples.length > 0)
  assert.ok(focus.metadata.samples.every(({ time }) => time >= 3.25 && time < 4.8))
  assert.ok(
    (await readdir(path.join(folder, '.storybench-video', 'scout'))).every(
      (file) => file.endsWith('.json') || file === 'lock.db'
    )
  )
})

test('10-second sheets keep numbered slots across pages and annotate the correct image cells', async (t) => {
  const { folder, ref } = await fixture(t, [
    ['red', 100],
    ['cyan', 20],
    ['lime', 2]
  ])
  const start = performance.now()
  const page1 = await scoutVideo(folder, [ref], { mode: 'grid', preview: true })
  const page2 = await scoutVideo(folder, [ref], { mode: 'grid', page: 2, preview: true })
  t.diagnostic(
    'Two numbered pages for 122 seconds of silent footage in ' +
      Math.round(performance.now() - start) +
      ' ms'
  )
  assert.deepEqual(page1.metadata.grid, { page: 1, pages: 2, totalSlots: 13, intervalSeconds: 10 })
  assert.deepEqual(
    page1.metadata.samples.map(({ time }) => time),
    [0, 10, 20, 30, 40, 50, 60, 70, 80, 90]
  )
  assert.deepEqual(
    page2.metadata.samples.map(({ number, time, row, column }) => [number, time, row, column]),
    [
      [11, 100, 1, 1],
      [12, 110, 1, 2],
      [13, 120, 1, 3]
    ]
  )
  assert.equal(page2.metadata.sheet.columns, 5)
  assert.equal(page2.metadata.sheet.rows, 2)
  const pixel = await rgb(folder, page2.image, page2.metadata.sheet.width)
  assert.ok(pixel(77, 65)[1] > 220 && pixel(77, 65)[2] > 220)
  assert.ok(pixel(470, 65)[1] > 220 && pixel(470, 65)[2] < 30)
  assert.ok(
    pixel(10, 7).every((channel) => channel > 190),
    'bright center stroke of grid cell 11'
  )
  assert.ok(
    pixel(5, 6).every((channel) => channel < 45),
    'dark label background'
  )
  await assert.rejects(
    scoutVideo(folder, [ref], { mode: 'grid', page: 3 }),
    /outside the available footage/
  )
  const sparse = await scoutVideo(folder, [ref], { limit: 5 })
  assert.equal(sparse.metadata.sources[0].strategy, 'seek')
  assert.equal(sparse.metadata.samples.length, 5)
  assert.ok(sparse.metadata.samples.at(-1).time > 100)
})

test('reports duration for many files with a partial budget and scopes a follow-up to one source', async (t) => {
  const { folder, output } = await fixture(t)
  const refs = []
  for (let index = 0; index < 17; index++) {
    const relative = 'Source/clip-' + index + '.mp4'
    await copyFile(output, path.join(folder, relative))
    refs.push(captureVideoInput(folder, relative, 'source'))
  }
  const { metadata } = await scoutVideo(folder, refs, { limit: 3 })
  assert.equal(metadata.sources.length, 17)
  assert.deepEqual(metadata.coverage, { sampledSources: 3, omittedSources: 14, partial: true })
  assert.ok(metadata.sources.every(({ duration }) => duration === 6))
  const detail = await scoutVideo(folder, refs, { focus: { source: refs[2].path, start: 1, end: 2 } })
  assert.ok(
    detail.metadata.samples.every(({ source, time }) => source === refs[2].path && time >= 1 && time < 2)
  )
  await assert.rejects(
    scoutVideo(folder, refs, { focus: { source: 'Source/other.mp4', start: 1, end: 2 } }),
    /scoped source/
  )
})

test('checks bound project and pinned sources on every call, rejects links and disguised playlists', async (t) => {
  const { folder, ref, output } = await fixture(t)
  const store = { projectFolder: () => folder }
  let call
  const server = {
    registerTool(name, _config, handler) {
      assert.equal(name, 'video_scout')
      call = handler
    }
  }
  videoScoutTool(server, store, 'production', [ref])
  await assert.rejects(call({ projectId: 'other', preview: true }), /bound to one production/)
  await assert.rejects(
    call({ projectId: 'production', sources: [ref.path], preview: true }),
    /Unrecognized key/
  )
  await assert.rejects(
    call({ projectId: 'production', focus: { source: 'Source/other.mp4', start: 0, end: 1 } }),
    /scoped source/
  )
  const result = await call({ projectId: 'production', preview: true })
  assert.equal(result.content[0].type, 'text')
  assert.equal(result.content[1].mimeType, 'image/jpeg')
  await appendFile(output, Buffer.from([1]))
  await assert.rejects(call({ projectId: 'production', preview: true }), /input changed/)

  videoScoutTool(server, store, 'production')
  await assert.rejects(
    call({ projectId: 'production', sources: ['../other.mp4'] }),
    /portable project-relative path/
  )
  await symlink(path.join(folder, 'Source'), path.join(folder, 'Alias'), directoryLink)
  await assert.rejects(
    call({ projectId: 'production', sources: ['Alias/silent.mp4'] }),
    /symbolic link/i
  )
  await writeFile(
    path.join(folder, 'Source', 'playlist.mp4'),
    "ffconcat version 1.0\nfile 'silent.mp4'\n"
  )
  await assert.rejects(
    call({ projectId: 'production', sources: ['Source/playlist.mp4'], preview: true }),
    /Could not read a timed video/
  )
})

test('real MCP keeps large silent overviews scoped, reuses their metadata and requires preview opt-in', async (t) => {
  const { folder, output } = await fixture(t, [
    ['red', 60],
    ['blue', 62]
  ])
  const long = path.join(folder, 'Source', 'long.mp4')
  await run([
    '-f',
    'lavfi',
    '-i',
    'color=lime:s=96x54:r=1:d=600',
    '-c:v',
    'libx264',
    '-threads',
    '1',
    long
  ])
  const refs = []
  for (let index = 0; index < 50; index++) {
    const relative = 'Source/recording-' + index + '.mp4'
    await copyFile(index === 11 ? long : output, path.join(folder, relative))
    refs.push(captureVideoInput(folder, relative, 'source'))
  }
  let authorized = refs.slice(0, 10)
  const server = new McpServer({ name: 'scout-test', version: '1' })
  videoScoutTool(server, { projectFolder: () => folder }, 'visual-arc', () => authorized)
  const client = new Client({ name: 'arc-test', version: '1' })
  const [user, app] = InMemoryTransport.createLinkedPair()
  await server.connect(app)
  await client.connect(user)
  t.after(() => client.close())
  const call = (options = {}) =>
    client.callTool({
      name: 'video_scout',
      arguments: { projectId: 'visual-arc', ...options }
    })
  const { tools } = await client.listTools()
  assert.equal(Object.hasOwn(tools[0].inputSchema.properties, 'sources'), false)
  assert.equal((await call({ projectId: 'other', preview: true })).isError, true)
  assert.equal((await call({ sources: [refs[20].path], preview: true })).isError, true)
  assert.equal(
    (await call({ focus: { source: refs[20].path, start: 0, end: 1 }, preview: true })).isError,
    true
  )

  const start = performance.now()
  const first = await call({ preview: true })
  const tenMs = performance.now() - start
  assert.equal(first.content[1]?.mimeType, 'image/jpeg')
  const fresh = JSON.parse(first.content[0].text)
  assert.deepEqual(fresh.coverage, { sampledSources: 10, omittedSources: 0, partial: true })
  assert.ok(new Set(fresh.samples.map(({ time }) => time)).size > 1)
  assert.ok(fresh.samples.every(({ source }) => authorized.some(({ path }) => path === source)))
  assert.ok(!first.content[0].text.includes('fingerprint'))
  const metadataOnly = await call()
  assert.equal(metadataOnly.content.length, 1)
  assert.deepEqual(JSON.parse(metadataOnly.content[0].text), fresh)

  authorized = refs
  const manyStart = performance.now()
  const large = await call({ preview: true })
  const fiftyMs = performance.now() - manyStart
  const all = JSON.parse(large.content[0].text)
  assert.equal(large.content[1]?.mimeType, 'image/jpeg')
  assert.deepEqual(all.coverage, { sampledSources: 10, omittedSources: 40, partial: true })
  assert.equal(all.sources[11].duration, 600)
  assert.ok(all.samples.some(({ source }) => source === refs[11].path))
  const { scoutVideo: coldProcess } = await import('../lib/video-scout.js?cached-metadata-test')
  const cachedStart = performance.now()
  assert.deepEqual((await coldProcess(folder, refs)).metadata, all)
  const cachedMs = performance.now() - cachedStart
  t.diagnostic(
    '10 long clips in ' +
      Math.round(tenMs) +
      ' ms, 50 in ' +
      Math.round(fiftyMs) +
      ' ms, persisted metadata in ' +
      Math.round(cachedMs) +
      ' ms'
  )
  await appendFile(path.join(folder, refs[11].path), Buffer.from([1]))
  const stale = await call({ preview: true })
  assert.equal(stale.isError, true)
  assert.equal(
    stale.content.some(({ type }) => type === 'image'),
    false
  )
})
