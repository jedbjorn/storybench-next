import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { start, command, prefix, connect } from './app.mjs'
import { contracts } from './matrix.mjs'
import { changes, immediateImports, videoGuide } from './compare/native.mjs'

const native = process.env.PARITY_ENGINE === 'native'

const { PARITY_DIR: dir, PARITY_SUITE: suite } = process.env
const root = join(dir, 'Demo library')
const observations = {}
const routes = new Set()
let app
const sessions = []
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const fixturePNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
)

async function mcp(...args) {
  const session = await connect(root, ...args)
  sessions.push(session.client)
  return session
}
async function request(path, data, status = 200, origin = true) {
  const method = data === undefined ? 'GET' : 'POST'
  const headers = { 'X-Storybench': '1' }
  if (origin) headers.Origin = app.url
  const body = data instanceof FormData || Buffer.isBuffer(data) ? data : JSON.stringify(data)
  const response = await fetch(app.url + '/api/' + path, {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(20000),
    redirect: 'manual'
  })
  const result = await response.json()
  assert.equal(response.status, status, method + ' ' + path + ' ' + JSON.stringify(result).slice(0, 400))
  if (status >= 400) assert.equal(typeof result.error, 'string')
  routes.add(method + ' ' + path.split(/[/?]/)[0])
  return result
}
async function cli() {
  function run(args, code = 0) {
    const res = spawnSync(command, [...prefix, ...args, '--root', root], {
      encoding: 'utf8',
      timeout: 15000
    })
    assert.equal(res.status, code, res.error?.message ?? res.stderr)
    return code ? res.stderr : res.stdout.trim()
  }
  for (const key of ['help', '--help', '-h']) {
    const help = run([key])
    for (const option of ['serve', 'frame', 'mcp', 'skills', '--open', '--port', '--root', root])
      assert(help.includes(option), option)
  }
  assert.match(run(['unknown'], 1), /Unknown command/)
  assert.match(run(['frame'], 1), /Provide --project ID --note ID/)
  await request('updates', { action: 'check' }, 403, false)
  const invalid = await fetch(app.url + '/oauth/callback?state=expired', { redirect: 'manual' })
  assert.equal(invalid.status, 403)
  observations.callback = await invalid.json()
  const opened = join(dir, 'opened')
  const reuse = run(['serve', '--open', '--port', new URL(app.url).port])
  assert(reuse.includes(app.url) && reuse.includes(root) && !reuse.includes('Ctrl+C'))
  assert.deepEqual(await request('open', {}), { ok: true })
  for (let n = 0; n < 100; n++) {
    if (existsSync(opened) && readFileSync(opened, 'utf8').trim().split('\n').length === 2) break
    await delay(20)
  }
  assert.deepEqual(readFileSync(opened, 'utf8').trim().split('\n').sort(), [app.url, root].sort())
  const files = run(['skills']).split('\n')
  assert.deepEqual(
    files,
    ['video', 'slides'].map((kind) => join(root, '.opencode/skills/storybench-' + kind + '/SKILL.md'))
  )
  assert.equal(run(['skills']), files.join('\n'))
  observations.skills = files.map((file, index) =>
    hash(native && index === 0 ? videoGuide(file) : readFileSync(file))
  )
  writeFileSync(files[0], 'custom')
  assert.match(run(['skills'], 1), /Preserving existing file/)
  assert.equal(readFileSync(files[0], 'utf8'), 'custom')
  const { client, call } = await mcp()
  const names = (await client.listTools()).tools.map((t) => t.name).sort()
  for (const tool of [
    'workspace_admin',
    'workspace_overview',
    'project_context',
    'pipeline_skill',
    'register_artifact',
    'video_ingest',
    'delegate_task'
  ])
    assert(names.includes(tool), tool)
  const overview = await call('workspace_overview', {})
  assert.equal(overview.root, root)
  assert.equal(overview.total, 0)
  observations.tools = names
  observations.templates = overview.templates
}

async function administration() {
  const { admin, client } = await mcp('library', 'library')
  assert.deepEqual(
    (await client.listTools()).tools.map((t) => t.name),
    ['workspace_admin']
  )
  const { projectId } = await admin('create_project', { name: 'Garden', brief: 'For beginners' })
  const other = await admin('create_project', { name: 'Elsewhere' })
  const { admin: inside, client: bound } = await mcp(projectId, 'project')
  const operations = (await bound.listTools()).tools[0].inputSchema.properties.operation.enum
  assert(!operations.includes('create_project'))
  for (const operation of operations) assert.equal((await inside(operation)).inputSchema.type, 'object')
  await assert.rejects(inside('project', { projectId: other.projectId }))
  assert.equal((await inside('project', {})).brief, 'For beginners')
  await inside('save_brief', { previous: 'For beginners', brief: 'For chefs' })
  await assert.rejects(inside('save_brief', { previous: 'For beginners', brief: 'Stale' }), /changed/)
  assert.deepEqual(await request('project-brief/' + projectId), { brief: 'For chefs' })
  const batch = await inside('create_productions', {
    items: [
      { name: 'Basil', mode: 'video' },
      { name: 'Basil', mode: 'video' },
      { name: 'Mint', mode: 'slides' }
    ]
  })
  assert.equal(batch.failed, 1)
  const { productionId } = batch.items[0]
  const file = await request('inbox/' + projectId + '?name=plan.txt', Buffer.from('plan'))
  assert.equal(file.size, 4)
  assert.deepEqual((await inside('inbox', {})).items, [file])
  const items = [{ id: file.id, productionId, kind: 'asset' }]
  assert.equal((await inside('import_files', { items })).imported, 1)
  assert.equal((await inside('import_files', { items })).duplicates, 1)
  const production = await app.store.get(productionId)
  assert.equal(readFileSync(join(root, production.folder, production.files[0].path), 'utf8'), 'plan')
  const rename = { previous: 'Garden', name: 'Herbs' }
  const route = 'production/' + productionId
  assert.deepEqual(await request(route, rename), { id: projectId, name: 'Herbs' })
  observations.conflict = await request(route, rename, 409)
  observations.operations = operations.sort()
  observations.members = (await request('state')).projects.map((p) => [p.name, p.mode, p.folder]).sort()
}

async function retirement() {
  const owner = await request('create', { name: 'Atlas', projectOnly: true })
  const video = await request('output/' + owner.id, { name: 'Video', mode: 'video' })
  const sibling = await request('output/' + owner.id, { name: 'Map', mode: 'slides' })
  const file = await request('add/' + video.id + '?name=needle.txt&kind=asset', Buffer.from('needle'))
  const search = async (count) => assert.equal((await request('search?q=needle')).total, count)
  await search(1)
  const revoke = async (id, retired, revision, status = 200) =>
    id === owner.id
      ? request('update/' + id, { revision, patch: { retired } }, status)
      : request('retire-production/' + id, { revision, retired }, status)
  for (const id of [video.id, owner.id]) {
    const { revision } = await app.store.get(id)
    const now = Date.now()
    const result = await revoke(id, true, revision)
    assert.equal(result.retired, true)
    const deadline = Date.parse(result.retirementDueAt) - 72 * 3600000
    assert(deadline >= now - 1000 && deadline <= Date.now() + 1000)
    await search(0)
    observations[id === video.id ? 'production' : 'project'] = await revoke(id, false, revision, 409)
    const plan = await request('cleanup')
    await request('clean', { digest: plan.digest })
    assert.equal(readFileSync(join(root, video.folder, file.path), 'utf8'), 'needle')
    assert(existsSync(join(root, sibling.folder)))
    const restored = await revoke(id, false, result.revision)
    assert.equal(restored.retired, id === owner.id ? false : undefined)
    assert.equal(restored.retirementDueAt, undefined)
    await search(1)
  }
  const projects = (await request('state')).projects
  observations.revisions = projects.map((p) => [p.name, p.revision]).sort()
}

async function storage() {
  const { id: child, productionId: id } = await app.store.create({
    name: 'Atlas',
    projectOnly: true,
    initial: { name: 'Train', mode: 'video' }
  })
  const storage = (action, selected, status) =>
    request('project-storage/' + id, { action, selected }, status)
  const base = app.store.projectFolder(id)
  const source = join(base, 'Source/one.mp4')
  writeFileSync(source, 'original')
  writeFileSync(join(app.store.projectFolder(child), 'Assets/two.mp4'), 'original')
  const report = await storage('measure')
  assert.equal(report.folders.length, 2)
  const { groups } = await storage('scan')
  assert.equal(groups.length, 1)
  assert.equal(groups[0].bytes, 8)
  observations.duplicates = groups[0].paths.sort()
  const folder = join(base, '.pipeline/Video/series/content/2026-03-demo/privacy/work/recording')
  mkdirSync(folder, { recursive: true })
  const file = join(folder, 'screen-text-one.json')
  const scan = JSON.stringify({
    video: 'one.mp4',
    fps: 3,
    width: 1920,
    height: 1080,
    duration: 12,
    ignore: [],
    stats: { sampled: 36 },
    frames: [{ t: 0, words: [] }]
  })
  writeFileSync(file, scan)
  const review = async () => {
    const { items } = await storage('review-cache')
    assert.equal(items.length, 1)
    assert.equal(items[0].label, 'Screen text scan')
    return [items[0].id]
  }
  const selected = await review()
  writeFileSync(file, scan.replace('1920', '1280'))
  await storage('clear-cache', selected, 409)
  assert(existsSync(file))
  const fresh = await review()
  observations.cleared = await storage('clear-cache', fresh)
  assert.deepEqual(observations.cleared, { removed: 1, bytes: scan.length })
  assert(!existsSync(file))
  assert.equal(readFileSync(source, 'utf8'), 'original')
  await storage('clear-cache', fresh, 409)
}

async function settings() {
  const state = await request('state')
  assert.deepEqual(state.policy, { workDays: 7, draftDays: 30, automatic: false })
  assert.deepEqual(state.style, {})
  const profile = new FormData()
  const style = { visuals: 'Keep our margins.' }
  profile.append('ready.visuals', new Blob([fixturePNG]), 'Example.png')
  profile.append('profile', JSON.stringify({ style, expectedStyle: {}, remove: [], prepare: [] }))
  await request('style-profile', profile)
  const saved = await request('state')
  assert.deepEqual(saved.style, style)
  const [ref] = saved.references
  assert.equal(ref.status, 'ready')
  assert.equal(ref.styleField, 'visuals')
  assert.deepEqual(
    Buffer.from(await (await fetch(app.url + '/reference/global/' + ref.id)).arrayBuffer()),
    fixturePNG
  )
  observations.stale = await request('configure', { expectedStyle: {}, style: {} }, 409)
  const { id } = await app.store.create({ name: 'Map', template: 'walkthrough' })
  const change = {
    action: 'add',
    revision: 0,
    topic: 'Opening',
    decision: 'Lead with the finished map.'
  }
  assert.equal((await request('postures/' + id)).revision, 0)
  await request('postures/' + id, change)
  await request('postures/' + id, change, 409)
  const list = await request('postures/' + id + '?history=1')
  assert.equal(list.items[0].decision, change.decision)
  assert.equal((await request('changes?project=' + id)).postureRevision, 1)
  observations.style = saved.style
  observations.posture = list.items.map(({ topic, decision }) => [topic, decision])
  observations.arcs = await request('arcs/' + id)
  if (native) await changes(app.store, request, id)
}

async function imports() {
  const { id } = await app.store.create({ name: 'Imports', mode: 'video' })
  const source = join(process.env.PARITY_CAMERA, 'Camera take.mp4')
  writeFileSync(source, 'take')
  if (native) {
    observations.paths = await immediateImports(app.store, request, id, source)
    assert.deepEqual(observations.paths, ['Source/takes/Camera take.mp4'])
    return
  }
  const picked = await request('pick-source/' + id, {})
  assert.equal(picked.files[0].from, source)
  const data = { token: picked.token, folder: 'takes' }
  await request('import-source/' + id, data)
  assert(!existsSync(source))
  await request('import-source/' + id, data, 409)
  writeFileSync(source, 'second')
  const pending = await app.store.requestImport(id, { paths: [source] })
  assert.equal(pending.files.length, 1)
  await request('import-request/' + id, { requestId: pending.id, approve: false })
  assert.equal(readFileSync(source, 'utf8'), 'second')
  assert.deepEqual(await request('import-requests/' + id), [])
  observations.paths = (await app.store.get(id)).files.map((f) => f.path)
  assert.deepEqual(observations.paths, ['Source/takes/Camera take.mp4'])
}

async function preferences() {
  const { id } = await app.store.create({ name: 'Chat', mode: 'video' })
  const read = () => request('chat/' + id, { action: 'read' })
  const first = await read()
  assert.equal(first.toolPermissions, 'allow')
  assert.deepEqual(first.threads, [])
  assert(!first.providers.some((p) => p.executable))
  observations.defaults = first
  const set = (toolPermissions) =>
    request('chat/library', { action: 'set-permissions', toolPermissions })
  await set('ask')
  await app.server.close()
  app = await start(root)
  assert.equal((await read()).toolPermissions, 'ask')
  assert.deepEqual(await set('allow'), { toolPermissions: 'allow' })
  assert.equal((await read()).toolPermissions, 'allow')
  observations.quota = await request('quota', { refresh: true })
  assert.equal(observations.quota.threshold, 90)
  assert(observations.quota.providers.every((p) => !p.installed && !p.windows.length))
  const plugins = await request('plugins', { action: 'status' })
  assert(plugins.ready, plugins.error)
  assert(!plugins.providers.some((p) => p.available))
  observations.plugins = plugins.providers
  const canva = await request('canva', { action: 'status' })
  assert.equal(canva.connected, false)
  assert.equal(canva.redirectUrl, app.url + '/oauth/callback')
  const settings = await request('delegation', { action: 'read' })
  assert.equal(settings.preset, 'balanced')
  assert.equal((await request('delegation', { action: 'select', preset: 'eco' })).preset, 'eco')
  const report = await request('costs', { range: 90, wait: true })
  assert.equal(report.headline, null)
  assert.deepEqual(report.series, [])
  observations.coverage = report.coverage
  observations.invalid = await request('costs', { range: 7 }, 400)
  const envelope = { root, session: randomUUID(), name: 'available_agents', args: { projectId: id } }
  await request('worker', envelope, 403)
  observations.agents = await request('worker', envelope, 200, false)
  assert.deepEqual(observations.agents, { total: 0, items: [] })
  const plan = await request('worker', { ...envelope, name: 'delegation_plan' }, 200, false)
  assert.equal(plan.preset, 'eco')
  observations.roles = plan.roles.map((role) => role.id)
  assert.deepEqual(observations.roles, ['design', 'bulk', 'research', 'review'])
}

let turns = 0
async function provider() {
  const { id } = await app.store.create({ name: 'Offline', template: 'walkthrough' })
  const chat = (action, params = {}, status) => request('chat/' + id, { action, ...params }, status)
  const state = await chat('read')
  assert.equal(state.toolPermissions, 'allow')
  assert.deepEqual(
    state.providers.filter((p) => p.executable).map((p) => p.executable),
    [join(process.env.PATH, 'codex')]
  )
  const quota = await request('quota', { refresh: true })
  const client = quota.providers.find((p) => p.installed)
  assert.deepEqual(client.windows, [{ label: 'Weekly', model: '', used: 90, reset: null }])
  observations.quota = quota
  const data = { text: 'Evaluate the opening.', surface: { mode: 'video', page: 'story' } }
  const blocked = await chat('send', data, 429)
  assert.match(blocked.error, /90%/)
  assert.equal(turns, 0)
  const catalog = await chat('catalog', { discoverLead: true })
  assert.equal(catalog.models[0].id, 'studio')
  const sent = await chat('send', { ...data, allowOverQuota: true, expected: catalog.selection })
  let current = sent
  for (let n = 0; n < 150 && current.live; n++) {
    await delay(50)
    current = await chat('read', { id: sent.current })
  }
  assert(!current.live)
  assert.equal(turns, 1)
  assert.equal(current.turns[0].reply, 'Local answer.')
  observations.turn = current.turns.map(({ message, provider, reply }) => ({ message, provider, reply }))
  await chat('send', data, 429)
  assert.equal(turns, 1)
}

async function feedback() {
  const { id } = await app.store.create({ name: 'Feedback', template: 'walkthrough' })
  const video = join(dir, 'cut.mp4')
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=white:s=64x64:d=1',
    '-c:v',
    'libx264',
    video
  ])
  const file = await request('add/' + id + '?name=cut.mp4&kind=draft&mode=video', readFileSync(video))
  const note = {
    text: 'Check this',
    fileId: file.id,
    time: 0,
    end: 0.5,
    box: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 }
  }
  const saved = await request('update/' + id, { patch: { notes: [note] } })
  const noteId = saved.notes[0].id
  const { call, client } = await mcp(id, undefined, {
    fileId: file.id,
    changedAt: file.changedAt ?? file.createdAt,
    noteId
  })
  const frame = await client.callTool({ name: 'surface_frame', arguments: {} })
  assert.equal(frame.content[0].mimeType, 'image/png', frame.content[0].text)
  const feedback = await call('project_context', { projectId: id, scope: 'feedback' })
  assert.equal(feedback.items[0].text, note.text)
  assert.deepEqual(feedback.items[0].box, note.box)
  const output = join(dir, 'mark.png')
  const args = [
    ...prefix,
    'frame',
    '--root',
    root,
    '--project',
    id,
    '--note',
    noteId,
    '--output',
    output
  ]
  assert.equal(execFileSync(command, args, { encoding: 'utf8' }).trim(), output)
  const rgb = execFileSync('ffmpeg', [
    '-v',
    'error',
    '-i',
    output,
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgb24',
    '-'
  ])
  assert.equal(rgb.length, 64 * 64 * 3)
  const offset = (26 * 64 + 16) * 3
  const [r, g, b] = rgb.subarray(offset, offset + 3)
  assert(r > 210 && g < 95 && b < 95)
  observations.pixels = hash(rgb)
  assert.equal(spawnSync(command, args).status, 1)
  const result = await request('address/' + id, { noteId, addressed: true, revision: saved.revision })
  assert.equal(result.addressed, true)
  const staged = await request('release/' + id, { fileId: file.id })
  const consumption = await request('consumption/' + id + '?fileId=' + staged.id)
  assert.equal(consumption.revision, (await app.store.get(id)).revision)
  observations.review = [staged.path, consumption.items.map((item) => item.path)]
}

async function dispatch() {
  const { id } = await app.store.create({ name: 'Crew', template: 'walkthrough' })
  const chat = (action, params = {}) => request('chat/' + id, { action, ...params })
  await request('delegation', {
    action: 'save',
    preset: 'balanced',
    roles: [
      {
        id: 'design',
        label: 'Design',
        choices: [{ provider: 'codex', model: 'studio', effort: 'high' }]
      }
    ]
  })
  const sent = await chat('send', {
    text: 'Review the slides.',
    surface: { mode: 'video', page: 'story' }
  })
  let current = sent
  for (let n = 0; n < 400 && current.live; n++) {
    await delay(50)
    current = await chat('read', { id: sent.current })
  }
  assert(!current.live)
  const [turn] = current.turns
  assert.equal(turn.reply, 'Checked the slides.', turn.error)
  assert.equal(turn.workers.length, 1)
  const { role, status, report, model, effort } = turn.workers[0]
  observations.worker = { role, status, report, model, effort }
  assert.deepEqual(observations.worker, {
    role: 'design',
    model: 'studio',
    effort: 'high',
    status: 'Completed',
    report: 'Good contrast.'
  })
}

async function workerTurn({ mcp, model, effort, prompt, onText }) {
  if (mcp.env.STORYBENCH_WORKER === '1') {
    assert.match(prompt, /Inspect contrast/)
    assert.equal(model, 'studio')
    assert.equal(effort, 'high')
    onText('Good contrast.')
    return
  }
  assert(prompt.endsWith('Review the slides.'))
  const projectId = mcp.args[mcp.args.indexOf('--project') + 1]
  const session = randomUUID()
  const send = (name, args) =>
    request(
      'worker',
      { session, root, name, args: { projectId, ...args }, token: mcp.env.STORYBENCH_TURN },
      200,
      false
    )
  const { workerId, status } = await send('delegate_task', { role: 'design', task: 'Inspect contrast' })
  assert.notEqual(status, 'Needs permission')
  const done = await send('agent_status', { workerId, waitSeconds: 15 })
  assert.equal(done.report, 'Good contrast.')
  onText('Checked the slides.')
}

async function specimen() {
  const p = await request('sample', {})
  assert.equal(p.beats.length, 3)
  const file = p.files.find((f) => f.name === 'index.html')
  observations.sample = {
    name: p.name,
    folder: p.folder,
    beats: p.beats.map((b) => [b.title, b.body, b.speakerNotes, b.visualIdea]),
    files: p.files.map((f) => [f.path, f.kind, f.size]).sort()
  }
  const route = p.id + '/' + file.id
  const view = await request('deck/' + route)
  assert.equal(new URL(view.url).origin, app.deckOrigin)
  const html = await (await fetch(view.url)).text()
  assert.match(html, /storybench-bridge.js/)
  async function thumbnail() {
    const response = await fetch(app.url + '/poster/' + route)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'image/png')
    const bytes = Buffer.from(await response.arrayBuffer())
    assert.equal(bytes.readUInt32BE(16), 683)
    assert.equal(bytes.readUInt32BE(20), 384)
    return bytes
  }
  const [first, second] = await Promise.all([thumbnail(), thumbnail()])
  assert.deepEqual(first, second)
  const staged = await request('publish-deck/' + p.id, { fileId: file.id, revision: p.revision })
  const zip = join(root, p.folder, staged.path)
  // Compare entry names and uncompressed bytes. Container timestamps may differ.
  observations.zip = JSON.parse(
    execFileSync('python3', [
      '-c',
      `import hashlib,json,sys,zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    assert z.testzip() is None
    print(json.dumps(sorted((f.filename,hashlib.sha256(z.read(f)).hexdigest()) for f in z.infolist())))`,
      zip
    ])
  )
  assert(observations.zip.some(([path]) => path === 'index.html'))
  assert(!observations.zip.some(([path]) => path === 'deck.json'))
  // Change only the source deck after publication. A stale cached poster
  // would hide this edit. Draft scripts must not affect the rendered slide.
  const css = p.files.find((f) => f.name === 'deck.css')
  appendFileSync(join(root, p.folder, css.path), '\n#departure.is-active {background:lime}')
  const changed = await thumbnail()
  assert.notEqual(hash(changed), hash(first))
  appendFileSync(
    join(root, p.folder, file.path),
    "<script>document.getElementById('departure').remove()</script>"
  )
  assert.equal(hash(await thumbnail()), hash(changed))
}
async function resources() {
  const assets = {
    'templates.js': 'lib/templates.js',
    'arc-choice.js': 'lib/arc-choice.js',
    'lucide.js': 'node_modules/lucide/dist/umd/lucide.min.js'
  }
  for (const font of ['inter', 'manrope']) {
    assets[font + '.woff2'] =
      'node_modules/@fontsource-variable/' + font + '/files/' + font + '-latin-wght-normal.woff2'
  }
  for (const name of readdirSync('web')) assets[name] = 'web/' + name
  const candidate = join(import.meta.dirname, '../..')
  // Allow the listed 4.0 UI changes and check their served bytes and headers.
  const updated = new Set([
    'app.js',
    'chat.js',
    'project.js',
    'source-import.js',
    'style.css',
    'views.js',
    'arcs.js',
    'assets.js',
    'decisions.js',
    'delegation.css',
    'delegation.js',
    'gallery.js',
    'html-folder.js',
    'library.js',
    'references.js',
    'style-profile.js',
    'thumbnails.js',
    'review-media.js',
    'review.js',
    'delivery.js'
  ])
  if (native) {
    const current = readdirSync(join(candidate, 'web'))
    assert.deepEqual(current.sort(), [...readdirSync('web'), 'changes.js'].sort(), 'Native web assets')
    assets['changes.js'] = 'web/changes.js'
  }
  const originalStorageMessage = Buffer.from(
    '<p>Sharing disk space requires Linux with Btrfs and Python 3. This scan is read-only.</p>'
  )
  const nativeStorageMessage = Buffer.from(
    '<p>Sharing disk space requires Linux with Btrfs. This scan is read-only.</p>'
  )
  const mismatches = []
  for (const [name, path] of Object.entries(assets)) {
    const response = await fetch(app.url + '/' + name, { redirect: 'manual' })
    assert.equal(response.status, 200, name)
    const bytes = Buffer.from(await response.arrayBuffer())
    const disk = readFileSync(native ? join(candidate, path) : path)
    assert.equal(hash(bytes), hash(disk), name + ' differs from the on-disk resource')
    const type = response.headers.get('content-type')
    const cache = response.headers.get('cache-control')
    if (native && name === 'changes.js') {
      assert.equal(type, 'text/javascript; charset=utf-8')
      assert.equal(cache, 'no-store')
      continue
    }
    const frozenBytes = readFileSync(path)
    let expectedBytes = native && updated.has(name) ? disk : frozenBytes
    if (path === 'web/project-storage.js') {
      const offset = frozenBytes.indexOf(originalStorageMessage)
      assert(offset >= 0, 'Frozen project-storage.js must contain the original Btrfs message')
      assert.equal(
        frozenBytes.lastIndexOf(originalStorageMessage),
        offset,
        'Duplicate frozen Btrfs message'
      )
      assert(
        !frozenBytes.includes(nativeStorageMessage),
        'Unexpected native Btrfs message in the baseline'
      )

      const message = native ? nativeStorageMessage : originalStorageMessage
      const unexpectedMessage = native ? originalStorageMessage : nativeStorageMessage
      assert.equal(bytes.indexOf(message), offset, name + ' Btrfs message')
      assert.equal(bytes.lastIndexOf(message), offset, name + ' duplicate Btrfs message')
      assert(!bytes.includes(unexpectedMessage), name + ' unexpected Btrfs message')

      if (native) {
        // Native Btrfs deduplication dropped the Python 3 requirement.
        expectedBytes = Buffer.concat([
          frozenBytes.subarray(0, offset),
          nativeStorageMessage,
          frozenBytes.subarray(offset + originalStorageMessage.length)
        ])
      }
    }
    const expected = hash(expectedBytes)
    const actual = hash(bytes)
    if (actual !== expected) mismatches.push({ path, expected, actual })
    observations[name] = [
      // Express the observed length in frozen bytes for the cross-run comparison.
      bytes.length + (frozenBytes.length - expectedBytes.length),
      type,
      cache
    ]
  }
  assert.deepEqual(mismatches, [], 'Static assets differ from the expected bytes')
}

async function pipelines() {
  const { id, folder } = await request('create', { name: 'Pipelines', template: 'walkthrough' })
  const { call } = await mcp()
  for (const [mode, steps] of Object.entries({
    video: ['draft', 'hype', 'thumbnails', 'publish'],
    slides: ['build', 'outline']
  })) {
    const base = join('plugins', 'storybench-' + mode)
    for (const step of steps) {
      const guide = await call('pipeline_skill', { projectId: id, mode, step })
      assert.equal(guide.project, join(root, folder))
      assert.equal(guide.configured, false)
      assert.match(guide.check, /check --deep/)
      assert.match(guide.handoff.join(' '), /preset controls delegation/)
      assert.equal(
        hash(readFileSync(guide.skill)),
        hash(readFileSync(join(base, 'skills', step, 'SKILL.md')))
      )
      assert(existsSync(guide.tools))
      if (mode === 'video' && step === 'draft')
        observations.setup = hash(native ? videoGuide(guide.setup, true) : readFileSync(guide.setup))
      observations[step] = guide.handoff
    }
  }
}
const cases = {
  cli,
  administration,
  retirement,
  storage,
  imports,
  settings,
  preferences,
  provider,
  feedback,
  dispatch,
  specimen,
  resources,
  pipelines
}
assert.deepEqual(Object.keys(cases), Object.keys(contracts))
const options =
  suite === 'dispatch'
    ? {
        listModels: async () => [
          { id: 'studio', name: 'Offline fixture', default: true, efforts: ['high'] }
        ],
        runAgent: workerTurn
      }
    : suite === 'provider'
      ? {
          listModels: async () => [
            { id: 'studio', name: 'Offline fixture', default: true, efforts: ['high'] }
          ],
          readQuota: async () => ({
            rateLimits: { primary: { usedPercent: 90, windowDurationMins: 10080 } }
          }),
          async runAgent({ prompt, onText, approve }) {
            turns++
            assert(prompt.endsWith('Evaluate the opening.'))
            // Exercise the default Allow all response over the real provider protocol.
            // This fixture only records the response, it never executes the command.
            assert.equal(await approve({ title: 'Use tool?', detail: 'offline fixture' }), true)
            onText('Local answer.')
          }
        }
      : {}
const extra = {}
if (suite === 'imports') {
  const selection = [join(process.env.PARITY_CAMERA, 'Camera take.mp4')]
  extra.picker = async () => selection.splice(0)
}
try {
  app = await start(root, 0, options, undefined, extra)
  await cases[suite]()
  assert.deepEqual([...routes].sort(), contracts[suite].slice().sort())
  writeFileSync(join(dir, 'observations.json'), JSON.stringify(observations))
} finally {
  await Promise.all(sessions.map((session) => session.close()))
  await app?.server.close()
}
