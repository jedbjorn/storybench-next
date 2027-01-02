import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { argumentsFor, launch, legacyBin, snapshot } from './launch.mjs'
import { expectNativeInstructions, expectNativePipeline, expectNativeTools } from './intentional.mjs'
import {
  callbacks,
  deckTurn,
  lead,
  library,
  reviewBox,
  source,
  speechFixture,
  transcript,
  worker,
  workerId
} from './fixtures.mjs'
import { connectWire } from './wire.mjs'

const target = process.env.SB_MCP_TARGET
const expectedVersion = target === 'baseline' ? '3.19.0' : '4.0.0'
const videoChat = { STORYBENCH_CHAT_MODE: 'video', STORYBENCH_CHAT_PAGE: 'story' }
const slideChat = { STORYBENCH_CHAT_MODE: 'slides', STORYBENCH_CHAT_PAGE: 'story' }
const latest = '2025-11-25'
const clientInfo = { name: 'storybench-mcp-parity', version: '1' }

function initialize(session, protocolVersion = latest) {
  return session.request('initialize', { protocolVersion, clientInfo, capabilities: {} })
}

async function pair(t, root, { project, surface, env } = {}) {
  const args = argumentsFor(root, project, surface)
  const control = await connectWire(t, args, env, 'baseline')
  const candidate = await connectWire(t, args, env, target)
  return [control, candidate]
}

function assertInitialize(control, candidate, protocolVersion, env) {
  const left = structuredClone(control.result)
  const right = structuredClone(candidate.result)
  assert.equal(left?.serverInfo?.version, '3.19.0')
  assert.equal(right?.serverInfo?.version, expectedVersion)
  assert.equal(left.protocolVersion, protocolVersion)
  assert.equal(left.serverInfo.name, 'storybench')
  assert.ok(left.instructions.length)
  left.serverInfo.version = right.serverInfo.version
  if (target === 'native')
    left.instructions = expectNativeInstructions(left.instructions, env?.STORYBENCH_WORKER === '1')
  assert.deepEqual(right, left)
}

async function ready(t, root, scope, compareInitialization = false) {
  const sessions = await pair(t, root, scope)
  const [control, candidate] = await Promise.all(sessions.map((session) => initialize(session)))
  if (compareInitialization) assertInitialize(control, candidate, latest, scope?.env)
  for (const { result } of [control, candidate]) {
    assert.equal(result?.serverInfo?.name, 'storybench')
    assert.equal(result?.protocolVersion, latest)
  }
  sessions.forEach((session) => session.notify('notifications/initialized'))
  return sessions
}

function compare(control, candidate, description) {
  assert.deepEqual(candidate, control, description)
  return candidate
}

function decodeCall(reply) {
  if (reply.result && !reply.result.isError) {
    reply.result.content = reply.result.content.map((item) =>
      item.type === 'text' ? { ...item, text: JSON.parse(item.text) } : item
    )
  }
  return reply
}

async function invoke(sessions, name, args) {
  return Promise.all(
    sessions.map(async (session) =>
      decodeCall(await session.request('tools/call', { name, arguments: args }))
    )
  )
}

async function expectCall(sessions, name, args, status = 'success') {
  const [control, candidate] = await invoke(sessions, name, args)
  const result = compare(control, candidate, name + ' ' + JSON.stringify(args)).result
  if (status === 'success') {
    assert.equal(result.isError, undefined, name + ' returned ' + JSON.stringify(result.content))
    return result.content[0]?.text
  }
  assert.equal(result.isError, true)
  assert.match(result.content[0]?.text, status)
}

function shellCommand(parts) {
  const windows = process.platform === 'win32'
  const quote = (part) =>
    "'" + (windows ? part.replace(/['‘’]/g, '$&$&') : part.replaceAll("'", "'\\''")) + "'"
  return (windows ? '& ' : '') + parts.map(quote).join(' ')
}

test('stdio contract against frozen 3.19.0', { timeout: 180000 }, async (t) => {
  const { root, parent, video, deck, ref, sourceRef, option, surface, folder } = await library(t)
  const projectId = video.id
  const research = { ...worker, STORYBENCH_ITERATION_STAGE: 'research' }
  const arcResearch = {
    ...research,
    STORYBENCH_ARC: 'research',
    STORYBENCH_ARC_BRIEF: 'field-notes',
    STORYBENCH_ARC_TRANSCRIPT_REF: JSON.stringify(ref)
  }
  const adminLibrary = { project: 'library', env: { ...lead, STORYBENCH_CHAT_MODE: 'library' } }
  const adminProject = { project: parent.id, env: { ...lead, STORYBENCH_CHAT_MODE: 'project' } }
  const manual = { project: projectId, env: { ...videoChat, ...lead } }

  const scopes = {
    external: {},
    bound: { project: projectId },
    'bound review surface': { project: projectId, surface },
    'library admin': adminLibrary,
    'project admin': adminProject,
    'bound video without turn': { project: projectId, env: videoChat },
    'video manual lead': manual,
    'short video lead': {
      project: projectId,
      env: { ...videoChat, ...lead, STORYBENCH_STORY_FORMAT: 'short' }
    },
    'video Arcs lead': { project: projectId, env: { ...manual.env, STORYBENCH_CHAT_PAGE: 'arcs' } },
    'slides lead': { project: deck.id, env: { ...slideChat, ...lead } },
    'deck options lead': {
      project: deck.id,
      env: { ...slideChat, ...lead, STORYBENCH_CHAT_PAGE: 'arcs' }
    },
    'Canva-enabled video lead': { project: projectId, env: { ...manual.env, STORYBENCH_CANVA: '1' } },
    worker: { project: projectId, env: { ...videoChat, ...worker } },
    'worker without chat scope': { env: worker },
    'research worker': { project: projectId, env: research },
    'research worker with glance': {
      project: projectId,
      env: {
        ...research,
        STORYBENCH_GLANCE: JSON.stringify({ source, transcript, brief: 'field-notes' })
      }
    },
    'design worker with surface': {
      project: projectId,
      surface,
      env: { ...worker, STORYBENCH_ITERATION_STAGE: 'design' }
    },
    'bulk worker with target and prior': {
      project: projectId,
      env: {
        ...worker,
        STORYBENCH_ITERATION_STAGE: 'bulk',
        STORYBENCH_ITERATION_TARGET: 'assigned',
        STORYBENCH_ITERATION_FROM: 'prior'
      }
    },
    'review worker with target': {
      project: projectId,
      env: { ...worker, STORYBENCH_ITERATION_STAGE: 'review', STORYBENCH_ITERATION_TARGET: 'assigned' }
    },
    'Arc research with pinned transcript': { project: projectId, env: arcResearch },
    'Arc visual worker': { project: projectId, env: { ...research, STORYBENCH_ARC: 'visual' } },
    'Arc draft worker': {
      project: projectId,
      env: {
        ...worker,
        STORYBENCH_ITERATION_STAGE: 'design',
        STORYBENCH_ARC: 'draft',
        STORYBENCH_ARC_DRAFT: 'assigned'
      }
    },
    'Arc escalation worker': {
      project: projectId,
      env: {
        ...worker,
        STORYBENCH_ITERATION_STAGE: 'design',
        STORYBENCH_ARC: 'escalate',
        STORYBENCH_ARC_BRIEF: 'field-notes'
      }
    }
  }

  for (const [label, scope] of Object.entries(scopes)) {
    await t.test('catalog ' + label, async (t) => {
      const [control, candidate] = await ready(t, root, scope, true)
      const [expected, actual] = await Promise.all([
        control.request('tools/list', {}),
        candidate.request('tools/list', {})
      ])
      const baselineTools = expected.result.tools
      const expectedTools = target === 'native' ? expectNativeTools(baselineTools) : baselineTools
      const nativeTools = actual.result.tools
      const names = baselineTools.map(({ name }) => name)
      assert.ok(names.length)
      assert.equal(new Set(names).size, names.length)
      assert.deepEqual(
        nativeTools.map(({ name }) => name),
        names
      )
      for (const [index, tool] of expectedTools.entries())
        assert.deepEqual(nativeTools[index], tool, 'Complete tool definition for ' + tool.name)
      compare(
        { ...expected, result: { ...expected.result, tools: expectedTools } },
        actual,
        'tools/list response envelope'
      )
      t.diagnostic(names.length + ' tools')
    })
  }

  await t.test('protocol negotiation and JSON-RPC errors', async (t) => {
    const sessions = await pair(t, root)
    for (const version of ['2025-06-18', '2024-11-05', '2099-12-31']) {
      const [control, candidate] = await Promise.all(
        sessions.map((session) => initialize(session, version))
      )
      assertInitialize(control, candidate, version === '2099-12-31' ? latest : version)
    }
    sessions.forEach((session) => session.notify('notifications/initialized'))
    for (const [method, params, code] of [
      ['ping', {}, undefined],
      ['parity/unknown', {}, -32601],
      ['tools/list', { cursor: 15 }, -32603],
      ['tools/call', { name: false, arguments: [] }, -32603]
    ]) {
      const [control, candidate] = await Promise.all(
        sessions.map((session) => session.request(method, params))
      )
      assert.equal(compare(control, candidate, method).error?.code, code)
    }
    assert.deepEqual(
      sessions.map(({ notifications }) => notifications),
      [[], []]
    )
  })

  await t.test('library search and all production context scopes', async (t) => {
    const sessions = await ready(t, root)
    for (const args of [{ search: 'FIELD NOTES', limit: 1 }, { projectsOnly: true }, { offset: 50 }]) {
      const body = await expectCall(sessions, 'workspace_overview', args)
      assert.equal(body.root, root)
    }
    for (const scope of [
      'summary',
      'story',
      'style',
      'files',
      'html',
      'options',
      'history',
      'postures'
    ]) {
      const body = await expectCall(sessions, 'project_context', { projectId, scope, limit: 1 })
      if (scope === 'options') assert.equal(body.choice, option.id)
      if (scope === 'html') assert.equal(body.items[0]?.path, 'Assets/report/index.html')
      if (scope === 'story') assert.equal(body.items[0]?.title, 'The map')
    }
    const short = await expectCall(sessions, 'project_context', {
      projectId,
      scope: 'story',
      storyFormat: 'short'
    })
    assert.deepEqual(
      short.items.map(({ title }) => title),
      ['Short opening', 'Short closing']
    )
  })

  await t.test('execute the feedback frame command returned by MCP', async (t) => {
    const { captureFromCommand } = await import(
      pathToFileURL(join(snapshot, 'test', 'test-platform.js')).href
    )
    const sessions = await ready(t, root)
    const replies = await invoke(sessions, 'project_context', {
      projectId,
      scope: 'feedback',
      mode: 'video'
    })
    for (const [index, reply] of replies.entries()) {
      assert.equal(reply.result.isError, undefined)
      const body = reply.result.content[0].text
      const { command, args } = launch(
        argumentsFor(root, projectId),
        {},
        index === 0 ? 'baseline' : target
      )
      const entry = args.slice(0, args.indexOf('mcp'))
      assert.equal(
        body.frameCommand,
        shellCommand([
          command,
          ...entry,
          'frame',
          '--root',
          root,
          '--project',
          projectId,
          '--note',
          'NOTE_ID'
        ])
      )
      assert.equal(body.items[0]?.text, 'Hold on the map')
      const { id } = body.items[0]
      assert.match(id, /^[0-9a-f-]+$/i)
      const output = join(process.env.SB_MCP_TRIAL, `review frame ${index}.png`)
      captureFromCommand(body.frameCommand.replace(/NOTE_ID'$/, id + "'"), output)
      const png = await readFile(output)
      assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
      assert.equal(png.readUInt32BE(16), 96)
      assert.equal(png.readUInt32BE(20), 64)
      body.frameCommand = 'validated launcher and frame arguments'
    }
    compare(...replies, 'Feedback body')
  })

  await t.test('bound errors and strict schema validation', async (t) => {
    const sessions = await ready(t, root, scopes.bound)
    for (const [name, args, message] of [
      ['create_project', {}, /not found/],
      ['project_context', { projectId: deck.id }, /bound to one production/],
      ['project_context', { projectId, scope: 'files', screenshotId: 'irrelevant' }, /Use style scope/],
      ['project_context', {}, /Invalid arguments/],
      ['project_context', { projectId, scope: 'unknown', limit: 51, more: true }, /Invalid arguments/],
      [
        'register_artifact',
        { projectId, path: 'Assets/layout.svg', option: { title: 'Test', page: 0, choice: true } },
        /Invalid arguments/
      ],
      ['update_project', { projectId, revision: video.revision }, /Provide a project change/],
      ['video_transcript', { projectId }, /Choose a timeline or a transcript/],
      ['video_ingest', { projectId, source: '../escape.mp4' }, /project-relative/],
      ['video_ingest', { projectId, source, language: 'EN-us' }, /Invalid arguments/]
    ])
      await expectCall(sessions, name, args, message)
  })

  await t.test(
    'review state persists across stdio sessions and linked artifacts are rejected',
    async (t) => {
      const feedback = { projectId, scope: 'feedback', mode: 'video' }
      let first
      await t.test('inspect creator review and reject unrelated edits', async (t) => {
        const sessions = await ready(t, root)
        const replies = await invoke(sessions, 'project_context', feedback)
        const bodies = replies.map(({ result }) => result.content[0].text)
        for (const body of bodies) {
          assert.equal(body.items[0].path, 'Drafts/Video/field-notes.mp4')
          assert.deepEqual(body.items[0].box, reviewBox)
          assert.equal(body.items[0].end, 0.8)
        }
        first = bodies
        const slides = await invoke(sessions, 'project_context', { ...feedback, mode: 'slides' })
        assert.deepEqual(
          slides.map(({ result }) => result.content[0].text.total),
          [0, 0]
        )
        const history = await expectCall(sessions, 'project_context', {
          projectId,
          scope: 'history',
          since: video.revision - 1
        })
        assert.equal(history.items[0].actor, 'user')
        const overview = await expectCall(sessions, 'workspace_overview', { search: 'field notes film' })
        assert.equal(overview.items[0].openFeedback, 1)
        await expectCall(
          sessions,
          'update_project',
          {
            projectId,
            revision: video.revision,
            notes: []
          },
          /Invalid arguments/
        )
        await expectCall(
          sessions,
          'register_artifact',
          { projectId, path: '../review.mp4' },
          /relative|path/
        )
        await expectCall(sessions, 'register_artifact', { projectId, path: source }, /Use Assets/)
        const windows = process.platform === 'win32'
        const link = windows ? 'Work/linked/field-notes.mp4' : 'Work/linked.mp4'
        await symlink(
          join(folder, windows ? 'Drafts/Video' : 'Drafts/Video/field-notes.mp4'),
          join(folder, windows ? 'Work/linked' : link),
          windows ? 'junction' : 'file'
        )
        const rejected = await invoke(sessions, 'register_artifact', { projectId, path: link })
        for (const { result } of rejected) assert.equal(result.isError, true)
        compare(...rejected, 'Linked artifact rejection')
      })
      await t.test('read the same note after both clients shut down', async (t) => {
        const sessions = await ready(t, root)
        const reopened = await invoke(sessions, 'project_context', feedback)
        assert.deepEqual(
          reopened.map(({ result }) => result.content[0].text),
          first
        )
      })
    }
  )

  await t.test('local video transcript and FFmpeg ingest bodies', async (t) => {
    const sessions = await ready(t, root, scopes.bound)
    for (const args of [{ limit: 1 }, { offset: 1, limit: 1 }, { view: 'words', search: 'map' }])
      await expectCall(sessions, 'video_transcript', { projectId, transcript, ...args })
    const probe = await expectCall(sessions, 'video_ingest', { projectId, source })
    assert.deepEqual(probe, { source, duration: 2, width: 96, height: 64, hasAudio: false })
    const noAudio = await expectCall(sessions, 'video_ingest', { projectId, source, transcribe: true })
    assert.equal(noAudio.status, 'no-audio')
    assert.equal(noAudio.transcript, null)
  })

  await t.test(
    'offline ingest child isolation, publication and reuse',
    {
      skip: process.platform === 'win32' && 'The synthetic uv fixture uses a POSIX shebang.'
    },
    async (t) => {
      const outputs = []
      for (const [label, mode] of [
        ['control', 'baseline'],
        ['candidate', target]
      ]) {
        const { relative, log, env } = await speechFixture(folder, label)
        const session = await connectWire(t, argumentsFor(root, projectId), env, mode)
        assert.equal((await initialize(session)).result?.protocolVersion, latest)
        session.notify('notifications/initialized')
        const args = {
          projectId,
          source: relative,
          transcribe: true,
          language: 'en',
          glossary: 'fixture $()'
        }
        const run = async () => {
          const reply = decodeCall(
            await session.request('tools/call', { name: 'video_ingest', arguments: args })
          )
          assert.equal(reply.result.isError, undefined, JSON.stringify(reply.result.content))
          return reply.result.content[0].text
        }
        const fresh = await run()
        assert.deepEqual(await run(), { ...fresh, reused: true })
        assert.equal(fresh.status, 'ready')
        assert.equal(fresh.reused, false)
        assert.equal(fresh.source, relative)
        assert.match(fresh.transcript, /^Work\/Video\/Transcripts\/[^/]+\.json$/)
        const saved = JSON.parse(await readFile(join(folder, fresh.transcript), 'utf8'))
        assert.equal(saved.audio, undefined)
        assert.equal(saved.segments[0].text, 'Keep four.')
        const [call, ...extra] = (await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse)
        assert.deepEqual(extra, [])
        assert.equal(call.offline, '1')
        assert.equal(call.pythonpath, undefined)
        assert.equal(call.uvConfig, undefined)
        assert.notEqual(call.cwd, folder)
        await assert.rejects(stat(call.cwd), { code: 'ENOENT' })
        for (const flag of [
          '--offline',
          '--no-config',
          '--no-project',
          '--no-env-file',
          '--no-python-downloads',
          '--no-build',
          '3.12',
          '-I',
          '--prompt=fixture $()'
        ]) {
          assert.ok(call.args.includes(flag), flag)
        }
        outputs.push({
          metadata: {
            ...fresh,
            source: 'validated fixture input',
            transcript: 'validated generated path'
          },
          saved
        })
      }
      compare(...outputs, 'Published transcript JSON and receipt metadata')
    }
  )

  await t.test('video and slide step guides, manual schema and bulk literal rejection', async (t) => {
    const sessions = await ready(t, root, manual)
    for (const operation of ['video_timeline', 'video_brief', 'video_rough_cut', 'render_video']) {
      const schema = await expectCall(sessions, 'manual_video', { projectId, operation })
      assert.equal(schema.operation, operation)
      assert.equal(schema.inputSchema.additionalProperties, false)
      assert.equal(Object.hasOwn(schema.inputSchema.properties, 'projectId'), false)
    }
    await expectCall(
      sessions,
      'manual_video',
      {
        projectId,
        operation: 'video_rough_cut',
        parameters: { projectId: deck.id }
      },
      /Unrecognized key/
    )
    for (const [mode, step] of [
      ['slides', 'build'],
      ['video', 'draft'],
      ['video', 'setup']
    ]) {
      const readPlan = async () => {
        const [control, candidate] = await invoke(sessions, 'pipeline_skill', { projectId, mode, step })
        assert.equal(control.result?.isError, undefined)
        const [item] = control.result.content
        if (target === 'native')
          item.text = await expectNativePipeline(item.text, { snapshot, mode, step })
        compare(control, candidate, `${mode} ${step} pipeline guide`)
        return candidate.result.content[0].text
      }
      const plan = await readPlan()
      assert.equal(plan.project, folder)
      assert.ok(plan.skill.endsWith('SKILL.md'))
      assert.equal(plan.configured, false)
      await mkdir(plan.workspace, { recursive: true })
      await writeFile(plan.profile, '{}')
      assert.equal((await readPlan()).configured, true)
      await rm(plan.profile)
    }
    const bulk = await ready(t, root, scopes['bulk worker with target and prior'])
    await expectCall(bulk, 'video_revision', { projectId, from: 'different' }, /Invalid arguments/)
    await expectCall(
      bulk,
      'register_artifact',
      { projectId, path: 'Drafts/Video/other.mp4' },
      /Invalid arguments/
    )
  })

  await t.test('library, project and production admin discovery and batch receipts', async (t) => {
    const all = await ready(t, root, adminLibrary)
    const project = await ready(t, root, adminProject)
    const bound = await ready(t, root, scopes.bound)
    const call = (sessions, operation, parameters, status) =>
      expectCall(sessions, 'workspace_admin', { operation, parameters }, status)
    await call(all, 'discover')
    await call(all, 'discover', { section: 'videos', search: 'field', limit: 1 })
    await call(project, 'project', {})
    await call(project, 'production', { productionId: projectId, scope: 'story', limit: 1 })
    await call(project, 'project', { projectId: deck.id }, /Invalid input/)
    await call(bound, 'discover', {}, /Invalid arguments/)
    const batch = await call(bound, 'ingest', {
      items: [{ source }, { source: 'Source/missing.mp4' }, { source, transcribe: true }]
    })
    assert.equal(batch.failed, 1)
    assert.equal(batch.items[0].source, source)
    assert.equal(batch.items[2].status, 'no-audio')
  })

  await t.test('bound surface PNG and stale schema protection', async (t) => {
    const scope = scopes['bound review surface']
    const sessions = await ready(t, root, scope)
    const replies = await invoke(sessions, 'surface_frame', {})
    const image = compare(...replies, 'Captured video frame').result.content[0]
    assert.equal(image.type, 'image')
    assert.equal(image.mimeType, 'image/png')
    assert.equal(Buffer.from(image.data, 'base64').subarray(1, 4).toString(), 'PNG')
    await expectCall(sessions, 'surface_frame', { projectId }, /Invalid arguments/)
    const stale = await ready(t, root, {
      ...scope,
      surface: { ...surface, changedAt: '2020-01-01T00:00:00.000Z' }
    })
    await expectCall(stale, 'surface_frame', {}, /selected draft has changed/)
  })

  await t.test('provider, deck options and worker callback envelopes', async (t) => {
    const { port, receipts } = await callbacks(t, root)
    const env = { ...manual.env, STORYBENCH_PORT: port, STORYBENCH_CANVA: '1' }
    const sessions = await ready(t, root, { project: projectId, env })
    const calls = [
      ['available_agents', { projectId, provider: 'codex', search: 'fixture', offset: 2 }],
      ['available_agents', { projectId, provider: 'claude' }],
      ['available_agents', { projectId, provider: 'opencode' }],
      ['delegation_plan', { projectId }],
      ['ask_creator', { projectId, prompt: 'Continue the edit?' }],
      ['canva', { projectId, operation: 'upload-artwork', parameters: { title: 'Fixture only' } }],
      ['agent_status', { projectId, workerId, waitSeconds: 0 }]
    ]
    for (const [name, args] of calls) {
      const body = await expectCall(sessions, name, args)
      assert.deepEqual(body, { fixtureReceipt: name, acknowledged: true })
    }
    const cancel = { projectId, workerId }
    await expectCall(sessions, 'cancel_agent', cancel, /Fixture worker already completed/)
    const { length } = receipts
    await expectCall(
      sessions,
      'available_agents',
      { projectId, provider: 'unlisted' },
      /Invalid arguments/
    )
    await expectCall(sessions, 'canva', { projectId: deck.id }, /bound to one production/)
    assert.equal(receipts.length, length)
    const deckSessions = await ready(t, root, {
      project: deck.id,
      env: { ...scopes['deck options lead'].env, STORYBENCH_PORT: port }
    })
    await expectCall(deckSessions, 'story_options', { projectId: deck.id, index: 0 })
    const workerSessions = await ready(t, root, {
      project: projectId,
      env: { ...research, STORYBENCH_PORT: port }
    })
    await expectCall(workerSessions, 'ask_creator', { projectId, prompt: 'Which take?' })
    const expected = [
      ...calls,
      ['cancel_agent', cancel],
      ['story_options', { projectId: deck.id, index: 0 }],
      ['ask_creator', { projectId, prompt: 'Which take?' }]
    ]
    const sessionsByRole = [undefined, undefined, undefined]
    for (const [index, [name, args]] of expected.entries()) {
      const role = index < calls.length + 1 ? 0 : index === calls.length + 1 ? 1 : 2
      const recorded = receipts.slice(index * 2, index * 2 + 2)
      const sessionIds = recorded.map(({ session }) => session).sort()
      assert.equal(new Set(sessionIds).size, 2)
      sessionsByRole[role] ??= sessionIds
      assert.deepEqual(sessionIds, sessionsByRole[role])
      for (const receipt of recorded) {
        const { session, ...body } = receipt
        assert.match(session, /^[0-9a-f-]{36}$/)
        assert.deepEqual(body, {
          header: '1',
          name,
          args,
          root,
          token: role === 2 ? worker.STORYBENCH_ASK : lead.STORYBENCH_TURN
        })
      }
    }
    assert.equal(receipts.length, expected.length * 2)
    assert.equal(new Set(sessionsByRole.flat()).size, 6)
  })

  await t.test('Arc visual scout callback and JPEG opt-in', async (t) => {
    const { port, receipts } = await callbacks(t, root, [sourceRef])
    const sessions = await ready(t, root, {
      project: projectId,
      env: { ...scopes['Arc visual worker'].env, STORYBENCH_PORT: port }
    })
    await expectCall(sessions, 'video_scout', { projectId, sources: [source] }, /Invalid arguments/)
    await expectCall(sessions, 'video_scout', { projectId: deck.id }, /bound to one production/)
    assert.deepEqual(receipts, [])
    const args = { projectId, preview: true }
    const previews = await invoke(sessions, 'video_scout', args)
    const result = compare(...previews, 'Scoped scout images and metadata').result
    assert.equal(result.isError, undefined, JSON.stringify(result.content))
    const [report, image] = result.content
    assert.ok(report.text.samples.length)
    assert.ok(report.text.samples.every((sample) => sample.source === source))
    assert.equal(image.type, 'image')
    assert.equal(image.mimeType, 'image/jpeg')
    assert.equal(Buffer.from(image.data, 'base64').subarray(0, 3).toString('hex'), 'ffd8ff')
    const metadata = compare(
      ...(await invoke(sessions, 'video_scout', { projectId })),
      'Scout metadata cache'
    )
    assert.deepEqual(metadata.result.content, [report])
    const evidence = receipts.filter(({ name }) => name === 'arc_evidence')
    const previewsSent = receipts.filter(({ name }) => name === 'scout_receipt')
    assert.equal(evidence.length, 4)
    assert.equal(previewsSent.length, 2)
    for (const receipt of [...evidence, ...previewsSent]) {
      assert.equal(receipt.token, worker.STORYBENCH_ASK)
      assert.equal(receipt.root, root)
      assert.equal(receipt.args.projectId, projectId)
      if (receipt.name === 'scout_receipt')
        assert.deepEqual(
          receipt.args.samples,
          report.text.samples.map(({ id, source, time }) => ({ id, source, time }))
        )
    }
  })

  await t.test(
    'deck option submission and filtered provider results through frozen dispatch',
    async (t) => {
      const titles = ['Make the map first', 'Follow the field visit']
      const documents = titles.map((title) =>
        [
          '# ' + title,
          '## TLDR Summary',
          'Organize the deck around one choice.',
          '## Open',
          'Start with ' + title.toLowerCase() + '.',
          '## Beats',
          '- Present the initial idea.\n- Show the consequences.',
          '## Close',
          'Summarize what the audience can reuse.',
          '## Why this arc',
          'It gives the audience one point of comparison.'
        ].join('\n\n')
      )
      const summaries = []
      for (const [label, mode] of [
        ['control', 'baseline'],
        ['candidate', target]
      ]) {
        const { result, state, unchanged, project } = await deckTurn(
          t,
          label,
          async ({ mcp, projectId }) => {
            assert.equal(mcp.command, process.execPath)
            const [bin, ...args] = mcp.args
            assert.equal(bin, legacyBin)
            const session = await connectWire(t, args, mcp.env, mode)
            assert.equal((await initialize(session)).result?.protocolVersion, latest)
            session.notify('notifications/initialized')
            async function call(name, args, error, connection = session) {
              const reply = decodeCall(
                await connection.request('tools/call', { name, arguments: { projectId, ...args } })
              )
              assert.equal(
                reply.result.isError,
                error ? true : undefined,
                JSON.stringify(reply.result.content)
              )
              const value = reply.result.content[0].text
              if (error) assert.match(value, error)
              return value
            }
            const empty = await call('story_options', {})
            assert.equal(empty.round, null)
            await call(
              'story_options',
              { baseRevision: empty.revision + 1, documents },
              /current baseRevision/
            )
            const saved = await call('story_options', { baseRevision: empty.revision, documents })
            const detail = await call('story_options', { round: saved.round, index: 1 })
            await call('available_agents', {}, /not found/)
            const story = await connectWire(t, args, { ...mcp.env, STORYBENCH_CHAT_PAGE: 'story' }, mode)
            assert.equal((await initialize(story)).result?.protocolVersion, latest)
            story.notify('notifications/initialized')
            const providers = []
            for (const provider of ['codex', 'claude', 'opencode']) {
              const available = await call(
                'available_agents',
                { provider, search: 'FIXTURE' },
                undefined,
                story
              )
              assert.equal(available.total, 1)
              assert.equal(available.items[0]?.model, provider + '-fixture')
              assert.deepEqual(
                await call(
                  'available_agents',
                  { provider, search: 'FIXTURE', offset: 1 },
                  undefined,
                  story
                ),
                {
                  total: 1,
                  items: []
                }
              )
              providers.push(available)
            }
            return { saved, detail, providers }
          }
        )
        assert.deepEqual(unchanged.beats, project.beats)
        assert.equal(state.chosen, null)
        assert.deepEqual(
          state.round.documents.map(({ title }) => title),
          titles
        )
        const roundId = state.round.id
        assert.match(roundId, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/)
        function normalizedRound(body) {
          assert.equal(body.round, roundId)
          return {
            ...body,
            round: '<round>',
            options: body.options.map((option, index) => {
              const filename = ['A.md', 'B.md'][index]
              assert.equal(option.path, 'Arcs/' + roundId + '/' + filename)
              assert.equal(option.path, state.round.documents[index].path)
              return { ...option, path: 'Arcs/<round>/' + filename }
            })
          }
        }
        assert.match(result.detail.markdown, /Follow the field visit/)
        summaries.push({
          ...result,
          saved: normalizedRound(result.saved),
          detail: normalizedRound(result.detail)
        })
      }
      compare(...summaries, 'Deck option and provider tool bodies')
    }
  )

  await t.test('Arc transcript pin survives a same-path replacement', async (t) => {
    const sessions = await ready(t, root, scopes['Arc research with pinned transcript'])
    const args = { projectId, transcript }
    const before = await expectCall(sessions, 'video_transcript', args)
    assert.equal(before.items[0]?.text, 'Keep four.')
    await expectCall(
      sessions,
      'video_transcript',
      { ...args, transcript: 'Work/not-assigned.json' },
      /Invalid arguments/
    )
    const replacement = join(folder, 'Work', 'replacement.json')
    await writeFile(replacement, JSON.stringify({ duration: 2, segments: [] }))
    await rename(replacement, join(folder, transcript))
    await expectCall(sessions, 'video_transcript', args, /Video input changed/)
  })
})
