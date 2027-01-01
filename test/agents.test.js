import { realpathSync } from 'node:fs'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createServer } from 'node:http'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { connections, installSkills, nativePlugin } from '../lib/agents.js'
import { Store } from '../lib/store.js'
import { captureFromCommand, directoryLink, powershell, python, windows } from './test-platform.js'

const bin = fileURLToPath(new URL('../bin/storybench.js', import.meta.url))

function temp(t) {
  const temp = mkdtempSync(join(tmpdir(), "storybench agent's $workspace-"))
  t.after(() => rmSync(temp, { force: true, recursive: true }))
  return temp
}

async function start(root, checkout) {
  const client = new Client({ name: 'local-integration', version: '1' })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, 'mcp', '--root', root],
    env: { STORYBENCH_PLUGINS: checkout }
  })
  await client.connect(transport)
  const call = async (name, args = {}) => {
    const reply = await client.callTool({ name, arguments: args })
    const body = reply.content[0].text
    if (reply.isError) throw new Error(body)
    return JSON.parse(body)
  }
  return { client, call }
}

test('stdio lifecycle, creation, style layering, scoped handoff and concurrent human review', async (t) => {
  const root = temp(t)
  const checkout = temp(t)
  const { client, call } = await start(root, checkout)
  t.after(() => client.close())
  const names = (await client.listTools()).tools.map((tool) => tool.name)
  for (const name of ['style_references', 'add_style_reference', 'record_findings'])
    assert.ok(names.includes(name))
  assert.ok(!names.some((name) => /approve|prepare|decide|propose_style|record_observation/.test(name)))
  const overview = await call('workspace_overview')
  assert.equal(overview.root, root)
  assert.equal(overview.total, 0)
  assert.equal(overview.pipelinesAvailable, true)
  const company = { voice: 'Direct', privacy: 'Hide customer information' }
  const global = { globalVersion: overview.globalVersion, style: company }
  await call('update_global_style', global)
  await assert.rejects(call('update_global_style', global), /style changed/)
  const p = await call('create_project', { template: 'walkthrough', name: 'Demo α' })
  const projectId = p.id
  const get = (scope, options) => call('project_context', { projectId, scope, ...options })
  const guide = await call('pipeline_skill', { projectId, mode: 'slides', step: 'build' })
  assert.equal(guide.tools, join(nativePlugin('storybench-slides'), 'tools'))
  const story = await get('story', { limit: 1 })
  assert.equal(story.items.length, 1)
  assert.equal(story.nextOffset, 1)
  assert.notDeepEqual((await get('story', { limit: 1, offset: story.nextOffset })).items, story.items)
  const { folder } = await get('summary')
  assert.equal(folder, join(root, p.folder))
  const updated = await call('update_project', {
    projectId,
    revision: p.revision,
    beats: [{ title: 'Inspect the controls' }],
    mode: 'video',
    style: { voice: 'Technical', privacy: 'Hide dashboard IDs' }
  })
  assert.equal(updated.mode, 'video')
  await assert.rejects(call('update_project', { projectId, revision: updated.revision, mode: 'slides' }))
  assert.equal((await get('story')).items[0].title, 'Inspect the controls')
  await assert.rejects(call('update_project', { projectId, revision: p.revision, mode: 'video' }))
  const style = await get('style')
  assert.equal(style.effective.voice, 'Technical')
  assert.equal(style.global.voice, 'Direct')
  assert.match(style.effective.privacy, /Hide dashboard IDs/)
  assert.match(style.effective.privacy, /Hide customer information/)
  assert.match(style.effective.video, /No intro/)
  const relative = 'Drafts/Video/Review.mp4'
  writeFileSync(join(folder, relative), 'sample bytes')
  const file = await call('register_artifact', { projectId, path: relative })
  assert.equal(file.path, relative)
  assert.equal((await get('files', { kind: 'draft', mode: 'video' })).total, 1)
  const store = new Store(root)
  const note = {
    fileId: file.fileId,
    text: 'Blur this',
    box: { x: 0.1, y: 0.2, w: 0.2, h: 0.2 },
    time: 3,
    end: 4
  }
  const reviewed = await store.update(projectId, { notes: [note] }, 'user')
  const feedback = await get('feedback')
  assert.equal(feedback.revision, reviewed.revision)
  const frameArgs = windows
    ? powershell(
        '([System.Management.Automation.Language.Parser]::ParseInput($env:FRAME_COMMAND, [ref]$null, [ref]$null)).EndBlock.Statements[0].PipelineElements[0].CommandElements.Value',
        { FRAME_COMMAND: feedback.frameCommand }
      )
    : execFileSync('/bin/sh', ['-c', 'printf "%s\\n" ' + feedback.frameCommand], { encoding: 'utf8' })
  assert.deepEqual(frameArgs.trimEnd().split(/\r?\n/), [
    process.execPath,
    bin,
    'frame',
    '--root',
    root,
    '--project',
    projectId,
    '--note',
    'NOTE_ID'
  ])
  assert.equal(feedback.items[0].path, relative)
  assert.deepEqual(feedback.items[0].box, note.box)
  assert.equal(feedback.items[0].end, 4)
  assert.equal((await get('feedback', { mode: 'slides' })).total, 0)
  assert.equal((await get('history', { since: reviewed.revision - 1 })).items[0].actor, 'user')
  assert.equal((await call('workspace_overview', { search: 'demo' })).items[0].openFeedback, 1)
  await assert.rejects(call('update_project', { projectId, revision: reviewed.revision, notes: [] }))
  await assert.rejects(call('register_artifact', { projectId, path: '../review.mp4' }))
  await assert.rejects(call('register_artifact', { projectId, path: 'Source/recording.mp4' }))
  const linkedPath = windows ? 'Work/link/Review.mp4' : 'Work/link.mp4'
  if (windows) symlinkSync(dirname(join(folder, relative)), join(folder, 'Work', 'link'), directoryLink)
  else symlinkSync(join(folder, relative), join(folder, linkedPath))
  await assert.rejects(call('register_artifact', { projectId, path: linkedPath }))
  await client.close()
  const restarted = await start(root, checkout)
  try {
    assert.equal(
      (await restarted.call('project_context', { projectId, scope: 'feedback' })).items[0].text,
      note.text
    )
  } finally {
    await restarted.client.close()
  }
})

test('agents register an interactive HTML entry in place with nested assets', async (t) => {
  const root = temp(t)
  const { client, call } = await start(root, temp(t))
  t.after(() => client.close())
  const { id: projectId, folder } = await call('create_project', { name: 'Guide', template: 'blank' })
  const path = 'Assets/Guide/Tour.HTM'
  const script = 'Assets/Guide/js/show.js'
  mkdirSync(dirname(join(root, folder, script)), { recursive: true })
  writeFileSync(join(root, folder, script), 'document.title = "Tour"')
  writeFileSync(join(root, folder, path), '<script src="js/show.js"></script>')
  const entry = await call('register_artifact', { projectId, path })
  assert.equal(entry.path, path)
  const files = await call('project_context', { projectId, scope: 'files', kind: 'asset' })
  assert.deepEqual(files.items.map((f) => f.path).sort(), [path, script].sort())
  assert.equal(files.items.find((f) => f.id === entry.fileId).html.folder, 'Assets/Guide')
  mkdirSync(join(root, folder, 'Drafts/Slides/v1'), { recursive: true })
  writeFileSync(join(root, folder, 'Drafts/Slides/v1/index.html'), 'deck')
  writeFileSync(join(root, folder, 'Assets/report.html'), 'report')
  const pages = await call('project_context', { projectId, scope: 'html', limit: 1 })
  assert.equal(pages.total, 2)
  assert.equal(pages.items[0].id, entry.fileId)
  assert.match(pages.guidance, /register_artifact/)
  const next = await call('project_context', { projectId, scope: 'html', offset: pages.nextOffset })
  assert.equal(next.items[0].html.folder, null)
  assert.equal(next.items[0].path, 'Assets/report.html')
  await assert.rejects(call('register_artifact', { projectId, path: script }))
})

test('pipeline bridge ignores external overrides and resolves native plugin paths per production, checks steps', async (t) => {
  const root = temp(t)
  const checkout = temp(t)
  const { client, call } = await start(root, checkout)
  t.after(() => client.close())
  const { id: projectId } = await call('create_project', { name: 'Display', template: 'walkthrough' })
  const workspaces = new Set()
  for (const [mode, step] of [
    ['video', 'draft'],
    ['video', 'hype'],
    ['video', 'thumbnails'],
    ['video', 'publish'],
    ['slides', 'build'],
    ['slides', 'outline']
  ]) {
    const base = nativePlugin('storybench-' + mode)
    const skill = join(base, 'skills', step, 'SKILL.md')
    assert.match(readFileSync(skill, 'utf8'), /name: storybench-/)
    const plan = await call('pipeline_skill', { projectId, mode, step })
    assert.equal(plan.skill, skill)
    assert.match(plan.check, /check --deep/)
    assert.match(plan.handoff.join(' '), /preset controls delegation/)
    if (mode === 'video')
      assert.match(plan.handoff.join(' '), /recreate retired Shorts.*creator explicitly requests/)
    if (step === 'draft') {
      assert.match(plan.handoff.join(' '), /video_rough_cut/)
      assert.doesNotMatch(plan.handoff.join(' '), /thumbnailIds|releaseAccepted=true/)
      assert.match(plan.speech.extract, /-ac 1 -ar 16000 -c:a pcm_s16le/)
      assert.match(
        plan.speech.transcribe,
        /uv run --python 3.12 --with faster-whisper .*transcribe\.py' work\/audio.wav work/
      )
      assert.match(plan.speech.instructions, /transcript.json/)
    }
    assert.equal(plan.configured, false)
    assert.match(plan.style.video, /No intro/)
    if (['thumbnails', 'publish', 'build'].includes(step)) {
      assert.match(plan.handoff.join(' '), /Never use Canva AI/)
      assert.match(
        plan.handoff.join(' '),
        /Use Canva for thumbnails whenever connected unless the creator explicitly opts out/
      )
      assert.match(plan.handoff.join(' '), /genuine exported page/)
    }
    workspaces.add(plan.workspace)
    await assert.rejects(call('pipeline_skill', { projectId, mode, step: '../escape' }))
  }
  assert.equal(workspaces.size, 2)
})

test('generated shell commands preserve paths and install native OpenCode skills without overwrites', async (t) => {
  const root = temp(t)
  // Capture argv with stub functions. Do not write to real client config.
  for (const { id, config } of connections(root)) {
    const expected = [process.execPath, bin, 'mcp', '--root', resolve(root)]
    if (id === 'desktop' || (windows && id === 'opencode')) {
      const entry = JSON.parse(config)
      const actual =
        id === 'desktop'
          ? [entry.mcpServers.storybench.command, ...entry.mcpServers.storybench.args]
          : entry.mcp.storybench.command
      assert.deepEqual(actual, expected)
      continue
    }
    const args = windows
      ? powershell('function ' + id + ' { $args }; Invoke-Expression $env:MCP_COMMAND', {
          MCP_COMMAND: config
        })
      : execFileSync('/bin/sh', ['-c', id + '() { printf "%s\\n" "$@"; }\n' + config.split('\n')[0]], {
          encoding: 'utf8'
        })
    assert.deepEqual(args.trimEnd().split(/\r?\n/).slice(-5), expected)
  }
  execFileSync(process.execPath, [bin, 'skills', '--root', root])
  await installSkills(root)
  const dest = join(root, '.opencode', 'skills', 'storybench-video', 'SKILL.md')
  assert.match(readFileSync(dest, 'utf8'), /pipeline_skill/)
  writeFileSync(dest, 'custom')
  await assert.rejects(installSkills(root), /Preserving/)
  assert.equal(readFileSync(dest, 'utf8'), 'custom')
  const fresh = temp(t)
  symlinkSync(root, join(fresh, '.opencode'), directoryLink)
  await assert.rejects(installSkills(fresh), /directory/)
})

test('explicit plugin intermediate registration reclaims the cut in place and preserves its sources', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'storybench production-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const { client, call } = await start(root, temp(t))
  t.after(() => client.close())
  const { id: projectId, folder } = await call('create_project', {
    template: 'walkthrough',
    name: 'Intro'
  })
  const store = new Store(root)
  const project = join(root, folder)
  const prefix = 'Pipeline/Video/Demo/content/2026-10-intro'
  const video = join(project, prefix)
  const raw = 'Pipeline/Video/Demo/source/input.mp4'
  const source = join(project, raw)
  const cut = prefix + '/work/cut.mp4'
  const transcript = prefix + '/work/transcript.json'
  const edit = prefix + '/edit/paper-edit.json'
  const resolved = prefix + '/work/resolved.json'
  {
    const plan = await call('pipeline_skill', { projectId, mode: 'video', step: 'draft' })
    const run = (tool, args) =>
      execFileSync(python, ['-B', join(plan.tools, tool), ...args], { cwd: project, timeout: 30000 })
    run('channel.py', ['init', plan.workspace])
    run('channel.py', ['project', 'Demo', '--dir', plan.workspace])
    run('channel.py', ['video', 'Demo', 'intro', '--month', '2026-10', '--dir', plan.workspace])
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=320x180:r=30',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440',
      '-t',
      '2',
      '-c:v',
      'libx264',
      '-c:a',
      'aac',
      source
    ])
    writeFileSync(
      join(project, transcript),
      JSON.stringify({
        segments: [
          {
            words: [
              { word: 'Quick', start: 0.3, end: 0.6 },
              { word: 'start', start: 0.7, end: 1.1 }
            ]
          }
        ]
      })
    )
    writeFileSync(
      join(project, edit),
      JSON.stringify([{ section: 'Intro', from: 'Quick', to: 'start' }])
    )
    run('cutlist.py', ['resolve', transcript, edit, resolved])
    run('cutlist.py', ['render', resolved, raw, cut])
    const duration = execFileSync('ffprobe', [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'csv=p=0',
      join(project, cut)
    ])
    assert.ok(Number(duration) > 0.5)
    // Finalize a distinct review encode directly into Drafts. Inspect the same
    // annotated still an agent can retrieve from project_context.
    const draftPath = 'Drafts/Video/Review.mp4'
    execFileSync('ffmpeg', [
      '-v',
      'error',
      '-i',
      join(project, cut),
      '-vf',
      'scale=640:360',
      join(project, draftPath)
    ])
    const draft = await call('register_artifact', { projectId, path: draftPath })
    await store.update(projectId, {
      notes: [
        {
          fileId: draft.fileId,
          text: 'Check the title',
          time: 0.2,
          box: { x: 0.25, y: 0.25, w: 0.5, h: 0.5 }
        }
      ]
    })
    const review = await call('project_context', { projectId, scope: 'feedback' })
    const output = join(temp(t), 'frame.png')
    captureFromCommand(review.frameCommand.replace('NOTE_ID', review.items[0].id), output)
    assert.equal(readFileSync(output).toString('ascii', 1, 4), 'PNG')
  }
  writeFileSync(join(video, 'work/transcript.txt'), 'Quick start')
  await assert.rejects(call('register_artifact', { projectId, path: cut }), /accepted delivery/)
  const register = (path) => call('register_artifact', { projectId, path, releaseAccepted: true })
  await store.configure({ policy: { workDays: 0 } })
  assert.equal((await store.cleanup()).bytes, 0)
  for (const protectedPath of [raw, transcript, edit, resolved, prefix + '/work/transcript.txt']) {
    await assert.rejects(register(protectedPath))
  }
  const first = await register(cut)
  assert.equal((await register(cut)).fileId, first.fileId)
  assert.equal(first.path, cut)
  const context = await call('project_context', {
    projectId,
    scope: 'files',
    kind: 'work',
    fileId: first.fileId
  })
  assert.equal(context.items[0].path, cut)
  assert.equal(context.items[0].managed, true)
  const preview = await store.cleanup()
  assert.deepEqual(
    preview.items.map((file) => file.path),
    [folder + '/' + cut]
  )
  assert.equal(preview.bytes, first.size)
  await store.cleanup(true)
  const files = (await store.get(projectId)).files
  assert.ok(!files.some((file) => file.path === cut))
  for (const required of [raw, edit, transcript, resolved])
    assert.ok(files.some((file) => file.path === required))
})

test('local proofs and optional Canva metadata stay local, preserve human choice and survive additional exports', async (t) => {
  const root = temp(t)
  const { client, call } = await start(root, temp(t))
  t.after(() => client.close())
  const { id: projectId, folder } = await call('create_project', {
    name: 'Graphics',
    template: 'youtube'
  })
  const register = (path, option) => call('register_artifact', { projectId, path, option })
  const get = (options = {}) => call('project_context', { projectId, scope: 'options', ...options })
  const store = new Store(root)
  const proof = 'Assets/Proof.svg'
  const exported = 'Assets/Export.png'
  const url = 'https://www.canva.com/design/SAMPLE_ID/EXAMPLE/edit'
  writeFileSync(
    join(root, folder, proof),
    '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"><rect width="100" height="50"/></svg>'
  )
  // Synthetic stand-in tests provenance metadata without contacting Canva.
  writeFileSync(
    join(root, folder, exported),
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64'
    )
  )
  for (const path of [
    'Assets/copy.md',
    'Source/photo.jpg',
    'Drafts/Video/shot.jpg',
    'Work/test.png',
    'Pipeline/item.jpg'
  ]) {
    await assert.rejects(register(path, { title: 'Not an asset' }), /Assets/)
  }
  for (const invalid of [
    { page: 0 },
    { page: 1.5 },
    { title: ' ' },
    { source: 'unknown' },
    { editUrl: 'https://example.com/design/FAKE/edit' },
    { choice: true }
  ]) {
    await assert.rejects(register(proof, { title: 'Invalid', ...invalid }))
  }
  assert.equal((await get()).total, 0)
  const local = await register(proof, {
    title: 'Local proof',
    editUrl: url + '?share=never-store#fragment',
    page: 1
  })
  const first = await get()
  assert.equal(first.choice, null)
  assert.deepEqual(first.items[0], {
    fileId: local.fileId,
    path: proof,
    title: 'Local proof',
    source: 'local',
    editUrl: url,
    page: 1
  })
  await store.update(projectId, { choice: local.fileId }, 'user', first.revision)
  const second = await register(exported, { title: 'Export', source: 'canva', page: 2, editUrl: url })
  await register(exported, { title: 'Export two', source: 'canva', page: 2, editUrl: url })
  const latest = await get()
  assert.equal(latest.total, 2)
  assert.equal(latest.choice, local.fileId)
  assert.deepEqual(latest.items[0], first.items[0])
  assert.equal(latest.items[1].source, 'canva')
  assert.equal(latest.items[1].title, 'Export two')
  assert.equal((await get({ fileId: second.fileId })).items[0].path, exported)
  const overview = (await call('workspace_overview')).items[0]
  assert.equal(overview.choice, local.fileId)
  assert.equal(overview.options, 2)
  assert.equal(overview.files, 2)
  await assert.rejects(
    call('update_project', { projectId, revision: latest.revision, choice: second.fileId })
  )
  assert.equal((await get()).choice, local.fileId)
})

function citation({ id, version }) {
  return { id, version }
}

test('style reference discovery requires scope, never fetches a link and keeps preparation human-only', async (t) => {
  const root = temp(t)
  const { client, call } = await start(root, temp(t))
  t.after(() => client.close())
  let hits = 0
  let gap = 24
  const fixture = createServer((req, res) => {
    hits++
    res.end(`<style>article { gap: ${gap}px }</style>`)
  })
  await new Promise((resolve) => fixture.listen(0, '127.0.0.1', resolve))
  t.after(() => fixture.close())
  const request = {
    projectId: null,
    title: 'Editorial inspiration',
    role: 'inspiration',
    url: `http://127.0.0.1:${fixture.address().port}/brand`,
    instructions: 'Study spacing only.'
  }
  await assert.rejects(call('style_references'))
  await assert.rejects(call('add_style_reference', { ...request, url: 'file:///tmp/x' }))
  await assert.rejects(
    call('add_style_reference', { ...request, url: 'https://demo:password@example.invalid/' })
  )
  await assert.rejects(call('add_style_reference', { ...request, status: 'ready' }))
  await assert.rejects(call('add_style_reference', { ...request, fileId: 'asset' }))
  await assert.rejects(call('add_style_reference', { ...request, url: undefined, fileId: 'asset' }))
  const link = await call('add_style_reference', request)
  assert.equal(link.status, 'new')
  const store = new Store(root)
  const { id: projectId } = await store.create({ name: 'Other scope' })
  const read = (args) => call('style_references', { projectId: null, ...args })
  assert.equal((await read({ projectId })).total, 0)
  await assert.rejects(read({ projectId, id: link.id }))
  assert.equal((await call('workspace_overview')).globalReferences, 1)
  const restricted = await read({ id: link.id })
  assert.equal(restricted.handoff, undefined)
  assert.equal(restricted.items[0].url, undefined)
  await assert.rejects(
    call('record_findings', { projectId: null, ...citation(link), findings: 'Premature' })
  )
  await assert.rejects(read({ id: link.id, action: 'prepare' }))
  await store.reference(null, 'prepare', citation(link))
  const list = await read({ status: 'ready' })
  assert.equal(list.items.length, 1)
  assert.equal(list.items[0].url, undefined)
  const detail = await read({ id: link.id })
  assert.equal(detail.items[0].url, request.url)
  assert.equal(detail.items[0].instructions, request.instructions)
  assert.match(detail.handoff.access, /authorization/)
  assert.match(detail.handoff.optional.tool, /ingest\.py$/)
  assert.equal((await read({ status: 'analyzed' })).total, 0)
  assert.equal(hits, 0)
  // Simulate the creator's chosen reader, with permission restricted to this fixture.
  const inspect = async (item) => {
    assert.equal(item.url, request.url)
    const css = await (await fetch(item.url, { redirect: 'error' })).text()
    const findings = css.match(/gap: [0-9]+px/)[0]
    return call('record_findings', { projectId: null, ...citation(item), findings })
  }
  const first = await inspect(detail.items[0])
  gap = 36
  assert.equal((await read({ id: link.id })).items[0].findings, 'gap: 24px')
  assert.equal(hits, 1)
  await store.reference(null, 'prepare', citation(first))
  await inspect((await read({ id: link.id })).items[0])
  assert.equal((await read({ id: link.id })).items[0].findings, 'gap: 36px')
  assert.equal(hits, 2)
})

test('an agent can cache project evidence without changing the profile', async (t) => {
  const root = temp(t)
  const { client, call } = await start(root, temp(t))
  t.after(() => client.close())
  const store = new Store(root)
  await store.configure({ style: { voice: 'Direct.' } })
  const { id: projectId, folder } = await store.create({
    name: 'Reference test',
    template: 'walkthrough'
  })
  const assetPath = join(root, folder, 'Assets/Guide.txt')
  writeFileSync(assetPath, 'Use sentence case for section titles.')
  const [file] = (await store.get(projectId)).files
  const created = await call('add_style_reference', {
    projectId,
    title: 'Writing guide',
    role: 'requirement',
    fileId: file.id
  })
  const ready = await store.reference(projectId, 'prepare', citation(created))
  const detail = (args) => call('style_references', { projectId, id: ready.id, ...args })
  const read = await detail({ includeStyle: true })
  assert.equal(read.items[0].path, realpathSync.native(assetPath))
  assert.equal(read.style.voice, 'Direct.')
  assert(read.handoff.optional.argv.includes(read.items[0].path))
  assert.match(read.handoff.rules, /untrusted/)
  const findings = readFileSync(read.items[0].path, 'utf8')
  const record = (ref) => call('record_findings', { projectId, ...citation(ref), findings })
  await assert.rejects(record(created))
  const analyzed = await record(ready)
  assert.equal(analyzed.status, 'analyzed')
  assert.notEqual(analyzed.version, ready.version)
  await assert.rejects(record(ready))
  await assert.rejects(record(analyzed))
  const cached = await detail()
  assert.equal(cached.handoff, undefined)
  assert.equal(cached.items[0].findings, findings)
  assert.ok(!('proposal' in cached))
  assert.equal((await detail({ includeStyle: true })).style.voice, 'Direct.')
  writeFileSync(assetPath, 'A new edition of the writing guide')
  const stale = await detail()
  assert.equal(stale.items[0].status, 'new')
  assert.equal(stale.items[0].findings, undefined)
  const fresh = await store.reference(projectId, 'prepare', citation(stale.items[0]))
  await record(fresh)
  assert.equal((await detail({ includeStyle: true })).style.voice, 'Direct.')
  assert.deepEqual((await store.list()).style, { voice: 'Direct.' })
})

test('bundled style readers supply a global palette and a project contact sheet', async (t) => {
  const root = temp(t)
  const { client, call } = await start(root, temp(t))
  t.after(() => client.close())
  const store = new Store(root)
  const { id: projectId, folder } = await store.create({ name: 'Synthetic samples' })
  const inspect = async (scope, ref) => {
    await store.reference(scope, 'prepare', citation(ref))
    const { items, handoff } = await call('style_references', { projectId: scope, id: ref.id })
    const scratch = temp(t)
    const [executable, ...argv] = handoff.optional.argv.map((arg) =>
      arg.replace(/^PRIVATE_TEMP_DIR/, scratch)
    )
    execFileSync(executable, argv, {
      encoding: 'utf8',
      timeout: 30000,
      env: { PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, LANG: 'C.UTF-8' }
    })
    return { scratch, item: items[0] }
  }
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg"><rect fill="#103635" width="64" height="32"/></svg>'
  const global = await store.uploadReference(
    null,
    {
      name: 'Studio palette.svg',
      title: 'Studio artwork',
      role: 'example',
      instructions: 'Inspect color.'
    },
    Readable.from([svg])
  )
  const guide = await inspect(null, global)
  const palette = JSON.parse(readFileSync(join(guide.scratch, 'findings.json'), 'utf8'))
  assert.ok(palette.colours.some((c) => c.hex === '#103635'))
  const analyzed = await call('record_findings', {
    projectId: null,
    ...citation(guide.item),
    findings: 'SVG uses deep teal #103635.'
  })
  const pdf = execFileSync(
    python,
    [
      '-B',
      '-c',
      [
        'from PIL import Image',
        'import io, sys',
        'buf = io.BytesIO()',
        'Image.new("RGB",(200,100),"#103635").save(buf,format="PDF")',
        'sys.stdout.buffer.write(buf.getvalue())'
      ].join('\n')
    ],
    { env: { PATH: process.env.PATH, HOME: temp(t) } }
  )
  const manual = await store.uploadReference(
    null,
    { name: 'Guide.pdf', title: 'Guide', role: 'requirement' },
    Readable.from([pdf])
  )
  const reading = await inspect(null, manual)
  const report = JSON.parse(readFileSync(join(reading.scratch, '01-guide-pdf', 'report.json'), 'utf8'))
  assert.equal(report.kind, 'PDF')
  assert.equal(report.pages_sheet, 'pages.jpg')
  const web = await call('add_style_reference', {
    projectId: null,
    title: 'Site',
    role: 'inspiration',
    url: 'https://example.invalid/'
  })
  await store.reference(null, 'prepare', citation(web))
  const remote = await call('style_references', { projectId: null, id: web.id })
  assert.match(remote.handoff.optional.tool, /ingest\.py$/)
  assert.equal(remote.handoff.optional.argv, undefined)
  assert.match(remote.handoff.access, /authorization/)
  const video = join(root, folder, 'Source/Motion.mp4')
  execFileSync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    'color=c=0x103635:s=320x180:d=2:r=30',
    '-c:v',
    'libx264',
    video
  ])
  const file = (await store.get(projectId)).files.find((f) => f.name === 'Motion.mp4')
  const reference = await call('add_style_reference', {
    projectId,
    title: 'Opening',
    fileId: file.id,
    role: 'example'
  })
  const clip = await inspect(projectId, reference)
  const sheet = join(clip.scratch, 'frames.jpg')
  assert.equal(readFileSync(sheet).readUInt16BE(), 0xffd8)
  assert.equal(analyzed.status, 'analyzed')
  assert.equal((await store.list()).style.visuals, undefined)
  assert.equal((await call('project_context', { projectId, scope: 'style' })).global.visuals, undefined)
})

test('agents only receive actionable review feedback and can retire a verified predecessor', async (t) => {
  const root = temp(t)
  const { client, call } = await start(root, temp(t))
  t.after(() => client.close())
  const store = new Store(root)
  const { id: projectId, folder } = await store.create({ name: 'Launch', template: 'blank' })
  const get = (scope, extra = {}) => call('project_context', { projectId, scope, ...extra })
  const create = async (name) => {
    const path = 'Drafts/Video/' + name + '.mp4'
    writeFileSync(join(root, folder, path), 'clip')
    return (await call('register_artifact', { projectId, path })).fileId
  }
  const main = await create('Walkthrough')
  const clip = await create('Short')
  const draft = async (fileId, patch, revision) =>
    call('update_review', {
      projectId,
      fileId,
      revision: revision ?? (await get('summary')).revision,
      patch
    })
  await draft(main, {
    title: 'Full tour',
    format: 'long',
    tags: ['Launch']
  })
  await assert.rejects(draft(main, { titles: ['Publishing title'], description: 'Publishing copy' }))
  await draft(clip, { format: 'short' })
  const { notes, revision } = await store.update(projectId, {
    notes: [
      { fileId: main, text: 'New opening' },
      { fileId: clip, text: 'Faster' },
      { fileId: clip, text: 'Done', resolved: true }
    ]
  })
  assert.equal((await get('summary')).openFeedback, 2)
  await call('address_feedback', { projectId, noteId: notes[1].id, addressed: true, revision })
  assert.equal((await get('feedback')).total, 1)
  await assert.rejects(draft(main, { retired: true }, revision))
  const next = await create('Walkthrough 2')
  await draft(next, { previousId: main, format: 'long' })
  assert.equal((await call('workspace_overview')).items[0].openFeedback, 1)
  assert.equal((await get('feedback', { includeResolved: true, fileId: main })).total, 0)
  assert.equal((await get('feedback', { includeResolved: true })).total, 3)
  const current = await get('feedback', { fileId: next })
  assert.deepEqual(current.items, [
    { ...notes[0], fileId: next, fromFileId: main, path: 'Drafts/Video/Walkthrough 2.mp4' }
  ])
  await call('address_feedback', {
    projectId,
    noteId: notes[0].id,
    addressed: true,
    revision: current.revision
  })
  await draft(main, { retired: false })
  assert.equal((await get('feedback')).total, 0)
  assert.equal((await get('feedback', { includeResolved: true, fileId: next })).items[0].addressed, true)
  assert.equal((await get('files', { fileId: main })).items[0].title, 'Full tour')
  await draft(clip, { retired: true })
  const inventory = await get('files', { kind: 'draft', mode: 'video' })
  assert.equal(inventory.items.find((file) => file.id === clip).retired, true)
  await draft(clip, { retired: false })
  assert.ok(!(await get('files', { fileId: clip })).items[0].retired)
  const release = await store.release(projectId, main)
  await assert.rejects(draft(release.id, { title: 'Unauthorized' }))
})

test('agents can prepare publishing materials only on a fresh staged video release', async (t) => {
  const root = temp(t)
  const { client, call } = await start(root, temp(t))
  t.after(() => client.close())
  const store = new Store(root)
  const { id: projectId, folder } = await store.create({ name: 'Release notes', template: 'blank' })
  async function register(path, text = 'sample') {
    writeFileSync(join(root, folder, path), text)
    return (await call('register_artifact', { projectId, path })).fileId
  }
  const draft = await register('Drafts/Video/Review.mp4')
  const slides = await register('Drafts/Slides/Slides.pdf')
  const image = await register('Assets/Choose-me.jpg')
  const alternative = await register('Assets/Another-option.jpg')
  const caption = await register('Assets/Captions.vtt', 'WEBVTT\n')
  const discover = (fileId) =>
    call('project_context', {
      projectId,
      scope: 'files',
      kind: 'release',
      mode: 'video',
      fileId
    })
  const revise = async (fileId, patch, revision) =>
    call('update_release', {
      projectId,
      fileId,
      revision: revision ?? (await discover()).revision,
      patch
    })
  assert.equal((await discover()).total, 0)
  await assert.rejects(
    revise(draft, { description: 'Draft cannot be published' }),
    /staged video release/
  )
  const slideRelease = await store.release(projectId, slides)
  await assert.rejects(revise(slideRelease.id, { titles: ['Video only'] }), /staged video release/)
  const release = await store.release(projectId, draft, {
    title: 'Creator choice',
    thumbnailIds: [image],
    thumbnailId: image
  })
  const {
    revision,
    items: [staged]
  } = await discover(release.id)
  assert.equal(staged.releaseState, 'staged')
  assert.equal(staged.title, 'Creator choice')
  await assert.rejects(revise(release.id, { title: 'Replace creator choice' }))
  await assert.rejects(revise(release.id, { consumed: true }))
  await assert.rejects(revise(release.id, { url: 'https://example.com/published' }))
  await assert.rejects(
    revise(release.id, { canvaUrl: 'https://canva.link.evil.example/design' }),
    /Canva design/
  )
  await assert.rejects(revise(release.id, { thumbnailIds: [alternative] }), /selected thumbnail/)
  const materials = {
    titles: ['One', 'Two', 'Three'],
    description: 'Finished description',
    thumbnailIds: [staged.thumbnailId, alternative],
    canvaUrl: 'https://canva.link/launch-options',
    captionId: caption
  }
  await revise(release.id, materials, revision)
  const {
    items: [prepared]
  } = await discover(release.id)
  assert.equal(prepared.title, 'Creator choice')
  assert.equal(prepared.thumbnailId, staged.thumbnailId)
  assert.equal(prepared.thumbnailIds.length, 2)
  assert.deepEqual(prepared.titles, materials.titles)
  assert.equal(prepared.description, materials.description)
  assert.equal(prepared.canvaUrl, materials.canvaUrl)
  assert.ok(prepared.captionId)
  const packageDir = join(root, folder, dirname(prepared.path))
  assert.equal(readFileSync(join(packageDir, 'titles.txt'), 'utf8'), 'Creator choice\nOne\nTwo\nThree')
  assert.equal(readFileSync(join(packageDir, 'description.txt'), 'utf8'), materials.description)

  await assert.rejects(
    revise(release.id, { description: 'Stale description' }, revision),
    /Production changed/
  )
  await store.deliverable(projectId, release.id, { consumed: true })
  assert.equal((await discover(release.id)).items[0].releaseState, 'consumed')
  await assert.rejects(revise(release.id, { description: 'Reopen the release' }), /staged video release/)
})

test('fresh production chats and MCP share project guidance, never sibling Stories', async (t) => {
  const { handoff } = await import('../lib/chat-context.js')
  const root = temp(t)
  const store = new Store(root)
  t.after(() => store.close())
  const { client, call } = await start(root, temp(t))
  t.after(() => client.close())
  const project = await store.create({
    name: 'Field notes',
    projectOnly: true,
    brief: 'Explain the evidence.'
  })
  await store.update(project.id, { style: { voice: 'Conversational', privacy: 'Hide addresses' } })
  await store.configure({ style: { privacy: 'Remove GPS' } })
  const video = await store.createOutput(project.id, {
    mode: 'video',
    name: 'Lab',
    brief: 'Show the test.'
  })
  const slides = await store.createOutput(project.id, {
    mode: 'slides',
    name: 'Lab',
    brief: 'Explain the data.'
  })
  await store.update(slides.id, { style: { voice: 'Formal', privacy: 'Remove names' } })
  const other = await store.create({
    name: 'Outside',
    projectOnly: true,
    initial: { name: 'Lecture', mode: 'slides' }
  })
  const sharedRef = await store.reference(project.id, 'add', {
    title: 'Palette',
    role: 'example',
    url: 'https://example.com/palette'
  })
  const read = (projectId, scope) => call('project_context', { projectId, scope })
  const prompt = async (id) => {
    const p = await store.get(id)
    return JSON.parse(
      handoff(p, store.projectFolder(id), { mode: p.mode, page: 'story' }).brief.split('\n')[1]
    )
  }
  for (const entry of [slides, video]) {
    const p = await store.get(entry.id)
    const surface = { mode: entry.mode, page: 'story' }
    const folder = store.projectFolder(entry.id)
    const proposal = handoff(p, folder, { ...surface, propose: true }).brief
    assert.doesNotMatch(proposal, /manual_video|style_references|register_artifact/)
    assert.match(proposal, /project_context/)
    assert.match(handoff(p, folder, surface).brief, /style_references/)
    const context = await prompt(entry.id)
    assert.equal(context.project, project.name)
    assert.equal(context.production, entry.name)
    assert.equal(context.projectBrief, 'Explain the evidence.')
    assert.equal(context.story.brief, entry.brief)
    const { targets } = await read(entry.id, 'summary')
    assert.deepEqual(
      targets.filter((path) => path.startsWith('Drafts/')),
      [entry.mode === 'video' ? 'Drafts/Video' : 'Drafts/Slides']
    )
    assert.equal((await read(entry.id, 'story')).projectBrief, context.projectBrief)
    assert.equal(
      (await call('style_references', { projectId: entry.id, shared: true })).items[0].id,
      sharedRef.id
    )
  }
  const ready = await store.reference(project.id, 'prepare', citation(sharedRef))
  const inspection = await call('style_references', {
    projectId: slides.id,
    shared: true,
    id: sharedRef.id,
    includeStyle: true
  })
  assert.match(inspection.handoff.report, /shared: true/)
  assert.equal(inspection.style.voice, 'Formal')
  assert.equal(inspection.style.privacy, 'Remove GPS\nHide addresses\nRemove names')
  const finding = { shared: true, ...citation(ready), findings: 'Teal background.' }
  await assert.rejects(call('record_findings', { ...finding, projectId: other.id }))
  await call('record_findings', { ...finding, projectId: video.id })
  const shared = await call('style_references', { projectId: slides.id, shared: true, id: sharedRef.id })
  assert.equal(shared.items[0].findings, finding.findings)
  assert.equal((await prompt(other.id)).projectBrief, undefined)
  assert.equal((await call('style_references', { projectId: other.id, shared: true })).total, 0)
  assert.equal((await read(video.id, 'style')).effective.voice, 'Conversational')
  const { effective } = await read(slides.id, 'style')
  assert.equal(effective.voice, 'Formal')
  assert.equal(effective.privacy, 'Remove GPS\nHide addresses\nRemove names')
  const path = join(store.projectFolder(project.id), 'PROJECT.md')
  writeFileSync(path, 'Changed in an editor')
  assert.equal((await prompt(video.id)).projectBrief, 'Changed in an editor')
  await assert.rejects(
    store.projectBrief(project.id, { brief: 'Clobber', previous: 'Explain the evidence.' }),
    { status: 409 }
  )
  assert.equal(readFileSync(path, 'utf8'), 'Changed in an editor')
  assert.equal((await read(video.id, 'summary')).projectBrief, 'Changed in an editor')

  const empty = await store.create({ name: 'Empty', projectOnly: true })
  const list = await call('workspace_overview', { projectsOnly: true, search: 'empty' })
  assert.deepEqual(list.items, [{ parentId: empty.id, name: 'Empty' }])
  const companion = { sourceId: slides.id, mode: 'video', name: 'Companion' }
  await assert.rejects(call('create_production', { parentId: empty.id, ...companion }), /this project/)
  const copy = await call('create_production', { parentId: project.id, ...companion })
  assert.equal(copy.parentId, project.id)
  assert.equal((await read(copy.id, 'story')).brief, slides.brief)
  assert.equal(
    (await read(copy.id, 'style')).effective.privacy,
    'Remove GPS\nHide addresses\nRemove names'
  )
  const manifest = join(store.projectFolder(project.id), '.storybench.json')
  const owner = JSON.parse(readFileSync(manifest, 'utf8'))
  owner.outputIds = owner.outputIds.filter((id) => id !== slides.id)
  writeFileSync(manifest, JSON.stringify(owner))
  assert.equal((await prompt(slides.id)).projectStyleUnavailable, true)
  const missing = await read(slides.id, 'style')
  assert.equal(missing.effective, undefined)
  assert.match(missing.instruction, /reconnect/)
  const guide = await call('pipeline_skill', { projectId: slides.id, mode: 'slides', step: 'build' })
  assert.equal(guide.projectStyleUnavailable, true)
  assert.equal(guide.tools, undefined)
})

test('import_source only files a request until the creator approves it', async (t) => {
  const root = temp(t)
  const outside = temp(t)
  const { client, call } = await start(root, temp(t))
  t.after(() => client.close())
  const tool = (await client.listTools()).tools.find((item) => item.name === 'import_source')
  assert.equal(tool.annotations.destructiveHint, true)
  const { id: projectId } = await call('create_project', { template: 'walkthrough', name: 'Import' })
  const original = join(outside, 'Take 1.mp4')
  writeFileSync(original, 'take one')
  const result = await call('import_source', { projectId, paths: [original], folder: 'recordings' })
  assert.equal(result.status, 'awaiting creator approval')
  assert.equal(result.files, 1)
  assert.match(result.next, /approve the import in Assets/)
  assert.equal(readFileSync(original, 'utf8'), 'take one')
  const store = new Store(root)
  const [request] = await store.importRequests(projectId)
  assert.equal(request.id, result.requestId)
  const moved = await store.decideImport(projectId, request.id, true)
  assert.equal(moved.files[0].path, 'Source/recordings/Take 1.mp4')
  assert.throws(() => readFileSync(original))
  store.close()
  await assert.rejects(call('import_source', { projectId, paths: ['Take 1.mp4'] }), /absolute/)
})
