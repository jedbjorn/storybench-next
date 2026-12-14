// node scripts/benchmark-library.js [productions=30] [filesPerProduction=150] [samples=7]
// Run on the same host and filesystem when comparing revisions. This measures
// loopback HTTP through the final response byte, excluding client JSON parsing.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const [count = 30, files = 150, samples = 7] = process.argv.slice(2).map(Number)
assert(
  process.argv.length <= 5 && [count, files, samples].every((n) => Number.isSafeInteger(n) && n > 0),
  'Usage: node scripts/benchmark-library.js [productions] [filesPerProduction] [samples]'
)
const home = mkdtempSync(join(tmpdir(), 'storybench-benchmark-'))
const library = join(home, 'Library')
const media = Buffer.alloc(4096, 65)
const clock = () => performance.now()
const ms = (n) => n.toFixed(2) + ' ms'

async function fixture() {
  const { Store } = await import('../lib/store.js')
  const staging = new Store(join(home, 'Staging'))
  const kinds = ['Source', 'Drafts/Video', 'Assets', 'Work', 'Release/Video']
  const extensions = ['mp4', 'webm', 'jpg', 'json', 'txt']
  for (let i = 1; i <= count; i++) {
    const project = await staging.create({ name: 'Episode ' + i, template: 'walkthrough' })
    for (let j = 0; j < files; j++) {
      const k = j % kinds.length
      const name = (j ? 'Scene-' + j : 'Lighthouse-' + i) + '.' + extensions[k]
      writeFileSync(join(staging.root, project.folder, kinds[k], name), j ? 'scene ' + j : media)
    }
  }
  // Keep the manifests and on-disk file identities. Leave all caches and
  // workspace-level metadata behind so startup includes building the index.
  const { projects, warnings } = await staging.list()
  assert.deepEqual(warnings, [])
  assert.equal(projects.length, count)
  mkdirSync(library)
  for (const project of projects) {
    assert.equal(project.files.length, files)
    renameSync(join(staging.root, project.folder), join(library, project.folder))
  }
  const project = projects.find((p) => p.name === 'Episode ' + count)
  return { project, file: project.files.find((f) => f.name.startsWith('Lighthouse-')) }
}

async function measure(url, project, file) {
  const homeRoute = '/api/state?project='
  const detail = homeRoute + project.id
  const changes = '/api/changes'
  const search = '/api/search?q=lighthouse'
  const download = '/media/' + project.id + '/' + file.id
  async function get(route) {
    const begin = clock()
    const response = await fetch(url + route)
    const bytes = Buffer.from(await response.arrayBuffer())
    const elapsed = clock() - begin
    if (route === search && response.status === 404) return null
    assert.equal(response.status, 200, route + ' returned HTTP ' + response.status)
    return { elapsed, size: bytes.length, bytes }
  }
  const rows = new Map()
  for (const [label, route] of [
    ['Home', homeRoute],
    ['Production', detail],
    ['Changes', changes],
    ['Media', download],
    ['Search', search]
  ]) {
    const first = await get(route)
    if (!first) {
      console.log(label + ' unavailable (HTTP 404)')
      continue
    }
    if (route === download) assert.deepEqual(first.bytes, media)
    else {
      const data = JSON.parse(first.bytes)
      if (route === homeRoute) assert.equal(data.projects.length, count)
      if (route === detail) {
        const selected = data.projects.find((p) => p.id === project.id)
        assert.equal(selected.files.length, files)
      }
      if (route === search) {
        assert.equal(data.total, count)
        assert.equal(data.items.length, Math.min(30, count))
      }
    }
    rows.set(label, { route, first, times: [] })
  }
  for (let i = 0; i < samples; i++) {
    for (const { route, times } of rows.values()) times.push((await get(route)).elapsed)
  }
  console.log('GET            First ms   Median ms      Max ms       Bytes')
  for (const [label, { first, times }] of rows) {
    times.sort((a, b) => a - b)
    const middle = Math.floor(samples / 2)
    const median = samples % 2 ? times[middle] : (times[middle - 1] + times[middle]) / 2
    const fields = [first.elapsed, median, times.at(-1)].map((n) => n.toFixed(2))
    console.log(label.padEnd(11) + [...fields, String(first.size)].map((s) => s.padStart(12)).join(''))
  }

  const previous = JSON.parse(rows.get('Changes').first.bytes).projects
  const before = new Map(previous.map((p) => [p.id, p.revision]))
  writeFileSync(join(library, project.folder, file.path), 'changed outside Storybench')
  const start = clock()
  let polls = 0
  do {
    const response = await get(changes)
    if (!polls++) console.log('First changes request after external edit ' + ms(response.elapsed))
    const changed = JSON.parse(response.bytes).projects.filter((p) => before.get(p.id) !== p.revision)
    if (changed.length) {
      assert.deepEqual(
        changed.map((p) => p.id),
        [project.id]
      )
      console.log('Edit detected in ' + ms(clock() - start) + ' after ' + polls + ' poll(s)')
      return
    }
    await delay(100)
  } while (clock() - start < 10000)
  console.log('Edit not observed in the 10 s polling window')
}

let server
try {
  process.env.HOME = process.env.USERPROFILE = home
  process.env.STORYBENCH_PLUGINS = join(home, 'no-plugins')
  const { start } = await import('../lib/server.js')
  console.log('Node ' + process.version + ' on ' + process.platform + ' ' + process.arch)
  console.log(count + ' productions × ' + files + ' files, ' + samples + ' warm samples per route')
  const { project, file } = await fixture()
  const begin = clock()
  const instance = await start(library, 0, { home, env: { HOME: home, PATH: home } })
  server = instance.server
  console.log('Cold server startup, existing manifests, no index ' + ms(clock() - begin))
  await measure(instance.url, project, file)
} finally {
  if (server) await new Promise((resolve) => server.close(resolve))
  rmSync(home, { recursive: true, force: true })
}
