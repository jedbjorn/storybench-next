import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { connections, installSkills } from '../lib/agents.js'
import { Store } from '../lib/store.js'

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
  assert.equal((await client.listTools()).tools.length, 7)
  const overview = await call('workspace_overview')
  assert.equal(overview.root, root)
  assert.equal(overview.total, 0)
  assert.equal(overview.pipelinesAvailable, false)
  const company = { voice: 'Direct', privacy: 'Hide customer information' }
  const global = { globalVersion: overview.globalVersion, style: company }
  await call('update_global_style', global)
  await assert.rejects(call('update_global_style', global), /style changed/)
  const p = await call('create_project', { template: 'walkthrough', name: 'Demo α' })
  const projectId = p.id
  const get = (scope, options) => call('project_context', { projectId, scope, ...options })
  await assert.rejects(
    call('pipeline_skill', { projectId, mode: 'slides', step: 'build' }),
    /No Arch pipelines/
  )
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
    mode: 'slides',
    style: { voice: 'Technical', privacy: 'Hide dashboard IDs' }
  })
  assert.equal(updated.mode, 'slides')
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
  const frameArgs = execFileSync('/bin/sh', ['-c', 'printf "%s\\n" ' + feedback.frameCommand], {
    encoding: 'utf8'
  })
  assert.deepEqual(frameArgs.trimEnd().split('\n'), [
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
  symlinkSync(join(folder, relative), join(folder, 'Work', 'link.mp4'))
  await assert.rejects(call('register_artifact', { projectId, path: 'Work/link.mp4' }))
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

test('pipeline bridge resolves external Arch plugin paths per production, checks steps', async (t) => {
  const root = temp(t)
  const checkout = temp(t)
  const { client, call } = await start(root, checkout)
  t.after(() => client.close())
  const { id: projectId } = await call('create_project', { name: 'Display', template: 'walkthrough' })
  const workspaces = new Set()
  for (const [mode, step, name, entry] of [
    ['video', 'draft', 'video-pipeline', 'channel.py'],
    ['video', 'thumbnails', 'video-pipeline', 'channel.py'],
    ['video', 'publish', 'video-pipeline', 'channel.py'],
    ['slides', 'build', 'presentation-pipeline', 'deck.py'],
    ['slides', 'outline', 'presentation-pipeline', 'deck.py']
  ]) {
    const base = join(checkout, 'plugins', 'arch-linux', name)
    const skill = join(base, 'skills', step, 'SKILL.md')
    for (const file of [skill, join(base, 'tools', entry), join(base, 'delegation.md')]) {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, 'fixture')
    }
    const plan = await call('pipeline_skill', { projectId, mode, step })
    assert.equal(plan.skill, skill)
    assert.equal(plan.configured, false)
    assert.match(plan.style.video, /No intro/)
    if (['thumbnails', 'publish', 'build'].includes(step)) {
      assert.match(plan.handoff.join(' '), /Never upload automatically/)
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
    const args = execFileSync(
      '/bin/sh',
      ['-c', id + '() { printf "%s\\n" "$@"; }\n' + config.split('\n')[0]],
      { encoding: 'utf8' }
    )
    assert.deepEqual(args.trimEnd().split('\n').slice(-5), [
      process.execPath,
      bin,
      'mcp',
      '--root',
      resolve(root)
    ])
  }
  execFileSync(process.execPath, [bin, 'skills', '--root', root])
  await installSkills(root)
  const dest = join(root, '.opencode', 'skills', 'storybench-video', 'SKILL.md')
  assert.match(readFileSync(dest, 'utf8'), /pipeline_skill/)
  writeFileSync(dest, 'custom')
  await assert.rejects(installSkills(root), /Preserving/)
  assert.equal(readFileSync(dest, 'utf8'), 'custom')
  const fresh = temp(t)
  symlinkSync(root, join(fresh, '.opencode'))
  await assert.rejects(installSkills(fresh), /directory/)
})

// Set STORYBENCH_TEST_PLUGINS to a trusted checkout to exercise the actual
// Arch pipeline. The default fixture has the same on-disk contract.
test('explicit plugin intermediate registration reclaims the cut in place and preserves its sources', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'storybench production-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const plugin = process.env.STORYBENCH_TEST_PLUGINS
  const { client, call } = await start(root, plugin || temp(t))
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
  if (plugin) {
    const plan = await call('pipeline_skill', { projectId, mode: 'video', step: 'draft' })
    const run = (tool, args) =>
      execFileSync('python3', ['-B', join(plan.tools, tool), ...args], { cwd: project, timeout: 30000 })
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
    const command = review.frameCommand.replace('NOTE_ID', review.items[0].id) + ' --output "$1"'
    execFileSync('/bin/sh', ['-c', command, 'frame', output])
    assert.equal(readFileSync(output).toString('ascii', 1, 4), 'PNG')
  } else {
    for (const relative of [raw, transcript, edit, resolved, cut]) {
      mkdirSync(dirname(join(project, relative)), { recursive: true })
      writeFileSync(join(project, relative), relative)
    }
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

test('local proofs and optional Canva metadata stay local, preserve human choice and survive mode changes', async (t) => {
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
  await store.update(projectId, { choice: local.fileId, mode: 'slides' }, 'user', first.revision)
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
