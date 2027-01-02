// Paired measurements are the default. Positional counts select the original
// single-production fixture shape, exercised through the native HTTP API.
import assert from 'node:assert/strict'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import {
  fixtureEnv,
  frozenBenchmark,
  nativeBinary,
  nativeIdentity,
  scratch,
  withServer
} from './benchmark-runtime.mjs'
import { benchmark, checkCursorPoll, options } from './benchmark-rust-library.mjs'

const media = Buffer.alloc(4096, 65)
const clock = () => performance.now()
const ms = (n) => n.toFixed(2) + ' ms'
const changesRoute = (cursor) => '/api/changes?since=' + cursor

async function fixture(binary, staging, library, env, count, files) {
  const kinds = ['Source', 'Drafts/Video', 'Assets', 'Work', 'Release/Video']
  const extensions = ['mp4', 'webm', 'jpg', 'json', 'txt']
  const projects = await withServer(binary, staging, env, async (url, post) => {
    for (let i = 1; i <= count; i++) {
      const project = await post('create', { name: 'Episode ' + i, template: 'walkthrough' })
      for (let j = 0; j < files; j++) {
        const k = j % kinds.length
        const name = (j ? 'Scene-' + j : 'Lighthouse-' + i) + '.' + extensions[k]
        writeFileSync(join(staging, project.folder, kinds[k], name), j ? 'scene ' + j : media)
      }
    }
    const { projects, warnings } = JSON.parse((await get(url, '/api/state')).bytes)
    assert.deepEqual(warnings, [])
    assert.equal(projects.length, count)
    return projects
  })
  // Keep the manifests and on-disk file identities. Leave all caches and
  // workspace-level metadata behind so startup includes building the index.
  mkdirSync(library)
  for (const project of projects) {
    assert.equal(project.files.length, files)
    renameSync(join(staging, project.folder), join(library, project.folder))
  }
  const project = projects.find((p) => p.name === 'Episode ' + count)
  return { project, file: project.files.find((f) => f.name.startsWith('Lighthouse-')) }
}

async function get(url, route) {
  const begin = clock()
  const response = await fetch(url + route, { signal: AbortSignal.timeout(10000) })
  const bytes = Buffer.from(await response.arrayBuffer())
  const elapsed = clock() - begin
  assert.equal(response.status, 200, route + ' returned HTTP ' + response.status)
  return { elapsed, size: bytes.length, bytes }
}

async function measure(url, library, project, file, count, files, samples) {
  const homeRoute = '/api/state?project='
  const detail = homeRoute + project.id
  const search = '/api/search?q=lighthouse'
  const download = '/media/' + project.id + '/' + file.id
  const read = (route) => get(url, route)
  const home = await read(homeRoute)
  const { cursor } = JSON.parse(home.bytes)
  assert(Number.isSafeInteger(cursor) && cursor >= 0, 'Invalid state cursor')
  const changes = changesRoute(cursor)
  const expected = {
    id: project.id,
    parentId: project.productionId ?? '',
    revision: project.revision + 1
  }
  const rows = new Map()
  for (const [label, route] of [
    ['Home', homeRoute],
    ['Production', detail],
    ['Changes', changes],
    ['Media', download],
    ['Search', search]
  ]) {
    const first = route === homeRoute ? home : await read(route)
    if (route === download) assert.deepEqual(first.bytes, media)
    else {
      const data = JSON.parse(first.bytes)
      if (route === homeRoute) assert.equal(data.projects.length, count)
      if (route === detail) {
        const selected = data.projects.find((p) => p.id === project.id)
        assert.equal(selected.files.length, files)
        assert.equal(selected.revision, project.revision)
      }
      if (route === changes) checkCursorPoll(data, cursor)
      if (route === search) {
        assert.equal(data.total, count)
        assert.equal(data.items.length, Math.min(30, count))
      }
    }
    rows.set(label, { route, first, times: [] })
  }
  for (let i = 0; i < samples; i++) {
    for (const { route, times } of rows.values()) times.push((await read(route)).elapsed)
  }
  console.log('GET            First ms   Median ms      Max ms       Bytes')
  for (const [label, { first, times }] of rows) {
    times.sort((a, b) => a - b)
    const middle = Math.floor(samples / 2)
    const median = samples % 2 ? times[middle] : (times[middle - 1] + times[middle]) / 2
    const fields = [first.elapsed, median, times.at(-1)].map((n) => n.toFixed(2))
    console.log(label.padEnd(11) + [...fields, String(first.size)].map((s) => s.padStart(12)).join(''))
  }

  const edited = Buffer.from('changed outside Storybench')
  writeFileSync(join(library, project.folder, file.path), edited)
  const start = clock()
  let polls = 0
  do {
    const response = await read(changes)
    if (!polls++) console.log('First changes request after external edit ' + ms(response.elapsed))
    const feed = JSON.parse(response.bytes)
    if (checkCursorPoll(feed, cursor, expected)) {
      assert(clock() - start <= 10000, 'Edit detected after the 10 s polling window')
      console.log('Edit detected in ' + ms(clock() - start) + ' after ' + polls + ' poll(s)')
      const state = JSON.parse((await read(detail)).bytes)
      const selected = state.projects.find((p) => p.id === project.id)
      assert.equal(selected.revision, project.revision + 1)
      assert.equal(selected.files.find(({ id }) => id === file.id).size, edited.length)
      assert.deepEqual((await read(download)).bytes, edited)
      const replay = JSON.parse((await read(changes)).bytes)
      assert(checkCursorPoll(replay, cursor, expected), 'Change missing on replay')
      assert.deepEqual(replay.changes, feed.changes)
      checkCursorPoll(JSON.parse((await read(changesRoute(replay.cursor))).bytes), replay.cursor)
      return
    }
    await delay(100)
  } while (clock() - start < 10000)
  throw Error('Edit not observed in the 10 s polling window')
}

async function positional(args) {
  const [count = 30, files = 150, samples = 7] = args.map(Number)
  assert(
    args.length <= 3 && [count, files, samples].every((n) => Number.isSafeInteger(n) && n > 0),
    'Usage: benchmark-library.js [--paired | --legacy | [productions] [filesPerProduction] [samples]]'
  )
  const binary = nativeBinary()
  const trial = scratch('benchmark-library')
  try {
    const library = join(trial, 'Library')
    const env = fixtureEnv(join(trial, 'Home'))
    console.log(JSON.stringify(nativeIdentity(binary)))
    console.log('Node ' + process.version + ' on ' + process.platform + ' ' + process.arch)
    console.log(count + ' productions × ' + files + ' files, ' + samples + ' warm samples per route')
    const { project, file } = await fixture(binary, join(trial, 'Staging'), library, env, count, files)
    const begin = clock()
    await withServer(binary, library, env, (url) => {
      console.log('Cold server startup, existing manifests, no index ' + ms(clock() - begin))
      return measure(url, library, project, file, count, files, samples)
    })
  } finally {
    rmSync(trial, { recursive: true, force: true, maxRetries: 5 })
  }
}

if (import.meta.main) {
  const [mode, ...rest] = process.argv.slice(2)
  if (mode === '--legacy') await frozenBenchmark('benchmark-library.js', rest)
  else if (mode === '--help')
    console.log(
      'Use --paired [options], --legacy [counts], or [productions] [filesPerProduction] [samples].'
    )
  else if (!mode || mode === '--paired' || /^--/.test(mode)) {
    const config = options(mode && mode !== '--paired' ? [mode, ...rest] : rest)
    if (!config.legacyOnly) {
      process.env.STORYBENCH_BIN = nativeBinary()
      console.error('Native executable ' + process.env.STORYBENCH_BIN)
    }
    console.log(JSON.stringify(await benchmark(config)))
  } else await positional([mode, ...rest])
}
