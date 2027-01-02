// Run from a checkout containing the baseline commit and its installed dependencies.
// See docs/library-performance.md for timing boundaries and the fixture contract.
import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { Agent, get } from 'node:http'
import { cpus, release } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs, promisify } from 'node:util'

const repo = resolve(import.meta.dirname, '..')
const target = join(repo, 'target')
const revision = 'c5abffbb47078b78bdf1b21f54b0803768b90a78'
const clock = () => performance.now()
const round = (n) => Number(n.toFixed(3))
const fixtureTime = '2025-01-01T00:00:00.000Z'
const homeRoute = '/api/state?project='
const changesRoute = '/api/changes'
const owner = 'project-0000'
const selected = 'video-0000'
const asset = selected + '-2'
const original = 'Lighthouse-0000.jpg'
const renamed = 'Sunrise-0000.jpg'
const offline = 'Breakwater-0000.jpg'
const edited = Buffer.from('Replacement image from an external editor')
const deadline = 10000
const pollMs = 50
const cursorIdleMs = 1800
const assetPages = ['assets', 'history', 'home', 'options', 'overview', 'storage', 'story']

export function options(args) {
  const { values } = parseArgs({
    args,
    options: {
      'legacy-only': { type: 'boolean' },
      large: { type: 'boolean' },
      smoke: { type: 'boolean' },
      samples: { type: 'string' },
      opens: { type: 'string' }
    }
  })
  assert(!(values.large && values.smoke), 'Choose one fixture size')
  const [projects, filesPerProduction] = values.large ? [200, 100] : values.smoke ? [2, 12] : [16, 140]
  const samples = Number(values.samples ?? (values.smoke ? 2 : 7))
  const opens = Number(values.opens ?? (values.smoke ? 1 : 3))
  assert(
    [samples, opens].every((n) => Number.isSafeInteger(n) && n > 0),
    'Positive sample counts required'
  )
  return {
    projects,
    productions: projects * 2,
    filesPerProduction,
    sharedFiles: projects,
    files: projects * (2 * filesPerProduction + 1),
    notes: 4 * projects,
    opens,
    samples,
    legacyOnly: !!values['legacy-only']
  }
}

// Never measure a moving working tree. Node resolves packages from the checkout
// above target/. No checkout, install, worktree registration or profile changes.
async function baseline(dir) {
  const source = join(dir, '3.19.0')
  mkdirSync(source)
  const archive = join(dir, 'baseline.tar')
  const exec = promisify(execFile)
  await exec(
    'git',
    ['archive', '--output', archive, revision, 'bin', 'lib', 'web', 'plugins', 'package.json'],
    { cwd: repo }
  )
  await exec('tar', ['-xf', archive, '-C', source])
  rmSync(archive)
  const load = (path) => import(pathToFileURL(join(source, path)))
  return {
    cli: join(source, 'bin/storybench.js'),
    newProject: (await load('lib/storage-data.js')).newProject,
    fingerprint: (await load('lib/storage-files.js')).fingerprint,
    browse: (await load('web/library-browse.js')).browse
  }
}

// Materialize each replica in place. Copying an indexed tree changes inode and
// ctime, turning a clean open into thousands of spurious external edits.
function fixture(root, config, { newProject, fingerprint }) {
  const media = Buffer.alloc(4096, 65)
  const ids = new Set()
  let folder
  for (let i = 0; i < config.projects; i++) {
    const key = String(i).padStart(4, '0')
    const parent = 'project-' + key
    const name = 'Atlas ' + key
    const short = i % 2 === 1
    for (const type of ['project', 'video', 'deck']) {
      const anchor = type === 'project'
      const video = type === 'video'
      const id = type + '-' + key
      const title = anchor ? name : (video ? 'Voyage ' : 'Lecture ') + key
      const template = anchor ? 'blank' : video ? 'walkthrough' : 'presentation'
      const p = newProject({ name: title, template })
      Object.assign(p, {
        id,
        format: 1,
        revision: 1,
        updatedAt: fixtureTime,
        history: [{ revision: 1, actor: 'user', summary: 'Created ' + title, at: fixtureTime }],
        folder: anchor ? name : name + ' - ' + title,
        ...(anchor
          ? { projectOnly: true, productionName: name, outputIds: ['video-' + key, 'deck-' + key] }
          : { productionId: parent, fixedMode: true })
      })
      p.beats.forEach((beat, n) => {
        beat.id = id + '-beat-' + n
      })
      ids.add(id)
      if (id === selected) folder = p.folder
      const dir = join(root, p.folder)
      function file(path, kind, extra = {}) {
        const location = join(dir, path)
        mkdirSync(dirname(location), { recursive: true })
        const data =
          kind === 'draft' || kind === 'release' || path.endsWith('.jpg') ? media : 'scene ' + path
        writeFileSync(location, data)
        p.files.push({
          id: id + '-' + p.files.length,
          name: basename(location),
          path,
          kind,
          mode: ['draft', 'release'].includes(kind) ? p.mode : null,
          size: data.length,
          stamp: fingerprint(lstatSync(location, { bigint: true })),
          pinned: false,
          managed: false,
          createdAt: fixtureTime,
          ...extra
        })
      }
      if (anchor) file('Assets/Harbor-shared.txt', 'asset')
      else {
        const format = video ? (short ? 'short' : 'long') : 'presentation'
        file(video ? 'Drafts/Video/Harbor.mp4' : 'Drafts/Slides/Harbor.pdf', 'draft', {
          retired: false,
          format
        })
        if (video)
          file('Release/Video/Final.mp4', 'release', {
            format,
            consumed: !short,
            consumedAt: short ? null : fixtureTime
          })
        else file('Source/Outline.txt', 'source')
        file('Assets/' + (video ? 'Lighthouse-' : 'Illustration-') + key + '.jpg', 'asset')
        for (let n = 3; n < config.filesPerProduction; n++) {
          const [dir, kind, suffix] = [
            ['Source', 'source', 'mp4'],
            ['Assets', 'asset', 'jpg'],
            ['Work', 'work', 'json']
          ][n % 3]
          file(dir + '/Scene-' + n + '.' + suffix, kind)
        }
        p.notes = ['Reframe ' + id, 'Resolved-memo ' + id].map((text, n) => ({
          id: id + '-note-' + n,
          fileId: p.files[0].id,
          createdAt: fixtureTime,
          resolved: n === 1,
          text
        }))
      }
      writeFileSync(join(dir, '.storybench.json'), JSON.stringify(p, null, 2) + '\n')
    }
  }
  return { ids, assets: join(root, folder, 'Assets') }
}

function environment(home) {
  return {
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home,
    XDG_CACHE_HOME: home,
    XDG_DATA_HOME: home,
    XDG_STATE_HOME: home,
    TMPDIR: home,
    TMP: home,
    TEMP: home,
    PATH: home,
    TZ: 'UTC',
    ...(process.platform === 'win32' && { SystemRoot: process.env.SystemRoot })
  }
}

// Dedicated keep-alive agent per process. Stop timing before parsing or assertions.
function request(agent, url, path, status = 200) {
  return new Promise((resolve, reject) => {
    const start = clock()
    const req = get(url + path, { agent, signal: AbortSignal.timeout(120000) }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('error', reject)
      res.on('end', () => {
        const end = clock()
        const bytes = Buffer.concat(chunks)
        if (res.statusCode !== status)
          reject(Error(path + ' HTTP ' + res.statusCode + ' ' + bytes.toString('utf8', 0, 180)))
        else resolve({ bytes, end, ms: end - start })
      })
    })
    req.on('error', reject)
  })
}

async function serve(command, home, root, run) {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 })
  const start = clock()
  const child = spawn(command[0], [...command.slice(1), 'serve', '--root', root, '--port', '0'], {
    cwd: home,
    env: environment(home),
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let stderr = ''
  child.stderr.on('data', (data) => {
    stderr = (stderr + data).slice(-2000)
  })
  const closed = once(child, 'close').catch(() => [])
  const stop = () => child.kill()
  let interrupted = false
  function interrupt() {
    interrupted = true
    stop()
  }
  process.once('SIGINT', interrupt)
  process.once('SIGTERM', interrupt)
  let timer
  try {
    const url = await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Error('Startup timeout')), 120000)
      let output = ''
      child.stdout.on('data', (data) => {
        output += data
        const match = output.match(/http:\/\/127\.0\.0\.1:\d+(?=\s)/)
        if (match) resolve(match[0])
      })
      child.once('error', reject)
      closed.then(([code, signal]) => reject(Error('CLI exited ' + (signal ?? code) + ' ' + stderr)))
    })
    clearTimeout(timer)
    const ready = clock()
    const get = (path, status) => request(agent, url, path, status)
    const first = await get(homeRoute)
    await run({ get, pid: child.pid, first, ready: ready - start, open: first.end - start })
  } finally {
    clearTimeout(timer)
    agent.destroy()
    stop()
    const force = setTimeout(() => child.kill('SIGKILL'), 5000)
    await closed
    clearTimeout(force)
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
    if (interrupted) throw Error('Benchmark interrupted')
  }
}

function memory(pid) {
  if (process.platform === 'linux') {
    const status = readFileSync('/proc/' + pid + '/status', 'utf8')
    return {
      RssKiB: Number(status.match(/VmRSS:\s+(\d+)/)[1]),
      PeakKiB: Number(status.match(/VmHWM:\s+(\d+)/)[1])
    }
  }
  if (process.platform === 'win32') {
    const line = execFileSync('tasklist', ['/fi', 'PID eq ' + pid, '/fo', 'csv', '/nh'], {
      encoding: 'utf8'
    })
    return { RssKiB: Number(line.split('","').at(-1).replace(/\D/g, '')) }
  }
  return { RssKiB: Number(execFileSync('ps', ['-o', 'rss=', '-p', String(pid)])) }
}

function indexStats(root) {
  const file = join(root, '.storybench/index.sqlite')
  if (!existsSync(file)) return null
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
        .all()
        .map((row) => row.name)
    )
    const result = { bytes: lstatSync(file).size }
    for (const name of ['productions', 'files', 'terms'])
      if (tables.has(name)) result[name] = db.prepare('SELECT count(*) AS n FROM ' + name).get().n
    return result
  } finally {
    db.close()
  }
}

export function summary(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const percentile = (p) => round(sorted[Math.ceil(sorted.length * p) - 1])
  return { n: sorted.length, p50: percentile(0.5), p95: percentile(0.95) }
}

function measurements() {
  const values = {}
  return {
    add(name, value) {
      ;(values[name] ??= []).push(value)
    },
    summarize() {
      return Object.fromEntries(Object.entries(values).map(([k, v]) => [k, summary(v)]))
    }
  }
}

// Compare semantic JSON across samples, opens and engines. Keep one snapshot per
// observation, including item order and navigation targets. Only clocks changed
// by the edit and the new ID assigned after a rename vary across replicas.
export function parity() {
  const expected = new Map()
  function observe(name, value, newId) {
    const json = JSON.stringify(value, (key, v) => {
      if (newId && v === newId) return '<new-id>'
      if (['updatedAt', 'createdAt', 'changedAt'].includes(key) && v !== fixtureTime && v) {
        assert(Number.isFinite(Date.parse(v)), name + ' invalid timestamp')
        return '<updated>'
      }
      if (!v || typeof v !== 'object' || Array.isArray(v)) return v
      return Object.fromEntries(
        Object.keys(v)
          .sort()
          .map((k) => [k, v[k]])
      )
    })
    if (!expected.has(name)) expected.set(name, json)
    else if (json !== expected.get(name)) {
      const before = expected.get(name)
      let i = 0
      while (before[i] === json[i]) i++
      const context = (text) => text.slice(Math.max(0, i - 55), i + 65)
      assert.fail(
        name + ' mismatch at offset ' + i + ': expected ' + context(before) + ', got ' + context(json)
      )
    }
  }
  return {
    observe,
    digest: () =>
      createHash('sha256')
        .update(JSON.stringify([...expected]))
        .digest('hex')
  }
}

export function checkChanges(rows, ids, revision) {
  assert.deepEqual(new Set(rows.map((p) => p.id)), ids, 'Unexpected change roster')
  assert.equal(rows.length, ids.size)
  for (const p of rows) assert.equal(p.revision, p.id === selected ? revision : 1, 'Revision of ' + p.id)
}

function checkCursor(cursor) {
  assert(Number.isSafeInteger(cursor) && cursor >= 0, 'Expected a nonnegative safe integer cursor')
}

export function checkCursorPoll(data, since, expected, originalPoll) {
  const { cursor, changes, reset } = data
  checkCursor(cursor)
  assert.equal(reset, false, 'Unexpected cursor reset')
  assert(Array.isArray(changes), 'Expected a changes array')
  assert(!Object.hasOwn(data, 'projects'), 'A cursor poll returned the full project roster')
  if (originalPoll) assert.deepEqual(data, originalPoll, 'Cursor replay differs from the original poll')
  if (!changes.length) {
    assert.equal(cursor, since, 'Cursor advanced without a change')
    return false
  }
  const details = () => JSON.stringify({ since, cursor, expected, changes })
  if (!expected) assert.fail('Unexpected changes during an idle poll ' + details())
  assert(cursor > since, 'Cursor did not advance after a change')
  const rows = [{ ...expected, removed: false, pages: assetPages }]
  // The paired fixture's parent stays at revision 1. Standalone productions have no picker.
  if (expected.parentId)
    rows.push({ id: expected.parentId, parentId: '', revision: 1, removed: false, pages: ['picker'] })
  assert.equal(changes.length, rows.length, 'Unexpected number of changed entities ' + details())
  for (const row of rows) {
    const change = changes.find((item) => item.id === row.id)
    assert(
      change && Array.isArray(change.pages),
      'Missing change or pages for ' + row.id + ' ' + details()
    )
    assert.deepEqual(
      { ...change, pages: [...change.pages].sort() },
      row,
      'Unexpected change for ' + row.id + ' ' + details()
    )
  }
  return true
}

export function checkCursorRevisions(projects, initial, { id, revision }) {
  const revisions = (rows) => new Map(rows.map((p) => [p.id, p.revision]))
  const expected = revisions(initial)
  expected.set(id, revision)
  assert.equal(projects.length, expected.size, 'Unexpected refreshed project count')
  assert.deepEqual(revisions(projects), expected, 'Unexpected refreshed project revisions')
}

export function checkSearch({ items, total }, count, targetId) {
  assert.equal(total, count)
  assert.equal(items.length, Math.min(30, count))
  assert.equal(new Set(items.map((item) => item.id)).size, items.length)
  if (targetId) {
    assert.equal(items[0].projectId, selected)
    assert.equal(items[0].id, targetId)
    assert.equal(items[0].targetId, targetId)
    assert.equal(items[0].view, targetId === selected + '-0' ? 'review' : 'assets')
  }
}

const search = (q, scope = '', status = '') => '/api/search?' + new URLSearchParams({ q, scope, status })
const media = (id) => '/media/' + selected + '/' + id

function searches({ projects, productions, filesPerProduction }) {
  return [
    ['fileHit', search(original.toUpperCase()), 1, asset],
    ['fileMiss', search(renamed), 0],
    ['feedbackHit', search('Reframe ' + selected), 1, selected + '-0'],
    ['feedbackMiss', search('Resolved-memo'), 0],
    ['common', search('Scene-'), productions * (filesPerProduction - 3)],
    ['substring', search('rb'), projects * 3],
    ['filtered', search('harbor', 'productions', 'published,consumed'), projects],
    ['videosConsumed', search('harbor', 'videos', 'consumed'), projects / 2],
    ['shortsPublished', search('harbor', 'shorts', 'published'), projects / 2],
    ['decksReview', search('harbor', 'decks', 'review'), projects],
    ['filteredMiss', search('harbor', 'decks', 'published'), 0]
  ]
}

// Join the fixture's active outputs as web/app.js and web/library.js do. No
// browser visit history, DOM, poster observer or archived entries in this trial.
function groupsFromState(state) {
  const outputs = Map.groupBy(state.projects, (p) => p.productionId)
  return state.projects
    .filter((p) => p.projectOnly)
    .map((parent) => {
      assert.equal(parent.production.id, parent.id)
      assert.deepEqual(
        parent.production.outputs.map((p) => p.id),
        parent.outputIds
      )
      // With no visits the first row in catalog order is the group's destination.
      const active = outputs.get(parent.id).map((row) => ({ ...row, href: '#p/' + row.id }))
      assert.deepEqual(new Set(active.map((row) => row.id)), new Set(parent.outputIds))
      return {
        owner: parent,
        name: parent.production.name,
        updatedAt: parent.updatedAt,
        active,
        retired: [],
        last: active[0],
        href: active[0].href
      }
    })
}

async function measureCursor(get, initial, config, root, add) {
  // Use the state response the browser would render. Do not fetch a later
  // baseline that could hide a write between the state GET and the first poll.
  let cursor = initial.cursor
  checkCursor(cursor)
  const poll = (since) => get(changesRoute + '?since=' + since)
  const snapshot = async (id = '') => JSON.parse((await get(homeRoute + id)).bytes)
  const timestamps = ({ projects }) =>
    new Map(
      projects.map(({ id, revision, updatedAt }) => {
        assert(Number.isFinite(Date.parse(updatedAt)), 'Invalid update timestamp for ' + id)
        return [id, { revision, updatedAt }]
      })
    )

  checkCursorPoll(JSON.parse((await poll(cursor)).bytes), cursor)
  for (let i = 0; i < config.samples; i++) {
    await delay(cursorIdleMs)
    const response = await poll(cursor)
    checkCursorPoll(JSON.parse(response.bytes), cursor)
    add('unchanged', response.ms)
  }
  const idle = await snapshot()
  assert.equal(idle.cursor, cursor, 'Idle state advanced the cursor')
  assert.deepEqual(timestamps(idle), timestamps(initial), 'Idle project revisions or timestamps changed')

  // The paired probes used the first production. Use a fresh asset near the
  // end of the same catalog so this cycle has its own mutations.
  const key = String(config.projects - 1).padStart(4, '0')
  const id = 'video-' + key
  const parentId = 'project-' + key
  const { folder } = initial.projects.find((p) => p.id === id)
  const originalName = 'Lighthouse-' + key + '.jpg'
  const renamedName = 'Sunrise-' + key + '.jpg'
  const path = (name) => join(root, folder, 'Assets', name)

  async function update(label, revision, name) {
    const since = cursor
    const expected = { id, parentId, revision }
    let data
    const start = clock()
    while (true) {
      const response = await poll(since)
      assert(response.end - start <= deadline, 'Cursor ' + label + ' detection timed out')
      data = JSON.parse(response.bytes)
      if (checkCursorPoll(data, since, expected)) {
        cursor = data.cursor
        add(label + 'Poll', response.ms)
        add(label + 'Detected', response.end - start)
        break
      }
      await delay(pollMs)
    }
    const refreshed = await snapshot(id)
    assert.equal(refreshed.cursor, cursor, 'Refreshed state has an unexpected cursor')
    checkCursorRevisions(refreshed.projects, initial.projects, expected)
    const project = refreshed.projects.find((p) => p.id === id)
    assert.equal(project.files.find((f) => f.path === 'Assets/' + name)?.size, edited.length)
    if (name === renamedName) assert(!project.files.some((f) => f.path === 'Assets/' + originalName))
    const replay = JSON.parse((await poll(since)).bytes)
    checkCursorPoll(replay, since, expected, data)
  }

  writeFileSync(path(originalName), edited)
  await update('edit', 2, originalName)
  renameSync(path(originalName), path(renamedName))
  await update('rename', 3, renamedName)
  checkCursorPoll(JSON.parse((await poll(cursor)).bytes), cursor)
}

async function trial(dir, command, config, ui, observe, result, cursorLatency) {
  const root = join(dir, 'Library')
  const home = join(dir, 'Home')
  mkdirSync(home)
  const { ids, assets } = fixture(root, config, ui)
  const { add } = result.latency
  let liveId
  const routes = searches(config)
  const detail = homeRoute + selected
  const record = (label, response) => {
    add(label, response.ms)
    result.bytes[label] = response.bytes.length
  }
  function state(bytes, revision, full = false, newId) {
    const state = JSON.parse(bytes)
    const { projects, warnings } = state
    assert.deepEqual(warnings, [])
    checkChanges(projects, ids, revision)
    assert.equal(
      projects.reduce((sum, p) => sum + p.stats.files, 0),
      config.files
    )
    for (const p of projects) {
      const count = p.projectOnly ? 1 : config.filesPerProduction
      assert.equal(p.stats.files, count)
      assert.equal(
        p.files.length,
        full && [owner, selected].includes(p.id) ? count : 0,
        'Expansion of ' + p.id
      )
      if (!p.projectOnly) assert.equal(p.stats.feedback.openFeedback, 1)
    }
    const p = projects.find((p) => p.id === selected)
    if (full) {
      const file = p.files.find((f) => f.id === (newId ?? asset))
      assert.equal(file.path, 'Assets/' + (revision === 4 ? offline : newId ? renamed : original))
      assert.equal(file.size, revision === 1 ? 4096 : edited.length)
      assert.equal(
        p.stats.bytes,
        p.files.reduce((sum, f) => sum + f.size, 0)
      )
      assert.equal(p.notes[0].fileId, selected + '-0')
      if (newId) assert(!p.files.some((f) => f.id === asset))
    }
    observe((full ? 'selected' : 'home') + revision, projects, newId)
    return state
  }
  async function changes(get, revision, label) {
    const response = await get(changesRoute)
    if (label) record(label, response)
    const rows = JSON.parse(response.bytes).projects
    checkChanges(rows, ids, revision)
    observe('changes' + revision, rows)
  }
  async function find(get, [name, path, count, targetId], timed) {
    const response = await get(path)
    if (timed) record(name, response)
    const data = JSON.parse(response.bytes)
    checkSearch(data, count, targetId)
    observe(name, data)
  }
  async function refresh(get, revision, timed) {
    const response = await get(detail)
    if (timed) record('editRefresh', response)
    state(response.bytes, revision, true)
    await find(get, routes[0])
    await find(get, routes[2])
    assert.deepEqual((await get(media(asset))).bytes, edited)
  }
  async function detect(get, label, revision) {
    const start = clock()
    let polls = 0
    while (true) {
      const response = await get(changesRoute)
      if (!polls++) record(label + 'FirstPoll', response)
      const rows = JSON.parse(response.bytes).projects
      const changed = rows.some((p) => p.id === selected && p.revision !== revision - 1)
      checkChanges(rows, ids, changed ? revision : revision - 1)
      assert(response.end - start <= deadline, label + ' detection timed out')
      if (changed) {
        observe('changes' + revision, rows)
        add(label + 'Detected', response.end - start)
        result.polls.add(label, polls)
        return
      }
      await delay(pollMs)
    }
  }
  async function verifyRename(get, revision, from, to, oldId) {
    const label = revision === 3 ? 'live' : 'offline'
    await find(get, [label + 'OldPath', search(from), 0])
    const response = await get(search(to))
    record(label + 'RenamedHit', response)
    const match = JSON.parse(response.bytes)
    const newId = match.items[0]?.id
    assert.match(newId, /^[a-zA-Z0-9_-]{1,128}$/)
    assert.notEqual(newId, oldId)
    checkSearch(match, 1, newId)
    assert.equal(match.items[0].path, 'Assets/' + to)
    observe(label + 'RenamedHit', match, newId)
    state((await get(detail)).bytes, revision, true, newId)
    await get(media(oldId), 404)
    assert.deepEqual((await get(media(newId))).bytes, edited)
    return newId
  }
  async function open(kind, run) {
    await serve(command, home, root, async ({ get, pid, first, ready, open }) => {
      add(kind + 'Ready', ready)
      add(kind + 'Open', open)
      record(kind + 'Home', first)
      const revision = { cold: 1, warm: 2, rename: 4 }[kind]
      const initial = state(first.bytes, revision)
      await run(get, initial)
      for (const [k, v] of Object.entries(memory(pid))) result.memory.add(kind + k, v)
      if (kind === 'rename' && cursorLatency) {
        result.index = indexStats(root)
        await measureCursor(get, initial, config, root, cursorLatency.add)
      }
    })
  }
  await open('cold', async (get, initial) => {
    const groups = groupsFromState(initial)
    for (let i = 0; i <= config.samples; i++) {
      const home = await get(homeRoute)
      const production = await get(detail)
      if (i) {
        record('home', home)
        record('selected', production)
      }
      state(home.bytes, 1)
      state(production.bytes, 1, true)
      await changes(get, 1, i && 'changes')
      for (const [scope, query, hit] of [
        ['projects', 'atlas 0000', true],
        ['projects', 'atlas 9999', false],
        ['productions', 'voyage 0000', true],
        ['productions', 'voyage 9999', false]
      ]) {
        const name = 'ui' + (scope === 'projects' ? 'Project' : 'Production') + (hit ? 'Hit' : 'Miss')
        const start = clock()
        const { rows } = ui.browse(groups, { scope, query })
        const elapsed = clock() - start
        if (i) add(name, elapsed)
        assert.equal(rows.length, Number(hit))
        if (hit) {
          assert.equal(rows[0].group.owner.id, owner)
          if (scope === 'productions') assert.equal(rows[0].item.id, selected)
        }
        observe(
          name,
          rows.map(({ group, item }) => [group.href, item?.href])
        )
      }
      for (const route of routes) await find(get, route, i)
    }
    assert.deepEqual((await get(media(asset))).bytes, Buffer.alloc(4096, 65))
    writeFileSync(join(assets, original), edited)
    await detect(get, 'edit', 2)
    await refresh(get, 2, true)
  })
  await open('warm', async (get) => {
    await changes(get, 2)
    await refresh(get, 2, false)
    await find(get, routes[1])
    renameSync(join(assets, original), join(assets, renamed))
    await detect(get, 'rename', 3)
    liveId = await verifyRename(get, 3, original, renamed, asset)
  })
  renameSync(join(assets, renamed), join(assets, offline))
  await open('rename', async (get) => {
    await changes(get, 4)
    await verifyRename(get, 4, renamed, offline, liveId)
    await find(get, ['originalGone', search(original), 0])
    await find(get, routes[2])
  })
  const stats = cursorLatency ? result.index : indexStats(root)
  if (stats?.files !== undefined) assert.equal(stats.files, config.files)
  if (stats?.terms !== undefined) assert.equal(stats.terms, config.files)
  if (stats?.productions !== undefined) assert.equal(stats.productions, ids.size)
  result.index = stats
}

export async function benchmark(config) {
  const native = resolve(
    process.env.STORYBENCH_BIN ||
      join(target, 'debug', process.platform === 'win32' ? 'storybench.exe' : 'storybench')
  )
  if (!config.legacyOnly) accessSync(native, constants.X_OK)
  mkdirSync(target, { recursive: true })
  const dir = mkdtempSync(join(target, 'library-bench-'))
  try {
    const ui = await baseline(dir)
    const commands = { legacy: [process.execPath, ui.cli] }
    if (!config.legacyOnly) commands.native = [native]
    const results = {}
    const cursorLatency = measurements()
    const { observe, digest } = parity()
    const names = Object.keys(commands)
    for (let i = 0; i < config.opens; i++) {
      for (const name of i % 2 ? [...names].reverse() : names) {
        const run = mkdtempSync(join(dir, name + '-'))
        const result = (results[name] ??= {
          latency: measurements(),
          memory: measurements(),
          polls: measurements(),
          bytes: {}
        })
        try {
          await trial(
            run,
            commands[name],
            config,
            ui,
            observe,
            result,
            name === 'native' && cursorLatency
          )
        } catch (error) {
          throw new Error(name + ' trial ' + (i + 1) + ': ' + error.message, { cause: error })
        } finally {
          rmSync(run, { recursive: true, force: true })
        }
      }
    }
    for (const result of Object.values(results)) {
      result.ms = result.latency.summarize()
      delete result.latency
      result.memory = result.memory.summarize()
      result.polls = result.polls.summarize()
    }
    const nativeOverLegacy = {}
    if (results.native) {
      for (const [label, { p50, p95 }] of Object.entries(results.legacy.ms)) {
        if (label.startsWith('ui')) continue
        const other = results.native.ms[label]
        nativeOverLegacy[label] = { p50: round(other.p50 / p50), p95: round(other.p95 / p95) }
      }
    }
    return {
      host: {
        platform: process.platform,
        kernel: release(),
        arch: process.arch,
        cpu: cpus()[0]?.model,
        node: process.version
      },
      baseline: { version: '3.19.0', revision },
      ...(!config.legacyOnly && {
        native: {
          target: '4.0.0',
          binary: basename(native),
          sha256: createHash('sha256').update(readFileSync(native)).digest('hex')
        }
      }),
      config,
      thresholds: { mismatches: 0, editDeadlineMs: deadline, pollMs },
      correctness: { digest: digest(), compared: !config.legacyOnly, mismatches: 0 },
      results,
      ...(!config.legacyOnly && { nativeOverLegacy, nativeCursor: { ms: cursorLatency.summarize() } })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await benchmark(options(process.argv.slice(2)))))
  } catch (error) {
    console.error(JSON.stringify({ error: error.message.slice(0, 1000) }))
    process.exitCode = 1
  }
}
