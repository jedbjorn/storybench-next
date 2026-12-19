import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, realpath, rm, appendFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { changePosture } from '../lib/postures.js'
import { arcTemplate } from '../lib/arc-document.js'
import { readArcState } from '../lib/arc-store.js'
import { start } from '../lib/server.js'
import { runtimeEnv } from '../lib/platform.js'
import { fixtureClient } from './test-platform.js'

const sources = ['Source/one.mp4', 'Source/two.mp4']
const pitch = (title) => arcTemplate.replace('Arc title', title)
const direction = 'Show blue, then red, with a silent hard cut.'
const creatorBrief = 'Teach colour contrast through examples.'
const propose = {
  scope: 'arcs',
  name: 'colour',
  sources,
  glance: true,
  request: 'Pitch a silent comparison.'
}
const production = {
  scope: 'first-cut',
  name: 'chosen',
  request: 'Make my selected story into a silent draft.'
}

async function fixture(t) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'storybench-options-')))
  await fixtureClient(home, 'codex')
  let work, projectId, current, expected, app
  const models = []
  t.after(async () => {
    if (app) {
      app.server.closeAllConnections()
      await new Promise((resolve) => app.server.close(resolve))
    }
    await rm(home, { recursive: true, force: true })
  })
  const runAgent = async ({ model, stage, prompt, onSession, mcp, onText }) => {
    const client = new Client({ name: 'arc-test', version: '1' })
    try {
      await client.connect(new StdioClientTransport(mcp))
      const names = (await client.listTools()).tools.map((t) => t.name)
      const raw = async (name, args = {}) => {
        const r = await client.callTool({ name, arguments: { projectId, ...args } })
        if (r.isError) throw Error(r.content[0].text)
        return r.content
      }
      const call = async (name, args) => JSON.parse((await raw(name, args))[0].text)
      assert.match(prompt, /Give each shot room to breathe/)
      assert.match(prompt, /Opening style/)
      assert.doesNotMatch(prompt, /Old inactive scene|Earlier active scene/)
      assert.equal(names.includes('record_posture'), !stage)
      if (!stage) {
        onSession('lead-arc-test')
        current = await work({ names, raw, call, prompt })
        onText('The task is ready for review.')
        return
      }
      assert.match(prompt, /scope postures/)
      const older = await call('project_context', { scope: 'postures', topic: 'Opening style' })
      assert.deepEqual(
        older.items.map((item) => item.decision),
        ['Earlier active scene']
      )
      models.push([stage, model])
      const mode = mcp.env.STORYBENCH_ARC
      assert.ok(prompt.includes(creatorBrief))
      if (!mode) {
        assert.match(prompt, /Next beat\./)
        assert.match(prompt, /Hold on blue/)
        assert.doesNotMatch(prompt, /First beat\.|Describe the opening/)
        assert.ok(prompt.indexOf('Next beat.') < prompt.indexOf('Hold on blue'))
      }
      if (mode === 'visual') {
        assert.deepEqual(names.sort(), ['project_context', 'video_arcs', 'video_scout'])
        await assert.rejects(raw('video_scout', { sources: [sources[0]], preview: true }))
        if (expected !== 'skip-preview') {
          const [data, preview] = await raw('video_scout', { preview: true })
          assert.equal(preview.mimeType, 'image/jpeg')
          assert.equal(JSON.parse(data.text).coverage.sampledSources, 2)
        }
        const documents = [pitch('Red then blue'), pitch('Blue then red')]
        if (expected === 'both') {
          assert.match(prompt, /shortDocuments/)
          documents.push(pitch('Side by side'))
          await assert.rejects(call('video_arcs', { documents }), /shortDocuments/)
          await call('video_arcs', {
            documents,
            shortDocuments: ['Red', 'Blue', 'Purple'].map(pitch)
          })
        } else {
          if (expected === 'short' || expected === 'long') {
            assert.match(
              prompt,
              expected === 'short'
                ? /three distinct shorts series plans/
                : /three distinct long video plans/
            )
            await assert.rejects(call('video_arcs', { documents }), /three distinct/)
            documents.push(pitch('Side by side'))
          }
          await call('video_arcs', { documents })
        }
        onText('Submitted the pitches.')
      } else if (mode === 'escalate') {
        assert.equal(stage, 'design')
        assert.deepEqual(names.sort(), ['project_context', 'video_arcs'])
        assert.match(prompt, /A refined pair/)
        await call('video_arcs', { documents: [pitch('In motion'), pitch('In contrast')] })
        onText('Two further pitches.')
      } else if (stage === 'design') {
        assert.match(prompt, /In contrast/)
        assert.doesNotMatch(prompt, /In motion/)
        assert.match(prompt, /samples/)
        onText(direction)
      } else if (stage === 'bulk') {
        assert.match(prompt, /Show blue, then red/)
        assert.match(prompt, /silent AAC/)
        const definitions = (await client.listTools()).tools
        for (const name of ['render_video', 'video_rough_cut', 'video_revision']) {
          const schema = definitions.find((t) => t.name === name).inputSchema
          assert.equal(schema.properties.name.const, 'chosen')
          if (name === 'video_rough_cut') {
            const range = schema.properties.ranges.items
            assert.equal(range.items.type, 'number')
            assert.equal(range.minItems, 2)
            assert.equal(range.maxItems, 2)
          }
        }
        assert.equal(
          definitions.find((t) => t.name === 'register_artifact').inputSchema.properties.path.const,
          'Drafts/Video/chosen.mp4'
        )
        const active = await state()
        await assert.rejects(
          choose({ action: 'dismiss', revision: active.revision, round: active.round.id }),
          /cut is using the selected story option/
        )
        assert.equal((await state()).revision, active.revision)
        const result = await call('video_rough_cut', {
          name: 'chosen',
          sources,
          shots: [
            { sourceIndex: 1, src: [0.2, 1.2] },
            { sourceIndex: 0, src: [0.2, 1.2] }
          ],
          width: 96,
          height: 64,
          fps: 25
        })
        assert.equal(result.registered, true)
        await assert.rejects(
          call('render_video', {
            timeline: 'chosen',
            revision: 1,
            name: 'spare',
            width: 96,
            height: 64,
            fps: 25
          }),
          /chosen/
        )
        onText('Rendered the visual-only edit.')
      } else if (stage === 'review') {
        await assert.rejects(raw('video_review', { name: 'spare' }), /chosen/)
        const [text, ...images] = await raw('video_review', { name: 'chosen', times: [0.5, 1.5] })
        assert.equal(images.length, 2)
        const report = JSON.parse(text.text)
        assert.deepEqual(
          report.samples.map((s) => s.sourceIndex),
          [1, 0]
        )
        assert.equal(report.audio.levels.track, 'silence')
        onText('PASS. Verified the two shots.')
      } else assert.fail('Unexpected stage')
    } finally {
      await client.close()
    }
  }
  app = await start(join(home, 'Library'), 0, {
    home,
    env: { PATH: home, HOME: home },
    runAgent,
    listModels: async () =>
      ['Sol', 'Astra'].map((name) => ({ id: 'model-' + name, name, efforts: ['high'] }))
  })
  projectId = (
    await app.store.create({
      name: 'Colour studies',
      template: 'walkthrough',
      brief: creatorBrief
    })
  ).id
  const folder = app.store.projectFolder(projectId)
  const first = changePosture(folder, projectId, {
    action: 'add',
    revision: 0,
    topic: 'Opening style',
    decision: 'Old inactive scene'
  })
  changePosture(folder, projectId, {
    action: 'edit',
    revision: 1,
    id: first.items[0].id,
    decision: 'Earlier active scene'
  })
  for (const [index, decision] of [
    'Natural light',
    'Neutral tones',
    'Give each shot room to breathe'
  ].entries())
    changePosture(folder, projectId, { action: 'add', revision: index + 2, topic: 'Shots', decision })
  for (const [i, src] of sources.entries())
    execFileSync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=' + ['red', 'blue'][i] + ':s=96x64:r=25:d=2',
        '-an',
        '-c:v',
        'libx264',
        join(folder, src)
      ],
      { env: runtimeEnv() }
    )
  const request = async (route, body, origin = app.url) => {
    const res = await fetch(
      app.url + '/api/' + route,
      body
        ? {
            method: 'POST',
            headers: {
              ...(origin && { origin }),
              'X-Storybench': '1',
              'Content-Type': 'application/json'
            },
            body: JSON.stringify(body)
          }
        : {}
    )
    const data = await res.json()
    if (!res.ok) throw Error(data.error)
    return data
  }
  const state = () => request('arcs/' + projectId)
  const choose = (data, origin) => request('arcs/' + projectId, data, origin)
  const chat = (body) => request('chat/' + projectId, body)
  async function send(fn, { approval, expectedWork, page = 'arcs', view, surface } = {}) {
    expected = expectedWork
    current = undefined
    work = fn
    let history = await chat({
      action: 'send',
      text: 'Discuss the proposed direction.',
      surface: { mode: 'video', page, arc: view, ...surface }
    })
    let asked = false
    for (let i = 0; history.live && i < 400; i++) {
      const { live } = history
      if (live.approval) {
        assert.ok(approval, 'Unexpected approval')
        assert.equal(asked, false)
        asked = true
        assert.match(live.approval.title, approval.title)
        await chat({
          action: 'approve',
          turn: live.id,
          request: live.approval.id,
          allow: approval.allow
        })
      }
      await delay(50)
      history = await chat({ action: 'read', id: history.current })
    }
    assert(!history.live, 'Timed out waiting for arc turn')
    const turn = history.turns.at(-1)
    assert.equal(turn.error, null)
    assert.equal(asked, !!approval)
    return { turn, result: current }
  }
  const workflow = (args, opts) =>
    send(async ({ call }) => {
      await call('delegate_iteration', args)
      return (await call('wait_for_workers')).workers
    }, opts)
  return { folder, projectId, store: app.store, models, send, workflow, state, choose }
}
const sharing = { title: /Share sampled video frames/, allow: true }
const escalation = { title: /another pitch/, allow: true }

test(
  'visual arcs require evidence and creator consent, chat edits cost no workers and production uses only the approved choice',
  { timeout: 60000 },
  async (t) => {
    const { folder, projectId, store, models, send, workflow, state, choose } = await fixture(t)
    const refused = await workflow(propose, { approval: { ...sharing, allow: false } })
    assert.equal(refused.result[0].status, 'Denied')
    assert.equal(models.length, 0)
    assert.equal((await state()).round, null)

    const missed = await workflow(propose, { approval: sharing, expectedWork: 'skip-preview' })
    assert.equal(missed.result[0].status, 'Failed')
    assert.match(missed.result[0].detail, /preview/)
    assert.equal((await state()).round, null)
    const initial = await workflow(propose, { approval: sharing })
    assert.equal(initial.result[0].status, 'Completed', JSON.stringify(initial.result))
    const first = await state()
    const round = first.round.id
    assert(first.round.inputs.sampleCount >= 2)
    assert.equal(first.round.inputs.sampledSources, 2)
    assert.equal(first.chosen, null)
    assert.equal(JSON.stringify(first).includes('fingerprint'), false)
    const decision = { action: 'choose', revision: first.revision, round, index: 1 }
    await assert.rejects(choose(decision, null), /local Storybench/)
    const before = models.length
    const view = { round, index: 1, revision: first.revision }
    const refined = await send(
      async ({ call, prompt }) => {
        assert.match(prompt, /viewed/)
        await assert.rejects(call('delegate_iteration', { ...production, round }), /Choose/)
        await assert.rejects(call('video_arcs', { ...decision }))
        const current = await call('video_arcs', { round, index: 1 })
        assert.match(current.markdown, /Blue then red/)
        assert.equal(current.options[0].markdown, undefined)
        assert.equal(current.options[0].sections, undefined)
        await assert.rejects(
          call('video_arcs', { round, baseRevision: 0, documents: [pitch('Too late')] })
        )
        const result = await call('video_arcs', {
          round,
          baseRevision: current.revision,
          documents: [pitch('A refined pair')]
        })
        await assert.rejects(call('delegate_iteration', { ...propose, name: 'again' }), /next message/)
        return result
      },
      { view }
    )
    assert.equal(refined.turn.arcRound, refined.result.round)
    assert.equal(models.length, before)
    const refinedState = await state()
    assert.equal(refinedState.round.parent, round)
    assert.equal(refinedState.round.documents.length, 1)
    await assert.rejects(choose(decision))
    await assert.rejects(
      send(() => null, { view }),
      /changed/
    )
    const more = {
      scope: 'arcs',
      round: refined.result.round,
      escalate: true,
      name: 'extra',
      request: 'A different angle.'
    }
    const declined = await workflow(more, { approval: { ...escalation, allow: false } })
    assert.equal(declined.result[0].status, 'Denied')
    assert.equal(models.length, before)
    const extra = await workflow(more, { approval: escalation })
    assert.equal(extra.result[0].status, 'Completed', JSON.stringify(extra.result))
    assert.deepEqual(models.at(-1), ['design', 'model-Astra'])
    const next = await state()
    const selected = { ...decision, round: next.round.id, revision: next.revision }
    const accepted = await choose(selected)
    assert.equal(accepted.chosen.index, 1)
    assert.equal(models.length, before + 1)
    const story = await store.get(projectId)
    assert.equal(story.brief, creatorBrief)
    const [, firstBeat, nextBeat, close] = story.beats
    await store.update(projectId, {
      beats: [nextBeat, { ...firstBeat, title: 'Hold on blue' }, close]
    })
    const finished = await workflow({ ...production, round: next.round.id })
    assert.deepEqual(
      finished.result.map((s) => s.status),
      ['Completed', 'Completed', 'Completed'],
      JSON.stringify(finished.result)
    )
    assert.deepEqual(models.slice(-3), [
      ['design', 'model-Astra'],
      ['bulk', 'model-Sol'],
      ['review', 'model-Astra']
    ])
    assert.equal(readArcState(folder, projectId).rounds.length, 3)
    await appendFile(join(folder, sources[1]), 'changed')
    assert.equal((await state()).round.stale, true)
    await send(async ({ call }) => {
      await assert.rejects(
        call('delegate_iteration', { ...production, name: 'other', round: next.round.id }),
        /changed|unavailable/
      )
    })
  }
)

test(
  'coordinators can request manual operation schemas on demand and remain bound to one production',
  { timeout: 20000 },
  async (t) => {
    const { send, models } = await fixture(t)
    await send(
      async ({ call, names }) => {
        assert(names.includes('manual_video'))
        assert(!names.includes('video_timeline'))
        for (const operation of [
          'video_timeline',
          'video_revision',
          'video_rough_cut',
          'video_audio_analysis',
          'video_validate_timeline',
          'video_brief',
          'render_video',
          'verify_video_render'
        ]) {
          const { inputSchema } = await call('manual_video', { operation })
          assert(inputSchema.properties)
          assert(!inputSchema.properties.projectId)
        }
        const operation = 'video_timeline'
        await assert.rejects(
          call('manual_video', { operation, parameters: { timeline: 'sample', projectId: 'foreign' } })
        )
        await assert.rejects(
          call('manual_video', { operation, parameters: { timeline: 'sample' }, projectId: 'foreign' })
        )
        const created = await call('manual_video', {
          operation,
          parameters: {
            timeline: 'sample',
            change: { op: 'create', source: sources[0], segments: [{ id: 'one', src: [0, 1] }] }
          }
        })
        assert.equal(created.revision, 1)
      },
      { page: 'story' }
    )
    assert.equal(models.length, 0)
  }
)

test('one approved scouting pass proposes three independent plans for each video format', async (t) => {
  const { folder, projectId, store, models, workflow, state, choose, send } = await fixture(t)
  const result = await workflow(propose, {
    approval: sharing,
    expectedWork: 'both',
    page: 'story',
    surface: { propose: true, storyFormat: 'both' }
  })
  assert.equal(result.result[0].status, 'Completed', JSON.stringify(result.result))
  assert.equal(models.length, 1)
  const long = await state()
  const short = readArcState(folder, projectId, undefined, 'short')
  assert.equal(long.both, true)
  assert.equal(long.round.documents.length, 3)
  assert.equal(short.round.documents.length, 3)
  assert.equal(short.round.inputs.samples.length, long.round.inputs.sampleCount)
  const pick = async (round, storyFormat, index) =>
    choose({
      action: 'choose',
      storyFormat,
      index,
      round: round.id,
      revision: 1,
      projectRevision: (await store.get(projectId)).revision
    })
  await pick(long.round, 'long', 2)
  await pick(short.round, 'short', 1)
  assert.equal((await state()).chosen.index, 2)
  assert.equal(readArcState(folder, projectId, undefined, 'short').chosen.index, 1)
  await store.update(projectId, { shortBeats: [{ title: 'Short opening' }] })
  await send(
    async ({ call, prompt }) => {
      assert.match(prompt, /Short opening/)
      assert.doesNotMatch(prompt, /Next beat\./)
      const context = await call('project_context', { scope: 'story' })
      assert.equal(context.items[0].title, 'Short opening')
      const options = await call('video_arcs', { index: 1 })
      assert.equal(options.round, short.round.id)
      assert.match(options.markdown, /Blue/)
      await call('video_arcs', {
        round: short.round.id,
        baseRevision: 2,
        documents: [pitch('Faster blue')]
      })
    },
    {
      page: 'story',
      surface: { storyFormat: 'short', arc: { round: short.round.id, index: 1, revision: 2 } }
    }
  )
  assert.equal(
    readArcState(folder, projectId, undefined, 'short').round.documents[0].title,
    'Faster blue'
  )
  assert.equal((await state()).chosen.index, 2)
})

test('single-format requests only populate the requested Story', async (t) => {
  const { folder, projectId, workflow, state } = await fixture(t)
  const request = async (storyFormat) => {
    const { result } = await workflow(propose, {
      approval: sharing,
      expectedWork: storyFormat,
      page: 'story',
      surface: { propose: true, storyFormat }
    })
    assert.equal(result[0].status, 'Completed', JSON.stringify(result))
    return result[0].arcRound
  }
  const short = await request('short')
  const single = await state()
  assert.equal(single.storyFormat, 'short')
  assert.equal(single.both, false)
  assert.equal(single.round.id, short)
  assert.equal(single.round.documents.length, 3)
  assert.equal(readArcState(folder, projectId).round, null)
  const long = await request('long')
  const both = await state()
  assert.equal(both.both, true)
  assert.equal(both.round.id, long)
  assert.equal(both.round.documents.length, 3)
  assert.equal(readArcState(folder, projectId, undefined, 'short').round.id, short)
})
