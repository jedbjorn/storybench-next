import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createMcp } from '../lib/mcp.js'
import { runtimeEnv } from '../lib/platform.js'
import { Store } from '../lib/store.js'
import { ingestVideo } from '../lib/video-ingest.js'
import { captureVideoInput } from '../lib/video-input.js'
import { queryVideoTranscript } from '../lib/video-transcript.js'
import { directoryLink, nativeFixtureTest } from './test-platform.js'

const exec = promisify(execFile)
const source = 'Source/synthetic.mp4'
const request = { source, transcribe: true }
const playback = { source, duration: 2, width: 96, height: 64 }

async function fixture(t, audio) {
  const root = await mkdtemp(path.join(tmpdir(), 'storybench-ingest-test-'))
  t.after(() => rm(root, { force: true, recursive: true }))
  const folder = path.join(root, 'production')
  const file = path.join(folder, source)
  await mkdir(path.dirname(file), { recursive: true })
  await exec(
    'ffmpeg',
    [
      '-v',
      'error',
      '-nostdin',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=96x64:r=10:d=2',
      ...(audio ? ['-f', 'lavfi', '-i', audio, '-c:a', 'aac'] : []),
      '-c:v',
      'libx264',
      '-threads',
      '2',
      '-t',
      '2',
      file
    ],
    { env: runtimeEnv(), timeout: 30000 }
  )
  return { root, folder, file }
}

async function stubWhisper(root, code = '') {
  const result = path.join(root, 'invoked.jsonl')
  const log = JSON.stringify(result)
  await writeFile(
    path.join(root, 'uv'),
    `#!${process.execPath}
const fs = require('node:fs')
const args = process.argv.slice(2)
fs.appendFileSync(${log}, JSON.stringify({
  args, cwd: process.cwd(), offline: process.env.HF_HUB_OFFLINE,
  pythonpath: process.env.PYTHONPATH, uvConfig: process.env.UV_CONFIG_FILE
}) + '\\n')
${code}
fs.writeFileSync('transcript.json', JSON.stringify({
  audio: 'private temporary path', model: 'large-v3-turbo', duration: 2,
  segments: [{ start: 0.2, end: 0.8, text: 'synthetic phrase',
    words: [{ word: 'synthetic', start: 0.2, end: 0.4, p: 0.9 },
      { word: 'phrase', start: 0.45, end: 0.8, p: 0.9 }] }]
}))
`,
    { mode: 0o700 }
  )
  return {
    env: {
      ...process.env,
      PATH: root + path.delimiter + runtimeEnv().PATH,
      PYTHONPATH: root,
      UV_CONFIG_FILE: path.join(root, 'uv.toml')
    },
    invocations: async () => (await readFile(result, 'utf8')).trim().split('\n').map(JSON.parse)
  }
}

test('only probes metadata by default and handles sources with no audio stream', async (t) => {
  const { root, folder, file } = await fixture(t)
  assert.deepEqual(await ingestVideo(folder, { source }), { ...playback, hasAudio: false })
  assert.deepEqual(await ingestVideo(folder, request), {
    ...playback,
    hasAudio: false,
    status: 'no-audio',
    transcript: null,
    language: 'en',
    segments: 0,
    words: 0,
    reused: false
  })
  assert.equal(existsSync(path.join(folder, '.storybench-video')), false)
  const store = new Store(path.join(root, 'workspace'))
  t.after(() => store.close())
  const project = await store.create({ name: 'Local video ingest', template: 'walkthrough' })
  await copyFile(file, path.join(store.projectFolder(project.id), source))
  const server = createMcp(path.join(root, 'workspace'), project.id)
  const client = new Client({ name: 'local-ingest-test', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await server.connect(a)
  await client.connect(b)
  t.after(() => Promise.all([client.close(), server.close()]))
  const invoke = (projectId) =>
    client.callTool({ name: 'video_ingest', arguments: { projectId, source } })
  const result = await invoke(project.id)
  assert.equal(result.isError, undefined)
  assert.deepEqual(JSON.parse(result.content[0].text), { ...playback, hasAudio: false })
  assert.match((await invoke('other')).content[0].text, /bound to one production/)
})

test('stores an empty transcript for digital silence and reuses it safely', async (t) => {
  const { folder, file } = await fixture(t, 'anullsrc=r=16000:cl=mono')
  const first = await ingestVideo(folder, request)
  assert.deepEqual(first, {
    ...playback,
    hasAudio: true,
    status: 'no-speech',
    transcript: first.transcript,
    language: 'en',
    segments: 0,
    words: 0,
    reused: false
  })
  assert.match(first.transcript, /^Work\/Video\/Transcripts\/[^/]+\.json$/)
  const entry = captureVideoInput(folder, first.transcript, 'json')
  assert.equal(queryVideoTranscript(folder, entry).total, 0)
  assert.deepEqual(await ingestVideo(folder, request), { ...first, reused: true })
  const language = await ingestVideo(folder, { ...request, language: 'fr' })
  assert.notEqual(language.transcript, first.transcript)
  const output = path.join(folder, first.transcript)
  await writeFile(output, '{"userEdit":true}')
  const recovered = await ingestVideo(folder, request)
  assert.equal(recovered.reused, false)
  assert.notEqual(recovered.transcript, first.transcript)
  assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), { userEdit: true })
  const revised = new Date(Date.now() - 20000)
  await utimes(file, revised, revised)
  const updated = await ingestVideo(folder, request)
  assert.equal(updated.reused, false)
  assert.notEqual(updated.transcript, recovered.transcript)
})

test('rejects unsafe inputs and preserves existing folders', async (t) => {
  const { root, folder, file } = await fixture(t, 'anullsrc=r=16000:cl=mono')
  const outside = path.join(root, 'outside')
  await mkdir(outside)
  await copyFile(file, path.join(outside, 'hidden.mp4'))
  await symlink(outside, path.join(folder, 'Linked'), directoryLink)
  await assert.rejects(ingestVideo(folder, { source: '../outside/hidden.mp4' }), /project-relative/)
  await assert.rejects(ingestVideo(folder, { source: 'Linked/hidden.mp4' }), /symbolic link/)
  await assert.rejects(ingestVideo(folder, { source: 'Source/playlist.m3u8' }), /Use an MP4/)
  await assert.rejects(ingestVideo(folder, { ...request, language: '--offline' }), /format/)
  await symlink(outside, path.join(folder, 'Work'), directoryLink)
  await assert.rejects(ingestVideo(folder, request), /Expected a real directory/)
  assert.deepEqual(await readdir(outside), ['hidden.mp4'])
})

nativeFixtureTest('publishes the canonical result once and isolates offline uv', async (t) => {
  const { root, folder } = await fixture(t, 'sine=d=2:sample_rate=16000')
  const { env, invocations } = await stubWhisper(
    root,
    String.raw`
fs.writeSync(2, 'Local setup message\n\r00:00.2 / ')
fs.writeSync(2, '00:02.0\r00:00.2 / 00:02.0\r00:00.1 / 00:02.0\r00:00.8 / 00:02.0')
`
  )
  const glossary = '--literal glossary $()'
  const args = { ...request, glossary }
  const activity = [0, 0]
  const results = await Promise.all([
    ingestVideo(folder, args, { env, onActivity: () => activity[0]++ }),
    ingestVideo(folder, args, { env, onActivity: () => activity[1]++ })
  ])
  assert.deepEqual(activity, [2, 2], 'Only advancing elapsed timestamps count as speech progress.')
  const fresh = results.find((result) => !result.reused)
  assert.deepEqual(fresh, {
    ...playback,
    hasAudio: true,
    status: 'ready',
    transcript: fresh.transcript,
    language: 'en',
    segments: 1,
    words: 2,
    reused: false
  })
  assert.ok(results.some((result) => result.reused && result.transcript === fresh.transcript))
  assert.equal((await readdir(path.dirname(path.join(folder, fresh.transcript)))).length, 1)
  const [invocation] = await invocations()
  assert.equal(invocation.offline, '1')
  assert.equal(invocation.pythonpath, undefined)
  assert.equal(invocation.uvConfig, undefined)
  assert.notEqual(invocation.cwd, folder)
  assert.match(path.basename(invocation.cwd), /^storybench-ingest-/)
  assert.equal(existsSync(invocation.cwd), false)
  for (const arg of [
    '--offline',
    '--no-config',
    '--no-project',
    '--no-env-file',
    '--no-build',
    '--no-python-downloads',
    '3.12',
    '-I',
    '--prompt=' + glossary
  ])
    assert.ok(invocation.args.includes(arg), arg)
  const saved = await readFile(path.join(folder, fresh.transcript), 'utf8')
  assert.equal(JSON.parse(saved).audio, undefined)
  assert.equal(JSON.stringify(fresh).includes('synthetic phrase'), false)
  const input = captureVideoInput(folder, fresh.transcript, 'json')
  assert.deepEqual(queryVideoTranscript(folder, input, { search: 'synthetic phrase' }).items, [
    { start: 0.2, end: 0.8, text: 'synthetic phrase' }
  ])
})

nativeFixtureTest(
  'does not publish corrupt output or a transcript from a replaced source',
  async (t) => {
    const { root, folder, file } = await fixture(t, 'sine=d=2:sample_rate=16000')
    let stub = await stubWhisper(root, "fs.writeFileSync('transcript.json', '{broken'); process.exit(0)")
    await assert.rejects(ingestVideo(folder, request, stub), /did not produce valid timed JSON/)
    assert.equal(existsSync(path.join(folder, 'Work')), false)
    stub = await stubWhisper(root, `fs.utimesSync(${JSON.stringify(file)}, new Date(0), new Date(0))`)
    await assert.rejects(ingestVideo(folder, request, stub), /Video input changed/)
    assert.equal(existsSync(path.join(folder, 'Work')), false)
  }
)

test(
  'runs the installed offline Whisper stack on a synthetic tone',
  {
    skip:
      process.env.STORYBENCH_TEST_OFFLINE_WHISPER !== '1' &&
      'Requires the prepared offline model and uv cache.'
  },
  async (t) => {
    const { folder } = await fixture(t, 'sine=d=2:sample_rate=16000')
    const result = await ingestVideo(folder, request)
    assert.equal(result.status, 'no-speech')
    assert.equal(result.words, 0)
    assert.equal((await ingestVideo(folder, request)).reused, true)
  }
)
