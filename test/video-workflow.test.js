import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { arcTemplate } from '../lib/arc-document.js'
import { runtimeEnv } from '../lib/platform.js'
import { start } from '../lib/server.js'
import { clientName, fixtureClient } from './test-platform.js'

const exec = promisify(execFile)
const source = 'Source/recording.mp4'
const transcript = 'Work/transcript.json'
const name = 'edit-fixture'
const decision =
  'Keep the first take at 0.4–2.2 seconds. Preserve the spoken claim and exclude the false start.'
const stageUsage = { research: 31, design: 53, bulk: 37, review: 47 }
const sampleTimes = [0.2, 0.76, 1.32]
const expectedFrames = sampleTimes.map((time) => Math.floor(time * 25))

function usage(total, complete = true, model) {
  return { input: total - 7, output: 7, total, complete, ...(model && { model }) }
}

const models = {
  codex: [
    { id: 'lead-fixture', name: 'Lead fixture', default: true },
    { id: 'astra-3', name: 'Astra 3' }
  ],
  claude: [{ id: 'sonnet-2', name: 'Sonnet 2', default: true }]
}

async function media(folder) {
  const tone = '0.15*sin(2*PI*440*t)*between(t\\,0.8\\,1.8)+0.15*sin(2*PI*460*t)*between(t\\,2.4\\,3)'
  await exec(
    'ffmpeg',
    [
      '-v',
      'error',
      '-nostdin',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=64x64:r=25:d=4',
      '-f',
      'lavfi',
      '-i',
      `aevalsrc=${tone}:s=48000:d=4`,
      '-c:v',
      'libx264',
      '-threads',
      '2',
      '-c:a',
      'aac',
      path.join(folder, source)
    ],
    { env: runtimeEnv(), timeout: 15000 }
  )
  const spoken = (start, text) => {
    const words = text
      .split(' ')
      .map((word, i) => ({ word, start: start + i / 5, end: start + (i + 1) / 5 }))
    return { start, end: words.at(-1).end, text, words }
  }
  await writeFile(
    path.join(folder, transcript),
    JSON.stringify({
      duration: 4,
      segments: [spoken(0.9, 'We kept four jars.'), spoken(2.4, 'Wait, restart here.')]
    })
  )
}

async function withMcp(mcp, projectId, fn) {
  const client = new Client({ name: 'video-workflow-test', version: '1' })
  try {
    await client.connect(new StdioClientTransport(mcp), { timeout: 10000 })
    const raw = async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: { projectId, ...args } }, undefined, {
        timeout: 20000
      })
      if (result.isError) throw Error(result.content[0].text)
      return result.content
    }
    const call = async (name, args) => JSON.parse((await raw(name, args))[0].text)
    return await fn({ call, raw, tools: (await client.listTools()).tools })
  } finally {
    await client.close()
  }
}

async function fixture(t, scenario) {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), 'storybench-workflow-')))
  let app
  t.after(async () => {
    if (app) {
      app.server.closeAllConnections()
      await new Promise((resolve) => app.server.close(resolve))
    }
    await rm(home, { recursive: true, force: true })
  })
  await Promise.all(Object.keys(models).map((provider) => fixtureClient(home, provider)))
  const invoked = [],
    evidence = {},
    researching = Promise.withResolvers()
  const explore = ['arcs', 'deny-glance'].includes(scenario)
  let projectId, currentStage

  async function runAgent({ mcp, onSession, onText, onUsage, prompt, signal, model, effort }) {
    const stage = mcp.env.STORYBENCH_ITERATION_STAGE
    if (!stage) {
      onSession('fixture-lead-session')
      onUsage(usage(29, true, model))
      await withMcp(mcp, projectId, async ({ call }) => {
        evidence.plan = await call(
          'delegate_iteration',
          evidence.repeat
            ? {
                name: 'second',
                scope: 'edit',
                request: 'Review the closing beat.',
                from: name
              }
            : {
                name,
                scope: explore && !evidence.chosen ? 'arcs' : 'first-cut',
                ...(explore && !evidence.chosen && { glance: true }),
                request: evidence.chosen || 'Create a fact-checked first cut.',
                ...(evidence.chosen ? { round: evidence.round } : { source, transcript })
              }
        )
        evidence.wait = await call('wait_for_workers')
        if (explore && !evidence.chosen) {
          await assert.rejects(
            call('delegate_iteration', {
              name,
              scope: 'first-cut',
              source,
              transcript,
              request: 'Go ahead.'
            }),
            /next message/
          )
          await assert.rejects(
            call('delegate_task', { role: 'design', task: 'Render the first.' }),
            /next message/
          )
        }
        onText('Collected the video workflow reports.')
      })
      return
    }

    assert.equal(currentStage, undefined, 'Iteration stages execute one at a time')
    currentStage = stage
    invoked.push({ stage, model, effort })
    onUsage(usage(stageUsage[stage], scenario !== 'stop', model))
    try {
      if (stage === 'research' && scenario === 'stop') {
        researching.resolve()
        await delay(60000, null, { signal })
      }
      await withMcp(mcp, projectId, async ({ call, raw, tools }) => {
        const allowed = new Set(tools.map((tool) => tool.name))
        assert.equal(allowed.has('delegate_iteration'), false)
        if (stage === 'research') {
          const words = await call('video_transcript', {
            transcript,
            view: 'words',
            start: 0.9,
            end: 1.7
          })
          assert.deepEqual(
            words.items.map(({ word }) => word),
            ['We', 'kept', 'four', 'jars.']
          )
          if (scenario === 'research-failure') {
            onText('**BLOCKED** No brief was saved.')
            return
          }
          const saved = await call('video_brief', {
            brief: name,
            transcript,
            change: {
              entries: [
                {
                  kind: 'claim',
                  text: 'Four jars were kept.',
                  cite: [{ start: 0.9, end: 1.7, quote: 'We kept four jars.' }]
                },
                {
                  kind: 'avoid',
                  reason: 'false-start',
                  cite: [{ start: 2.35, end: 3.05, quote: 'Wait, restart here.' }]
                }
              ]
            }
          })
          assert.equal(saved.briefRevision, 1)
          assert.equal(allowed.has('video_glance'), explore)
          if (explore) {
            assert.equal(allowed.has('render_video'), false)
            assert.ok(prompt.includes('distinct story arcs'))
            const [meta, ...images] = await raw('video_glance')
            assert.equal(images.length, 1)
            assert.equal(images[0].mimeType, 'image/png')
            assert.deepEqual(JSON.parse(meta.text).samples, [1.3])
            await assert.rejects(raw('video_glance'), /existing preview/)
            assert(!allowed.has('video_scout'))
            const docs = [
              arcTemplate.replace('Arc title', 'An open question'),
              arcTemplate.replace('Arc title', 'Four jars first')
            ]
            await assert.rejects(call('video_arcs', { documents: [docs[0], 'invalid'] }))
            const received = await call('video_arcs', { documents: docs })
            assert.deepEqual(received.validated, ['An open question', 'Four jars first'])
            onText('Drafted two pitches.')
          } else onText('Saved the editorial brief.')
        } else if (stage === 'design') {
          assert.equal(allowed.has('render_video'), false)
          assert.equal(allowed.has('video_transcript'), false)
          assert.equal(allowed.has('video_glance'), false)
          if (explore) {
            assert.ok(prompt.includes(evidence.chosen))
            assert.ok(prompt.includes('Four jars first'))
            assert(!prompt.includes('An open question'))
          }
          if (evidence.repeat) {
            evidence.previous = prompt.includes('previousDirection') && prompt.includes(decision)
            onText('BLOCKED: Stop after checking the previous creative direction.')
            return
          }
          const brief = await call('video_brief', { brief: name })
          assert.equal(brief.items[0].text, 'Four jars were kept.')
          assert.equal(JSON.stringify(brief).includes('Wait, restart here'), false)
          onText(decision)
        } else if (stage === 'bulk') {
          assert.ok(prompt.includes(decision), 'Design handoff reaches assembly')
          evidence.draft = await call('video_rough_cut', {
            brief: name,
            name,
            source,
            transcript,
            ranges: [[0.4, 2.2]],
            width: 64,
            height: 64,
            fps: 25
          })
          assert.equal(evidence.draft.registered, true)
          onText('Rendered and registered the assigned cut.')
        } else if (stage === 'review') {
          assert.ok(prompt.includes(decision), 'Design handoff reaches QA')
          assert.equal(allowed.has('video_rough_cut'), false)
          if (scenario !== 'skip-proof') {
            const [text, ...images] = await raw('video_review', { name, times: sampleTimes })
            evidence.review = JSON.parse(text.text)
            assert.equal(images.length, expectedFrames.length)
            for (const image of images) {
              assert.equal(image.type, 'image')
              assert.equal(image.mimeType, 'image/png')
              assert.equal(Buffer.from(image.data, 'base64').toString('ascii', 1, 4), 'PNG')
            }
          }
          onText('PASS: The sampled cut satisfies the assignment.')
        } else {
          assert.fail(`Unexpected workflow stage ${stage}`)
        }
      })
    } finally {
      currentStage = undefined
    }
  }

  app = await start(path.join(home, 'Library'), 0, {
    home,
    env: { HOME: home, PATH: home },
    runAgent,
    listModels: async ({ executable }) =>
      models[clientName(executable)].map((model) => ({ ...model, efforts: ['medium', 'high'] }))
  })
  const { id } = await app.store.create({ name: 'Video workflow', template: 'walkthrough' })
  projectId = id
  const folder = app.store.projectFolder(projectId)
  await media(folder)
  async function post(route, data) {
    const response = await fetch(app.url + '/api/' + route, {
      method: 'POST',
      headers: { origin: app.url, 'x-storybench': '1' },
      body: JSON.stringify(data),
      signal: AbortSignal.timeout(20000)
    })
    const body = await response.json()
    if (!response.ok) throw Error(body.error)
    return body
  }
  const chat = (data) => post('chat/' + projectId, data)
  const plan = await post('delegation', {
    action: 'save',
    preset: 'balanced',
    roles: [
      {
        id: 'lead',
        label: 'Main chat',
        choices: [{ provider: 'codex', model: 'lead-fixture', effort: 'medium' }]
      }
    ]
  })
  assert.equal(plan.preset, 'balanced')
  const begun = await chat({
    action: 'send',
    text: 'Make the first cut.',
    surface: { mode: 'video', page: 'story' }
  })
  async function completed(id = begun.current) {
    for (let i = 0; i < 250; i++) {
      const value = await chat({ action: 'read', id })
      if (value.live?.approval) {
        const { id: turn, approval } = value.live
        assert.ok(explore && !evidence.approval)
        assert.match(approval.title, /Share sampled video frames/)
        assert.match(approval.detail, /unmasked frames/)
        evidence.approval = approval
        await chat({ action: 'approve', turn, request: approval.id, allow: scenario !== 'deny-glance' })
      }
      if (!value.live) {
        assert.equal(value.turns.length, 1)
        return { turn: value.turns[0], exported: await chat({ action: 'usage-report' }) }
      }
      await delay(40)
    }
    assert.fail('The video workflow did not finish in time.')
  }
  return {
    begun,
    chat,
    completed,
    invoked,
    evidence,
    researching,
    folder,
    decide: (data) => post('arcs/' + projectId, data),
    state: async () => await (await fetch(app.url + '/api/arcs/' + projectId)).json(),
    projectId,
    store: app.store
  }
}

test(
  'the in-app iteration calls real MCP tools, registers a cut, and records QA proof and usage',
  { timeout: 40000 },
  async (t) => {
    const { completed, invoked, evidence, folder, chat, store, projectId } = await fixture(t, 'success')
    const { turn, exported } = await completed()
    assert.equal(turn.error, null)
    assert.deepEqual(invoked, [
      { stage: 'research', model: 'sonnet-2', effort: 'high' },
      { stage: 'design', model: 'astra-3', effort: 'high' },
      { stage: 'bulk', model: 'sonnet-2', effort: 'high' },
      { stage: 'review', model: 'astra-3', effort: 'high' }
    ])
    assert.deepEqual(
      turn.workers.map(({ role, status }) => [role, status]),
      Object.keys(stageUsage).map((role) => [role, 'Completed'])
    )
    assert.equal(evidence.wait.paused, false)
    assert.equal(evidence.plan.briefReused, false)
    assert.deepEqual(evidence.wait.workers.at(-1).reviewFrames, expectedFrames)
    assert.equal(evidence.review.media.frames, 45)
    assert.equal(evidence.review.uncitedInCut, 0)
    const manifest = JSON.parse(await readFile(path.join(folder, evidence.draft.manifest), 'utf8'))
    assert.equal(evidence.review.sha256, manifest.sha256)
    assert.deepEqual(
      exported.turns[0].workers.map(({ usage }) => usage.total),
      Object.values(stageUsage)
    )
    assert.equal(exported.turns[0].workers[3].iterationId, evidence.plan.iterationId)
    assert.deepEqual(exported.turns[0].workers[3].reviewFrames, expectedFrames)
    assert.equal(exported.totals.workers.invocations, 4)
    assert.equal(exported.totals.workers.total, 168)
    assert.equal(exported.totals.total, 197)
    assert.equal(exported.totals.complete, true)
    assert.equal(JSON.stringify(exported).includes(decision), false)
    // Copy to Release retires the review draft. The staged cut stays revisable.
    const cut = (await store.get(projectId)).files.find(
      (f) => f.kind === 'draft' && f.path === 'Drafts/Video/' + name + '.mp4'
    )
    await store.release(projectId, cut.id)
    assert.equal((await store.get(projectId)).files.find((f) => f.id === cut.id).retired, true)
    evidence.repeat = true
    const next = await chat({
      action: 'send',
      text: 'Make an editorial revision.',
      surface: { mode: 'video', page: 'story' }
    })
    const again = await completed(next.current)
    assert.equal(evidence.plan.briefReused, true)
    assert.equal(evidence.previous, true)
    assert.deepEqual(
      again.turn.workers.map((job) => job.role),
      ['design', 'bulk', 'review']
    )
    assert.equal(invoked.length, 5)
  }
)

test(
  'a research blocker leaves premium stages unstarted and excluded from usage',
  { timeout: 40000 },
  async (t) => {
    const { completed, invoked, folder } = await fixture(t, 'research-failure')
    const { turn, exported } = await completed()
    assert.deepEqual(
      invoked.map(({ stage }) => stage),
      ['research']
    )
    assert.deepEqual(
      turn.workers.map(({ status, started }) => [status, started]),
      [
        ['Failed', true],
        ['Stopped', false],
        ['Stopped', false],
        ['Stopped', false]
      ]
    )
    assert.match(turn.workers[0].detail, /blocker/i)
    assert.equal(exported.totals.workers.invocations, 1)
    assert.equal(exported.totals.total, 60)
    assert.deepEqual(
      exported.turns[0].workers.map(({ usage }) => usage?.total ?? null),
      [31, null, null, null]
    )
    await assert.rejects(readFile(path.join(folder, 'Drafts/Video', name + '.mp4')), { code: 'ENOENT' })
  }
)

test(
  'QA cannot complete by reporting PASS without inspecting the assigned draft',
  { timeout: 40000 },
  async (t) => {
    const { completed, evidence } = await fixture(t, 'skip-proof')
    const { turn } = await completed()
    assert.equal(evidence.draft.registered, true)
    assert.deepEqual(
      turn.workers.map(({ status }) => status),
      ['Completed', 'Completed', 'Completed', 'Failed']
    )
    assert.match(turn.workers.at(-1).detail, /did not inspect.*video_review/)
    assert.equal(turn.workers.at(-1).reviewFrames, undefined)
  }
)

test(
  'stopping an iteration aborts the active worker and keeps queued stages from starting',
  { timeout: 40000 },
  async (t) => {
    const { begun, chat, completed, invoked, researching } = await fixture(t, 'stop')
    await researching.promise
    await chat({ action: 'stop', turn: begun.live.id })
    const { turn, exported } = await completed()
    assert.equal(turn.error, 'Stopped')
    assert.deepEqual(
      invoked.map(({ stage }) => stage),
      ['research']
    )
    assert.deepEqual(
      turn.workers.map(({ status }) => status),
      ['Stopped', 'Stopped', 'Stopped', 'Stopped']
    )
    assert.equal(exported.totals.workers.invocations, 1)
    assert.equal(exported.totals.workers.total, 31)
    assert.equal(exported.totals.workers.complete, false)
  }
)

test(
  'arc exploration stops after one research worker and carries the brief into a later cut',
  { timeout: 40000 },
  async (t) => {
    const { completed, invoked, evidence, folder, chat, decide, state } = await fixture(t, 'arcs')
    const { turn, exported } = await completed()
    assert.equal(turn.error, null)
    assert.deepEqual(
      invoked.map((w) => w.stage),
      ['research']
    )
    assert.equal(exported.turns[0].workers[0].scope, 'arcs')
    assert.equal(evidence.wait.workers[0].report, turn.workers[0].report)
    const options = await state()
    assert.equal(options.round.documents.length, 2)
    assert.equal(options.chosen, null)
    assert.equal(options.round.inputs.transcript, transcript)
    assert.equal(options.round.documents[0].sections.length, 5)
    assert.equal(options.round.id, turn.workers[0].arcRound)
    evidence.round = options.round.id
    assert.match(evidence.wait.workers[0].report, /Four jars first/)
    assert.equal(evidence.wait.workers[0].arcRound, evidence.round)
    const selection = { round: evidence.round, index: 1, action: 'choose', revision: options.revision }
    assert.deepEqual((await decide(selection)).chosen, { round: evidence.round, index: 1 })
    await assert.rejects(decide(selection))
    await assert.rejects(readFile(path.join(folder, 'Drafts/Video', name + '.mp4')), { code: 'ENOENT' })
    evidence.chosen = 'Lead with four jars and keep the first take.'
    const next = await chat({
      action: 'send',
      text: evidence.chosen,
      surface: { mode: 'video', page: 'story' }
    })
    const again = await completed(next.current)
    assert.equal(again.turn.error, null)
    assert.equal(evidence.plan.briefReused, true)
    assert.deepEqual(
      again.turn.workers.map((w) => [w.role, w.status]),
      [
        ['design', 'Completed'],
        ['bulk', 'Completed'],
        ['review', 'Completed']
      ]
    )
  }
)

test(
  'denying transcript-linked frames stops the proposal before any model sees source footage',
  { timeout: 30000 },
  async (t) => {
    const { completed, invoked, evidence, state } = await fixture(t, 'deny-glance')
    const { turn } = await completed()
    assert.ok(evidence.approval)
    assert.equal(turn.workers[0].status, 'Denied')
    assert.deepEqual(invoked, [])
    assert.equal((await state()).round, null)
  }
)
