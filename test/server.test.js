import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { crc32 } from 'node:zlib'
import { start } from '../lib/server.js'
import { directoryLink, windows } from './test-platform.js'

async function localServer(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'storybench-http-'))
  let server
  t.after(async () => {
    if (server) {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    }
    await fs.rm(root, { recursive: true, force: true })
  })
  const instance = await start(root)
  server = instance.server
  assert.equal(server.address().address, '127.0.0.1')
  const url = instance.url
  const get = (route, options) => fetch(url + route, options)
  const post = (route, data, headers = {}) =>
    get('/api/' + route, {
      method: 'POST',
      headers: { 'X-Storybench': '1', Origin: url, ...headers },
      body: typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data)
    })
  async function create(name = 'Demo') {
    const response = await post('create', { name, template: 'walkthrough' })
    assert.equal(response.status, 200)
    return response.json()
  }
  async function add(id, kind, name, bytes) {
    const query = new URLSearchParams({ kind, name, mode: 'video' })
    const response = await post('add/' + id + '?' + query, bytes)
    assert.equal(response.status, 200)
    return response.json()
  }
  return { root, url, get, post, add, create, store: instance.store }
}

test('HTML folder uploads require the local app and keep multipart paths intact', async (t) => {
  const { get, url, create, store } = await localServer(t)
  const { id } = await create()
  const upload = (body, origin = url) =>
    get('/api/html-folder/' + id, {
      method: 'POST',
      headers: { 'X-Storybench': '1', Origin: origin },
      body
    })
  const data = new FormData()
  data.append('files', new Blob(['<h1>Tour</h1>']), 'Map #1/index.htm')
  data.append('files', new Blob(['body {}']), 'Map #1/styles/base.css')
  assert.equal((await upload(data, 'null')).status, 403)
  assert.equal((await upload('index.html')).status, 400)
  const response = await upload(data)
  assert.equal(response.status, 200)
  assert.equal((await response.json()).folder, 'Assets/Map #1')
  assert.deepEqual((await store.get(id)).files.map((f) => f.path).sort(), [
    'Assets/Map #1/index.htm',
    'Assets/Map #1/styles/base.css'
  ])
})

test('Loopback app restricts the host, origin, methods and mutation headers', async (t) => {
  const { get, post, url, store } = await localServer(t)
  assert.deepEqual(await (await get('/api/identity')).json(), {
    app: 'storybench-next',
    root: store.root
  })
  const index = await get('/')
  assert.equal(index.status, 200)
  assert.match(index.headers.get('content-type'), /text\/html/)
  assert.match(index.headers.get('content-security-policy'), /frame-ancestors 'none'/)
  assert.equal(index.headers.get('cross-origin-resource-policy'), 'same-origin')
  assert.equal(index.headers.get('x-content-type-options'), 'nosniff')
  await index.text()
  const wrongHost = await new Promise((resolve, reject) => {
    http
      .get(url + '/api/state', { headers: { Host: 'wrong.invalid' } }, (response) => {
        response.resume()
        resolve(response.statusCode)
      })
      .on('error', reject)
  })
  assert.equal(wrongHost, 403)
  const change = { name: 'Must not be created' }
  assert.equal((await post('create', change, { Origin: 'https://other.invalid' })).status, 403)
  assert.equal((await get('/api/create', { method: 'POST', body: JSON.stringify(change) })).status, 403)
  assert.equal((await get('/api/state', { method: 'DELETE' })).status, 405)
  assert.equal((await post('create', '{bad-json')).status, 400)
  assert.equal((await get('/lib/store.js')).status, 404)
  assert.equal((await get('/api/missing')).status, 404)
  assert.deepEqual((await (await get('/api/state')).json()).projects, [])
})

test('Two clients saving one revision produce one success and one conflict', async (t) => {
  const { get, post, create } = await localServer(t)
  const { id, revision } = await create()
  const writes = await Promise.all(
    ['A', 'B'].map((brief) => post('update/' + id, { revision, patch: { brief } }))
  )
  assert.deepEqual(writes.map((r) => r.status).sort(), [200, 409])
  const p = (await (await get('/api/state')).json()).projects[0]
  assert.equal(p.revision, revision + 1)
  assert.equal(p.brief, writes[0].ok ? 'A' : 'B')
  const history = await (await get('/api/history/' + id)).json()
  assert.equal(history.at(-1).revision, p.revision)
  assert.equal(history.at(-1).actor, 'user')
})

test('Projects expose one roster and protect the shared brief and asset copy routes', async (t) => {
  const { get, post, add, store } = await localServer(t)
  const project = await (await post('create', { name: 'Atlas', projectOnly: true })).json()
  const production = await (await post('output/' + project.id, { name: 'Tour', mode: 'slides' })).json()
  const route = 'project-brief/' + project.id
  const edit = { brief: 'Show the route.', previous: '' }
  assert.equal((await post(route, edit, { Origin: '' })).status, 403)
  assert.equal((await post('project-brief/' + production.id, edit)).status, 400)
  assert.equal((await get('/api/project-brief/' + production.id)).status, 400)
  assert.deepEqual(await (await get('/api/' + route)).json(), { brief: '' })
  assert.deepEqual(await (await post(route, edit)).json(), { brief: edit.brief })
  const file = path.join(store.projectFolder(project.id), 'PROJECT.md')
  assert.equal(await fs.readFile(file, 'utf8'), edit.brief)
  await fs.writeFile(file, 'Independent edit')
  assert.equal((await post(route, { brief: 'Lost', previous: edit.brief })).status, 409)
  assert.deepEqual(await (await get('/api/' + route)).json(), { brief: 'Independent edit' })

  const image = await add(project.id, 'asset', 'Map.png', 'Project image')
  const copy = 'copy-asset/' + production.id
  const input = { fileId: image.id, revision: production.revision }
  assert.equal((await post(copy, input, { Origin: '' })).status, 403)
  const result = await (await post(copy, input)).json()
  assert.equal((await post(copy, input)).status, 409)
  assert.equal(await (await get('/media/' + production.id + '/' + result.id)).text(), 'Project image')
  const { projects } = await (await get('/api/state?project=' + production.id)).json()
  const owner = projects.find((p) => p.id === project.id)
  assert.deepEqual(
    owner.production.outputs.map((p) => p.id),
    [production.id]
  )
  assert.deepEqual(
    owner.files.map((file) => file.id),
    [image.id]
  )
  assert.equal(projects.find((p) => p.id === production.id).production, undefined)
})

test('Media supports seeking, suffixes, HEAD, downloads and sandboxed user content', async (t) => {
  const { get, post, create, add } = await localServer(t)
  const { id } = await create()
  const f = await add(id, 'draft', 'Draft #1.mp4', '0123456789')
  const media = '/media/' + id + '/' + f.id
  const head = await get(media, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('accept-ranges'), 'bytes')
  assert.equal(head.headers.get('content-type'), 'video/mp4')
  assert.equal(head.headers.get('content-length'), '10')
  assert.equal(await head.text(), '')
  for (const [range, contentRange, text] of [
    ['2-5', '2-5', '2345'],
    ['-2', '8-9', '89'],
    ['8-', '8-9', '89'],
    ['8-12', '8-9', '89']
  ]) {
    const res = await get(media, { headers: { range: 'bytes=' + range } })
    assert.equal(res.status, 206)
    assert.equal(res.headers.get('content-range'), 'bytes ' + contentRange + '/10')
    assert.equal(await res.text(), text)
  }
  for (const range of ['10-', '4-3', '-', '0-1,4-5']) {
    assert.equal((await get(media, { headers: { range: 'bytes=' + range } })).status, 416)
  }
  const download = await get(media + '?download')
  assert.match(download.headers.get('content-disposition'), /attachment;.*Draft%20%231.mp4/)
  assert.equal(await download.text(), '0123456789')
  const html = await add(id, 'asset', 'review.html', '<p>Review</p>')
  const page = await get('/media/' + id + '/' + html.id)
  assert.equal(page.headers.get('content-type'), 'application/octet-stream')
  assert.match(page.headers.get('content-disposition'), /^attachment/)
  assert.match(page.headers.get('content-security-policy'), /sandbox/)
  assert.equal((await get('/media/' + id + '/unknown')).status, 404)
  assert.equal((await post('add/' + id + '?kind=work&name=..%2Finvalid', 'test')).status, 400)
})

// Walk the central directory and check each uncompressed entry's bytes and
// checksum. No external unzip process or writes to the downloads folder.
function unzipStored(zip) {
  const trailer = zip.length - 22
  assert.equal(zip.readUInt32LE(trailer), 0x06054b50)
  const count = zip.readUInt16LE(trailer + 10)
  let position = zip.readUInt32LE(trailer + 16)
  const result = new Map()
  for (let i = 0; i < count; i++) {
    assert.equal(zip.readUInt32LE(position), 0x02014b50)
    assert.equal(zip.readUInt16LE(position + 10), 0)
    const length = zip.readUInt32LE(position + 24)
    const nameLength = zip.readUInt16LE(position + 28)
    const name = zip.toString('utf8', position + 46, position + 46 + nameLength)
    const local = zip.readUInt32LE(position + 42)
    assert.equal(zip.readUInt32LE(local), 0x04034b50)
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
    const bytes = zip.subarray(start, start + length)
    assert.equal(crc32(bytes), zip.readUInt32LE(position + 16))
    result.set(name, bytes)
    position += 46 + nameLength + zip.readUInt16LE(position + 30) + zip.readUInt16LE(position + 32)
  }
  assert.equal(position, trailer)
  assert.equal(result.size, count)
  return result
}

test('ZIP includes exactly the selected files in project-relative folders', async (t) => {
  const { get, create, add } = await localServer(t)
  const { id } = await create('Feature demo')
  const a = Buffer.from([255, 0, 1, 2, 20, 255])
  const b = Buffer.from('Chapters and captions')
  const cut = await add(id, 'release', 'Demo.mp4', a)
  const captions = await add(id, 'release', 'Français.txt', b)
  await add(id, 'source', 'Private.mp4', 'private')
  const other = await add((await create('Other')).id, 'release', 'Other.mp4', 'other')
  const route = '/api/zip/' + id + '?id=' + cut.id + '&id='
  assert.equal((await get(route + other.id)).status, 400)
  const response = await get(route + captions.id)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/zip')
  assert.match(response.headers.get('content-disposition'), /Feature%20demo.zip/)
  const entries = unzipStored(Buffer.from(await response.arrayBuffer()))
  assert.deepEqual(
    entries,
    new Map([
      [cut.path, a],
      [captions.path, b]
    ])
  )
})

test('A changed cleanup preview cannot remove files and re-confirmation respects pins', async (t) => {
  const { get, post, create, add, root } = await localServer(t)
  const { id, folder } = await create()
  const keep = await add(id, 'work', 'keep.txt', 'keep')
  const discard = await add(id, 'work', 'discard.txt', 'discard')
  assert.equal((await post('configure', { policy: { workDays: 0, automatic: false } })).status, 200)
  const first = await (await get('/api/cleanup')).json()
  assert.equal(first.bytes, 11)
  assert.equal((await post('pin/' + id, { fileId: keep.id, pinned: true })).status, 200)
  assert.equal((await post('clean', { digest: first.digest })).status, 409)
  assert.equal(await fs.readFile(path.join(root, folder, discard.path), 'utf8'), 'discard')
  const next = await (await get('/api/cleanup')).json()
  assert.deepEqual(
    next.items.map((x) => x.fileId),
    [discard.id]
  )
  const removed = await post('clean', { digest: next.digest })
  assert.equal(removed.status, 200)
  assert.equal((await removed.json()).bytes, 7)
  assert.equal(await fs.readFile(path.join(root, folder, keep.path), 'utf8'), 'keep')
  await assert.rejects(fs.access(path.join(root, folder, discard.path)), { code: 'ENOENT' })
})

test('Reference uploads stream within scope and removal leaves the original bytes', async (t) => {
  const { get, post, create, root } = await localServer(t)
  const { id } = await create()
  const metadata = { role: 'example', title: 'Accent colours', instructions: 'Use only the headings 🎨' }
  const bytes = Buffer.from('local sample')
  const query = new URLSearchParams({ name: 'Guide.pdf', ...metadata })
  const res = await post('reference-upload?' + query, bytes)
  assert.equal(res.status, 200)
  const ref = await res.json()
  assert.equal(ref.instructions, metadata.instructions)
  assert.equal((await get('/reference/' + id + '/' + ref.id)).status, 404)
  const path = '/reference/global/' + ref.id
  const range = await get(path, { headers: { Range: 'bytes=2-5' } })
  assert.equal(range.status, 206)
  assert.equal(await range.text(), 'cal ')
  assert.deepEqual((await (await get('/api/changes')).json()).referenceVersions, [ref.version])
  const request = (action, input = ref) => post('reference', { action, input })
  assert.equal((await request('analyze')).status, 400)
  assert.equal((await request('add', { ...metadata, url: 'file:///local' })).status, 400)
  assert.equal((await request('remove')).status, 200)
  assert.equal((await get(path)).status, 404)
  assert.deepEqual(await fs.readFile(root + '/' + ref.path), bytes)
  assert.deepEqual((await (await get('/api/state')).json()).detached, { files: 1, bytes: bytes.length })
})

test('Decisions follow proposal versions even if an agent and the browser overlap', async (t) => {
  const { get, post, store } = await localServer(t)
  const ref = await store.reference(null, 'add', {
    role: 'requirement',
    title: 'Brand',
    url: 'https://example.invalid/brand'
  })
  const ready = await (await post('reference', { action: 'prepare', input: ref })).json()
  const source = await store.reference(null, 'analyze', { ...ready, findings: 'Use teal' }, 'agent')
  const proposal = await store.propose(null, {
    summary: 'Match headings',
    style: { visuals: 'Teal' },
    sources: [{ id: source.id, version: source.version }]
  })
  const changes = async () => (await get('/api/changes')).json()
  assert.equal((await changes()).proposalId, proposal.id)
  assert.equal((await post('reference', { action: 'prepare', input: source })).status, 200)
  assert.equal((await changes()).stale, true)
  assert.equal((await post('decision', { proposalId: proposal.id, action: 'approve' })).status, 409)
  assert.notEqual((await store.list()).style.visuals, 'Teal')
  assert.equal((await post('decision', { proposalId: proposal.id, action: 'dismiss' })).status, 200)
  assert.equal((await changes()).proposalId, undefined)
})

test('Sample deck playback has its own origin, exact runtime and only the draft resources', async (t) => {
  const { root, get, post, url } = await localServer(t)
  const p = await (await post('sample', {})).json()
  assert.equal(p.beats.length, 3)
  assert.ok(p.beats.every((b) => b.speakerNotes && b.visualIdea))
  const f = p.files.find((f) => f.name === 'index.html')
  assert.equal(f.mode, 'slides')
  const dir = root + '/' + p.folder + '/' + f.path.slice(0, -10)
  const endpoint = '/api/deck/' + p.id + '/' + f.id
  const runtime = dir + 'deck.js'
  await fs.writeFile(runtime, (await fs.readFile(runtime, 'utf8')).replace(/\r?\n/g, '\r\n'))
  const view = await (await get(endpoint)).json()
  const origin = new URL(view.url).origin
  assert.notEqual(origin, url)
  const deck = await fetch(view.url)
  assert.equal(deck.status, 200)
  assert.ok(deck.headers.get('content-security-policy').includes("script-src 'self';"))
  assert.match(await deck.text(), /storybench-bridge.js/)
  assert.equal((await fetch(origin + '/api/state')).status, 404)
  assert.equal((await fetch(new URL('presenter.html', view.url))).status, 200)
  assert.equal((await fetch(new URL('README.txt', view.url))).status, 404)
  assert.equal((await fetch(new URL('deck.css', view.url), { method: 'POST' })).status, 404)
  const asset = new URL('deck.css', view.url)
  assert.equal((await fetch(asset)).status, 200)
  await fs.unlink(dir + 'deck.css')
  if (windows) await fs.symlink(root, dir + 'deck.css', directoryLink)
  else await fs.symlink(root + '/' + p.folder + '/.storybench.json', dir + 'deck.css')
  assert.equal((await fetch(asset)).status, 404)
  const raw = await get('/media/' + p.id + '/' + f.id)
  assert.equal(raw.headers.get('content-type'), 'application/octet-stream')
  await fs.writeFile(dir + 'deck.js', '// modified engine')
  assert.equal((await get(endpoint)).status, 400)
  assert.equal((await get('/poster/' + p.id + '/' + f.id)).status, 400)
  const prior = await (await fetch(new URL('deck.js', view.url))).text()
  assert.match(prior, /window.Deck/)
})

test('Deck membership, stage metadata and dependency freshness survive ordinary project updates', async (t) => {
  const { post, get, root, store } = await localServer(t)
  const p = await (await post('sample', {})).json()
  const f = p.files.find((f) => f.name === 'index.html')
  const note = {
    slide: 2,
    slideKey: 'route',
    stage: 2,
    stageLabel: 'Fern Pass',
    fileId: f.id,
    text: 'Hold a moment longer.'
  }
  for (const patch of [{ stage: 0 }, { stage: 2.5 }, { slide: undefined }, { slideKey: '' }]) {
    await assert.rejects(store.update(p.id, { notes: [{ ...note, ...patch }] }))
  }
  const saved = await store.update(p.id, { notes: [note] })
  const link = '/api/zip/' + p.id + '?deck=' + f.id + '&revision=' + saved.revision
  const first = await get(link)
  assert.equal(first.status, 200)
  const zip = Buffer.from(await first.arrayBuffer())
  assert.ok(zip.includes('presenter.html'))
  assert.ok(!zip.includes('deck.json'))
  const css = p.files.find((x) => x.name === 'deck.css')
  await fs.appendFile(root + '/' + p.folder + '/' + css.path, '\n/* layout changed */')
  const after = await store.get(p.id)
  assert.ok(after.files.find((r) => r.id === f.id).changedAt)
  assert.equal(after.notes[0].stage, 2)
  assert.equal((await get(link)).status, 409)
  const second = await store.createSample()
  assert.notEqual(second.folder, p.folder)
})

test('Draft and package actions check revisions and ZIP contains only the release copies', async (t) => {
  const { get, post, add, create, store } = await localServer(t)
  const { id } = await create()
  const draft = await add(id, 'draft', 'launch.mp4', 'movie')
  const cover = await add(id, 'asset', 'cover.jpg', 'cover')
  const {
    notes: [note],
    revision
  } = await store.update(id, { notes: [{ fileId: draft.id, text: 'Cut intro' }] })
  const addressed = await post('address/' + id, { noteId: note.id, addressed: true, revision })
  assert.equal((await addressed.json()).addressed, true)
  const save = {
    fileId: draft.id,
    revision,
    patch: {
      format: 'long',
      title: 'Launch'
    }
  }
  assert.equal((await post('deliverable/' + id, save)).status, 409)
  save.revision++
  assert.equal((await post('deliverable/' + id, save)).status, 200)
  assert.equal((await post('release/' + id, save)).status, 409)
  const staged = await (await post('release/' + id, { fileId: draft.id })).json()
  const file = await (
    await post('deliverable/' + id, {
      fileId: staged.id,
      revision: (await store.get(id)).revision,
      patch: { description: 'My demo', thumbnailIds: [cover.id], thumbnailId: cover.id }
    })
  ).json()
  const query = new URLSearchParams(
    [file.id, file.thumbnailId, file.descriptionId, file.titlesId].map((key) => ['id', key])
  )
  const res = await get('/api/zip/' + id + '?' + query)
  assert.equal(res.status, 200)
  const zip = unzipStored(Buffer.from(await res.arrayBuffer()))
  assert.deepEqual(
    zip,
    new Map([
      ['Release/Video/Launch/launch.mp4', Buffer.from('movie')],
      ['Release/Video/Launch/cover.jpg', Buffer.from('cover')],
      ['Release/Video/Launch/titles.txt', Buffer.from('Launch')],
      ['Release/Video/Launch/description.txt', Buffer.from('My demo')]
    ])
  )
})

test('Publish deck stages a complete versioned slide ZIP locally, rejecting stale or unsupported drafts', async (t) => {
  const { post, store, root, get } = await localServer(t)
  const p = await store.createSample()
  const file = p.files.find((f) => f.name === 'index.html')
  const publish = (revision, headers) =>
    post('publish-deck/' + p.id, { fileId: file.id, revision }, headers)
  assert.equal((await publish(p.revision, { Origin: '' })).status, 403)
  assert.equal((await publish()).status, 400)
  const first = await publish(p.revision)
  assert.equal(first.status, 200)
  const release = await first.json()
  assert.equal(release.mode, 'slides')
  assert.equal(release.kind, 'release')
  assert.equal(release.sourceId, file.id)
  assert.match(release.path, /^Release\/Slides\/[^/]+\.zip$/)
  const bytes = Buffer.from(await (await get('/media/' + p.id + '/' + release.id)).arrayBuffer())
  for (const name of ['index.html', 'deck.js', 'presenter.html', 'presenter.js', 'deck.css'])
    assert.ok(bytes.includes(name))
  assert.ok(!bytes.includes('storybench-bridge.js'))
  assert.ok(!bytes.includes('deck.json'))
  assert.equal((await publish(p.revision)).status, 409)
  const next = await publish((await store.get(p.id)).revision)
  assert.equal(next.status, 200)
  assert.notEqual((await next.json()).path, release.path)
  assert.deepEqual(await fs.readFile(path.join(root, p.folder, release.path)), bytes)
  const script = path.join(root, p.folder, path.dirname(file.path), 'deck.js')
  const revision = (await store.get(p.id)).revision
  await fs.appendFile(script, '// different')
  assert.equal((await publish(revision)).status, 409)
  assert.equal((await publish((await store.get(p.id)).revision)).status, 400)
  assert.equal((await store.get(p.id)).files.filter((f) => f.kind === 'release').length, 2)
})
