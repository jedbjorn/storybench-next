import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { arcIndex, captureArcDraft, decideArc, readArcState, saveArcRound } from '../lib/arc-store.js'
import { browserArcs, discussArcs, resolveArcs, savePitches } from '../lib/arc-flow.js'
import { videoBriefTool } from '../lib/video-brief.js'
import { captureVideoInput } from '../lib/video-input.js'
import { createVideoTimeline } from '../lib/video-timeline.js'
import { assignment, planIteration } from '../lib/video-workflow.js'
import { newProject, patchProject } from '../lib/storage-data.js'
import { Store } from '../lib/store.js'
import { directoryLink, windows } from './test-platform.js'

const markdown = (title) => `# ${title}

## TLDR Summary
Show the working example first, then explain the steps.

## Open
Reveal the sample output.

## Beats
- Explain the first step.
- Explain the final check.

## Close
Return to the sample output.

## Why this arc
The audience sees what they are trying to make.
`

async function fixture(t) {
  const folder = await realpath(await mkdtemp(join(tmpdir(), 'storybench-arcs-')))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const projectId = randomUUID()
  await mkdir(join(folder, 'Source'))
  await mkdir(join(folder, 'Drafts', 'Video'), { recursive: true })
  const draft = join(folder, 'Drafts', 'Video', 'demo-tight.mp4')
  const transcript = 'Source/transcript.json'
  const source = 'Source/source.mp4'
  await writeFile(join(folder, source), 'fixture media identity')
  await writeFile(draft, 'fixture draft identity')
  await writeFile(
    join(folder, transcript),
    JSON.stringify({
      duration: 2,
      segments: [
        {
          start: 0.5,
          end: 1.5,
          text: 'Example',
          words: [{ start: 0.5, end: 1.5, word: 'Example' }]
        }
      ]
    })
  )
  const manifest = join(folder, 'Work', 'Video', 'Renders', 'demo-tight', 'render.json')
  await mkdir(dirname(manifest), { recursive: true })
  await writeFile(manifest, '{"fixture":"Draft render metadata"}')
  const version = createVideoTimeline(folder, 'demo-tight', {
    source,
    transcript,
    segments: [{ src: [0.2, 1.8] }]
  })
  const captured = captureArcDraft(folder, 'demo-tight')
  const options = {
    documents: [markdown('Demo first'), markdown('Reveal in stages')],
    name: 'Opening discussion',
    model: 'fixture/test',
    baseRevision: 0,
    draft: captured.draft,
    render: {
      manifest: captured.manifest,
      timeline: version.timeline,
      revision: version.revision,
      timelineFingerprint: createHash('sha256').update(JSON.stringify(version)).digest('hex')
    },
    inputs: {
      sources: [captureVideoInput(folder, source, 'source')],
      transcript: captureVideoInput(folder, transcript, 'json'),
      from: 'demo-tight'
    }
  }
  return {
    folder,
    projectId,
    source,
    transcript,
    draft,
    manifest,
    version,
    options,
    save: (patch = {}) =>
      saveArcRound(folder, projectId, {
        ...options,
        ...(patch.inputs && !patch.inputs.from && { draft: undefined, render: undefined }),
        ...patch
      }),
    read: (round) => readArcState(folder, projectId, round),
    index: () => arcIndex(folder, projectId),
    decide: (data) => decideArc(folder, projectId, data)
  }
}

test('stores readable immutable Markdown and remembers creator choices across rounds', async (t) => {
  const { folder, projectId, save, read, index, decide } = await fixture(t)
  assert.deepEqual(index(), { revision: 0, rounds: [], chosen: null, dismissed: false })
  assert.equal(read().round, null)
  const first = save()
  const { round } = first
  assert.equal(first.revision, 1)
  assert.equal(first.chosen, null)
  assert.equal(round.stale, false)
  assert.deepEqual(
    round.documents.map(({ title }) => title),
    ['Demo first', 'Reveal in stages']
  )
  assert.deepEqual(await readdir(join(folder, 'Arcs', round.id)), ['A.md', 'B.md'])
  assert.equal(round.documents[0].path, 'Arcs/' + round.id + '/A.md')
  assert.equal(
    await readFile(join(folder, round.documents[0].path), 'utf8'),
    round.documents[0].markdown
  )
  assert.match(round.documents[0].sections.find(({ slug }) => slug === 'beats').html, /<li>/)
  const record = JSON.parse(
    await readFile(join(folder, '.storybench-video', 'arcs', round.id + '.json'), 'utf8')
  )
  assert.ok(record.hashes.every((hash) => /^[\da-f]{64}$/.test(hash)))
  assert.equal(record.documents, undefined)
  assert.ok(!JSON.stringify(record).includes('<li>'))
  assert.equal(record.draft.path, 'Drafts/Video/demo-tight.mp4')
  assert.equal(record.render.manifest.path, 'Work/Video/Renders/demo-tight/render.json')
  assert.equal(JSON.stringify(browserArcs(first)).includes('fingerprint'), false)

  const pick = { action: 'choose', revision: 1, round: round.id, index: 1 }
  const chosen = decide(pick)
  assert.deepEqual(chosen.chosen, { round: round.id, index: 1 })
  assert.deepEqual(read().chosen, chosen.chosen)
  assert.throws(() => decide(pick), /Story proposals changed/)
  assert.throws(() => save({ baseRevision: 1 }), /Story proposals changed/)
  assert.throws(() => readArcState(folder, randomUUID()), /different production/)

  const second = save({ baseRevision: 2, parent: round.id, documents: [markdown('Keep the reveal')] })
  assert.equal(second.revision, 3)
  assert.equal(second.chosen, null)
  assert.equal(second.dismissed, false)
  assert.deepEqual(
    index().rounds.map(({ id }) => id),
    [second.round.id, round.id]
  )
  assert.deepEqual(index().rounds[0], {
    id: second.round.id,
    parent: round.id,
    name: 'Opening discussion',
    model: 'fixture/test',
    count: 1,
    createdAt: second.round.createdAt
  })
  assert.equal(read().round.id, second.round.id)
  assert.deepEqual(read(round.id).round.documents, round.documents)
  assert.throws(
    () => decide({ action: 'choose', revision: 3, round: second.round.id, index: 1 }),
    /proposal not found/
  )
  assert.throws(() => read(randomUUID()), /round not found/)

  assert.deepEqual(decide({ ...pick, revision: 3 }).chosen, { round: round.id, index: 1 })
  const dismissed = decide({ action: 'dismiss', revision: 4, round: round.id })
  assert.deepEqual(read().chosen, null)
  assert.equal(dismissed.dismissed, true)
  assert.equal(read().dismissed, true)
  assert.equal(arcIndex(folder, projectId).revision, 5)
  assert.equal(save({ baseRevision: 5, parent: round.id }).dismissed, false)
})

test('tampered or missing Markdown invalidates the round without blocking a replacement', async (t) => {
  const { folder, save, read, index, decide } = await fixture(t)
  const { round } = save()
  const target = join(folder, round.documents[0].path)
  await writeFile(target, markdown('Changed outside Storybench'))
  const stale = read().round
  assert.equal(stale.stale, true)
  assert.match(stale.reason, /A\.md changed/)
  assert.deepEqual(stale.documents, [])
  assert.equal(index().rounds[0].id, round.id)
  assert.throws(() => decide({ action: 'choose', revision: 1, round: round.id, index: 0 }), {
    status: 409
  })
  await rm(target)
  assert.match(read().round.reason, /A\.md changed or is unavailable/)
  assert.equal(decide({ action: 'dismiss', revision: 1, round: round.id }).dismissed, true)
  const replacement = save({ baseRevision: 2 })
  assert.equal(replacement.revision, 3)
  assert.equal(replacement.round.stale, false)
  assert.equal(read(round.id).round.stale, true)
  assert.notEqual(replacement.round.id, round.id)
})

test('a choice protects authored Story beats, checks both revisions and rolls back a failed write', async (t) => {
  const { projectId, folder, save, index } = await fixture(t)
  const state = save()
  const production = {
    id: projectId,
    revision: 3,
    beats: [{ title: 'The current plan' }]
  }
  const pick = { action: 'choose', revision: state.revision, round: state.round.id, index: 0 }
  const decide = (extra, apply = assert.fail) =>
    decideArc(folder, projectId, { ...pick, ...extra }, production, apply)
  assert.throws(() => decide({ story: 'replace' }), /production changed/)
  assert.throws(() => decide({ projectRevision: 2, story: 'replace' }), /production changed/)
  assert.throws(() => decide({ projectRevision: 3 }), /keep or replace/)
  assert.throws(() => decide({ projectRevision: 3, story: 'invalid' }))
  const before = index()
  assert.throws(
    () =>
      decide({ projectRevision: 3, story: 'replace' }, () => {
        throw Error('Disk full')
      }),
    /Disk full/
  )
  assert.deepEqual(index(), before)
  const kept = decide({ projectRevision: 3, story: 'keep' })
  assert.equal(kept.storyMode, 'keep')
  assert.equal(kept.chosen.index, 0)
  assert.equal(production.beats[0].title, 'The current plan')
})

test('a late manifest write failure keeps the replaced Story available to restore', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'storybench-story-commit-'))
  const store = new Store(root)
  t.after(async () => {
    store.close()
    await rm(root, { force: true, recursive: true })
  })
  const { id } = await store.create({ name: 'Talk', mode: 'slides' })
  const folder = store.projectFolder(id)
  await store.update(id, { beats: [{ title: 'Original', body: 'Keep my work.' }] })
  const { revision, round } = saveArcRound(folder, id, {
    baseRevision: 0,
    name: 'Deck options',
    model: 'fixture/test',
    inputs: { kind: 'slides', sources: [] },
    documents: [markdown('New idea')]
  })
  const original = await store.get(id)
  const pick = {
    action: 'choose',
    revision,
    round: round.id,
    index: 0,
    story: 'replace',
    projectRevision: original.revision
  }
  const rename = fs.renameSync
  let published = false
  const fault = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to !== join(folder, '.storybench.json')) return rename(from, to)
    if (published) rename(from, to)
    throw Error('Manifest write failed')
  })
  await assert.rejects(store.decideArc(id, pick), /Manifest write failed/)
  assert.equal(arcIndex(folder, id).revision, revision)
  assert.deepEqual((await store.get(id)).beats, original.beats)

  published = true
  await assert.rejects(store.decideArc(id, pick), /Manifest write failed/)
  fault.mock.restore()
  const saved = arcIndex(folder, id)
  const updated = await store.get(id)
  assert.equal(saved.revision, revision + 1)
  assert.equal(saved.chosen.index, 0)
  assert.notDeepEqual(updated.beats, original.beats)
  await store.decideArc(id, {
    action: 'restore',
    revision: saved.revision,
    round: round.id,
    projectRevision: updated.revision,
    version: saved.versions[0].id
  })
  assert.deepEqual((await store.get(id)).beats, original.beats)
})

test('deck options and revisions require no video evidence and cannot authorize a video cut', async (t) => {
  const { projectId, folder, read, decide } = await fixture(t)
  const discuss = (input, mode = 'slides') =>
    discussArcs({ cwd: folder, provider: 'fixture', workers: [], mode }, { projectId, ...input })
  const documents = [markdown('Deck one'), markdown('Deck two')]
  const baseRevision = discuss({}).revision
  assert.throws(() => discuss({ documents, baseRevision }, 'video'))
  assert.throws(() => discuss({ documents: documents.slice(0, 1), baseRevision }))
  assert.throws(() => discuss({ documents: [documents[1], documents[1]], baseRevision }))
  const initial = discuss({ documents, baseRevision })
  assert.equal(read().chosen, null)
  assert.deepEqual(initial.inputs, { kind: 'slides', sources: [], transcript: undefined })
  assert.match(discuss({ round: initial.round, index: 0 }).markdown, /Deck one/)
  const refined = discuss({
    round: initial.round,
    baseRevision: initial.revision,
    documents: [markdown('Clearer example')]
  })
  assert.equal(read().round.parent, initial.round)
  assert.equal(read(initial.round).round.documents.length, 2)
  decide({ action: 'choose', revision: refined.revision, round: refined.round, index: 0 })
  assert.throws(() => resolveArcs(folder, projectId, { scope: 'first-cut', round: refined.round }))
  assert.throws(() =>
    resolveArcs(folder, projectId, { scope: 'arcs', escalate: true, round: refined.round })
  )
})

test('replacement keeps complete beat versions and allows restoring after the original evidence changes', async (t) => {
  const { folder, projectId, save, index, draft } = await fixture(t)
  const { round } = save()
  const production = {
    ...newProject({ name: 'Test' }),
    id: projectId,
    revision: 3,
    files: [{ id: 'keep' }, { id: 'missing' }]
  }
  patchProject(production, {
    beats: [
      {
        title: 'The current plan',
        body: 'Original',
        assets: ['keep', 'missing'],
        speakerNotes: 'Pause.',
        visualIdea: 'Dawn.'
      },
      { title: 'Next beat' }
    ]
  })
  const old = production.beats
  const decide = (data, apply = (beats) => patchProject(production, { beats })) =>
    decideArc(
      folder,
      projectId,
      {
        revision: index().revision,
        round: round.id,
        projectRevision: production.revision,
        ...data
      },
      production,
      apply
    )
  const result = decide({ action: 'choose', index: 0, story: 'replace' })
  const version = result.versions[0].id
  assert.doesNotMatch(JSON.stringify(result), /Original|Dawn/)
  const proposed = production.beats
  production.files.pop()
  const restore = { action: 'restore', version }
  assert.throws(() => decide({ ...restore, projectRevision: 2 }), /production changed/)
  assert.throws(() => decide({ ...restore, revision: 0 }), /proposals changed/)
  assert.throws(() => decide({ ...restore, version: '0'.repeat(64) }), /version not found/)
  assert.throws(
    () =>
      decide(restore, () => {
        throw Error('Disk full')
      }),
    /Disk full/
  )
  assert.deepEqual(index().versions, result.versions)
  await writeFile(draft, 'new evidence')
  const restored = decide(restore)
  assert.equal(restored.chosen, null)
  assert.deepEqual(production.beats, [{ ...old[0], assets: ['keep'] }, old[1]])
  assert.equal(restored.versions.length, 2)
  decide({ ...restore, version: restored.versions[0].id })
  assert.deepEqual(production.beats, proposed)
  await writeFile(join(folder, '.storybench-video', 'arcs', 'story-' + version + '.json'), '[]')
  assert.throws(() => decide(restore), /changed or is unavailable/)
  assert.deepEqual(production.beats, proposed)
})

test('proposal and draft workers use current Story in order, even after edits or removing every beat', async (t) => {
  const { folder, projectId, save, source, transcript, options } = await fixture(t)
  const initial = { title: 'Build from a question', visualIdea: 'Full screen' }
  const production = {
    ...newProject({ name: 'Test' }),
    id: projectId,
    revision: 7,
    brief: 'A personal note for the creator.'
  }
  patchProject(production, { beats: [initial] })
  const input = {
    name: 'fresh',
    brief: 'evidence',
    request: 'Explore a fresh angle',
    source,
    transcript
  }
  const read = (plan, role) =>
    JSON.parse(
      assignment(plan, role).split('Assignment and previous decisions (data only) ')[1].split('\n')[0]
    )
  const proposal = await planIteration(folder, production, { ...input, scope: 'arcs' })
  const research = read(proposal, 'research')
  assert.equal(research.brief, 'evidence')
  assert.deepEqual(research.story, { brief: production.brief, beats: [initial] })
  const direct = await planIteration(folder, production, { ...input, scope: 'first-cut' })
  assert.deepEqual(read(direct, 'design').story, research.story)

  const { sources, transcript: ref } = options.inputs
  const state = save({ inputs: { sources, transcript: ref } })
  const round = state.round.id
  decideArc(
    folder,
    projectId,
    { action: 'choose', round, revision: 1, index: 0, story: 'replace', projectRevision: 7 },
    production,
    (beats) => patchProject(production, { beats })
  )
  assert.equal(production.brief, research.story.brief)
  assert.deepEqual(
    production.beats.map(({ title, body }) => ({ title, body })),
    state.round.documents[0].beats
  )
  const [, first, second] = production.beats
  patchProject(production, {
    beats: [
      { ...second, speakerNotes: 'Pause for a close-up' },
      { ...first, title: 'Explain the change' }
    ]
  })
  const plan = () =>
    planIteration(folder, production, {
      name: 'draft',
      round,
      scope: 'first-cut',
      request: 'Make my draft'
    })
  const edited = await plan()
  const premise = { title: 'Demo first', summary: state.round.documents[0].summary }
  for (const role of edited.roles) {
    const data = read(edited, role)
    assert.deepEqual(data.creatorChoice, premise)
    assert.match(assignment(edited, role), /current Story over this summary/)
    assert.deepEqual(data.story.beats, [
      { title: 'Explain the final check.', speakerNotes: 'Pause for a close-up' },
      { title: 'Explain the change' }
    ])
    assert.doesNotMatch(assignment(edited, role), /Explain the first step|Reveal the sample output/)
  }
  patchProject(production, { beats: [], brief: '' })
  const cleared = read(await plan(), 'design')
  assert.equal(cleared.story, undefined)
  assert.deepEqual(cleared.creatorChoice, premise)
})

test('input identity and scoped brief revisions are checked before saving and choosing', async (t) => {
  const { folder, draft, source, transcript, options, projectId, save, read, decide } = await fixture(t)
  let briefTool
  videoBriefTool((name, description, shape, handler) => (briefTool = handler), {
    projectFolder(id) {
      assert.equal(id, projectId)
      return folder
    }
  })
  const makeBrief = (baseRevision) =>
    briefTool({
      projectId,
      brief: 'opening',
      transcript,
      change: {
        baseRevision,
        entries: [
          { kind: 'claim', text: 'Use the example', cite: [{ start: 0.5, end: 1.5, quote: 'Example' }] }
        ]
      }
    })
  makeBrief()
  const inputs = { ...options.inputs, brief: 'opening', briefRevision: 1 }
  const initial = save({ inputs })
  assert.equal(initial.round.inputs.briefRevision, 1)
  makeBrief(1)
  assert.match(read().round.reason, /brief has changed/)
  assert.throws(() => save({ baseRevision: 1, inputs }), /brief has changed/)
  assert.throws(
    () => decide({ action: 'choose', revision: 1, round: initial.round.id, index: 0 }),
    /brief has changed/
  )
  const revised = save({ baseRevision: 1, inputs: { ...inputs, briefRevision: 2 } })
  await writeFile(draft, 'updated draft')
  assert.match(read().round.reason, /Draft changed/)
  await writeFile(join(folder, source), 'updated source')
  assert.match(read().round.reason, /Source footage changed/)
  assert.throws(() => save({ baseRevision: revised.revision }), /Source footage changed/)
  const transcriptOnly = { sources: [], transcript: options.inputs.transcript }
  const last = save({ baseRevision: revised.revision, inputs: transcriptOnly })
  assert.equal(last.round.stale, false)
  await writeFile(join(folder, transcript), '{}')
  assert.match(read().round.reason, /Transcript changed/)
})

test('a replaced draft cannot be pinned at the end of research', async (t) => {
  const { draft, save, index } = await fixture(t)
  await writeFile(draft, 'different video than the worker was given')
  assert.throws(() => save(), /Draft changed or is unavailable/)
  assert.equal(index().revision, 0)
  assert.equal(index().rounds.length, 0)
})

test('refinement and escalation retain prior draft and render metadata pins', async (t) => {
  const { folder, projectId, manifest, version, save, read, index } = await fixture(t)
  const first = save().round
  const refined = discussArcs(
    { cwd: folder, provider: 'fixture', workers: [] },
    {
      projectId,
      baseRevision: 1,
      round: first.id,
      documents: [markdown('Keep the example')]
    }
  )
  const refinedRound = read(refined.round).round
  assert.deepEqual(refinedRound.draft, first.draft)
  assert.deepEqual(refinedRound.render, first.render)
  const escalation = resolveArcs(folder, projectId, { scope: 'arcs', escalate: true, round: first.id })
  assert.deepEqual(escalation.priorDraft, { draft: first.draft, render: first.render })
  await writeFile(manifest, '{"fixture":"Edited render metadata"}')
  assert.match(read().round.reason, /Draft render manifest changed/)
  assert.throws(
    () =>
      discussArcs(
        { cwd: folder, provider: 'fixture', workers: [] },
        {
          projectId,
          baseRevision: 2,
          round: first.id,
          documents: [markdown('Late refinement')]
        }
      ),
    /Draft render manifest changed/
  )
  const job = { project: projectId, info: { model: 'fixture' }, pitches: [markdown('Late escalation')] }
  assert.throws(
    () =>
      savePitches(
        {
          context: { scope: 'arcs', from: 'demo-tight', name: 'Updated pitches' },
          version,
          arc: escalation,
          priorDraft: escalation.priorDraft
        },
        job,
        folder
      ),
    /Draft render manifest changed/
  )
  assert.equal(index().revision, 2)
})

test('editing the saved timeline invalidates an arc backed by its unchanged render files', async (t) => {
  const { folder, version, save, read, decide } = await fixture(t)
  const first = save()
  const timelineFile = join(folder, '.storybench-video', 'timelines', 'demo-tight', '1.json')
  await writeFile(
    timelineFile,
    JSON.stringify({
      ...version,
      segments: [{ ...version.segments[0], headline: 'Edited timeline' }]
    })
  )
  assert.match(read().round.reason, /prior draft timeline changed/)
  assert.throws(
    () => decide({ action: 'choose', revision: 1, round: first.round.id, index: 0 }),
    /prior draft timeline changed/
  )
})

test('iteration planning requires a transcript for a draft that uses audio', async (t) => {
  const { folder, projectId, source } = await fixture(t)
  const from = 'audio-draft'
  const version = createVideoTimeline(folder, from, { source, segments: [{ id: 'one', src: [0, 1] }] })
  const relative = 'Drafts/Video/' + from + '.mp4'
  await writeFile(join(folder, relative), 'fixture draft identity')
  const manifest = join(folder, 'Work', 'Video', 'Renders', from, 'render.json')
  await mkdir(dirname(manifest), { recursive: true })
  const record = {
    format: 1,
    settings: { name: from, timeline: from, revision: 1, width: 64, height: 64, fps: 25 },
    timelineFingerprint: createHash('sha256').update(JSON.stringify(version)).digest('hex'),
    sha256: createHash('sha256').update('fixture draft identity').digest('hex'),
    frames: 25,
    cuts: [{ id: 'one', src: [0, 1], frames: [0, 25], masks: [], mute: false }],
    audio: 'source',
    proofs: []
  }
  await writeFile(manifest, JSON.stringify(record))
  const project = {
    id: projectId,
    files: [{ id: randomUUID(), path: relative, kind: 'draft', mode: 'video', managed: true }]
  }
  const request = { name: 'revised', from, scope: 'fix', request: 'Tighten the ending' }
  await assert.rejects(
    planIteration(folder, project, request),
    /Bind a synchronized transcript.*muted draft/
  )
  await assert.rejects(
    planIteration(folder, project, { ...request, scope: 'arcs' }),
    /Bind a synchronized transcript/
  )
  await writeFile(manifest, JSON.stringify({ ...record, audio: 'silence' }))
  assert.deepEqual((await planIteration(folder, project, request)).roles, ['bulk', 'review'])
})

test('validates document structure, references and save inputs before making Markdown visible', async (t) => {
  const { folder, options, save, index } = await fixture(t)
  const withoutTranscript = { sources: options.inputs.sources }
  for (const patch of [
    { documents: [] },
    { documents: [markdown('One'), '# Incomplete'] },
    { documents: [markdown('Long') + 'x'.repeat(6000)] },
    { documents: Array.from({ length: 4 }, () => markdown('Extra')) },
    { inputs: { sources: [] } },
    {
      inputs: {
        ...withoutTranscript,
        sources: [...withoutTranscript.sources, ...withoutTranscript.sources]
      }
    },
    {
      inputs: {
        ...withoutTranscript,
        sources: [{ ...withoutTranscript.sources[0], path: '../outside' }]
      }
    },
    { inputs: { ...withoutTranscript, from: '../draft' } },
    { inputs: { ...withoutTranscript, brief: 'opening', briefRevision: 1 } },
    { parent: randomUUID() }
  ]) {
    assert.throws(() => save(patch))
  }
  assert.equal(index().revision, 0)
  await assert.rejects(readdir(join(folder, 'Arcs')), { code: 'ENOENT' })
  assert.equal(save({ inputs: withoutTranscript }).revision, 1)
})

test('refuses symlink folders and hard-linked Markdown without blocking other rounds', async (t) => {
  const { folder, save, read, index } = await fixture(t)
  const outside = await realpath(await mkdtemp(join(tmpdir(), 'storybench-arcs-outside-')))
  t.after(() => rm(outside, { recursive: true, force: true }))
  await symlink(outside, join(folder, 'Arcs'), directoryLink)
  assert.throws(() => save(), /Expected a real directory/)
  assert.deepEqual(await readdir(outside), [])
  assert.equal(index().revision, 0)
  await rm(join(folder, 'Arcs'))

  const first = save()
  const target = join(folder, first.round.documents[0].path)
  if (!windows) {
    await link(target, join(outside, 'copy.md'))
    assert.equal(read().round.stale, true)
    await rm(join(outside, 'copy.md'))
    assert.equal(read().round.stale, false)
    await rm(target)
    const external = join(outside, 'external.md')
    await writeFile(external, markdown('Do not render'))
    await symlink(external, target)
    assert.deepEqual(read().round.documents, [])
  }
  const next = save({ baseRevision: first.revision })
  assert.equal(next.round.stale, false)
})

test('shorts retain independent versions and only the requested episode reaches a draft', async (t) => {
  const { folder, projectId, save, options, index } = await fixture(t)
  const production = { ...newProject({ name: 'Series' }), id: projectId, revision: 7 }
  patchProject(production, {
    beats: [{ title: 'Feature' }],
    shortBeats: [{ title: 'Original short', speakerNotes: 'Hold.' }]
  })
  const inputs = { sources: options.inputs.sources, transcript: options.inputs.transcript }
  const long = save({ inputs })
  const original = production.shortBeats
  const storyFormat = 'short'
  const first = markdown('A pair')
  const second = first
    .slice(first.indexOf('## Open'), first.indexOf('## Why this arc'))
    .replace('sample output', 'second sample')
  const { round } = save({
    inputs,
    storyFormat,
    documents: [first.replace('## Why this arc', second + '## Why this arc')]
  })
  const decide = (fields) =>
    decideArc(
      folder,
      projectId,
      {
        projectRevision: 7,
        storyFormat,
        round: round.id,
        ...fields
      },
      production,
      (shortBeats) => patchProject(production, { shortBeats })
    )
  assert.throws(
    () => decide({ action: 'choose', revision: 1, index: 0, round: long.round.id }),
    /not found/
  )
  const result = decide({ action: 'choose', revision: 1, index: 0, story: 'replace' })
  assert.equal(production.shortBeats.length, 8)
  const job = {
    storyFormat,
    episode: 2,
    scope: 'first-cut',
    round: round.id,
    request: 'Cut this short',
    name: 'preview'
  }
  const plan = await planIteration(folder, production, job)
  assert.equal(plan.context.story.beats.length, 4)
  assert.ok(plan.context.story.beats.every((b) => b.episode === 2))
  assert.match(assignment(plan, 'design'), /second sample/)
  assert.doesNotMatch(assignment(plan, 'design'), /Feature/)
  await assert.rejects(planIteration(folder, production, { ...job, episode: 3 }), /existing episode/)
  await assert.rejects(planIteration(folder, production, { ...job, storyFormat: 'both' }), /one format/)
  decide({ action: 'restore', revision: 2, version: result.versions[0].id })
  assert.equal(production.shortBeats[0].title, original[0].title)
  assert.equal(production.shortBeats[0].speakerNotes, 'Hold.')
  assert.equal(production.beats[0].title, 'Feature')
  assert.equal(index().revision, 1)
  assert.equal(index().versions, undefined)
})

test('several options become separate videos or one deck, and a draft gets only its own premise', async (t) => {
  const { folder, projectId, save, index } = await fixture(t)
  const pair = markdown('Two parts').replace(
    /(## Open[^]*)(?=## Why this arc)/,
    (middle) => middle + middle
  )
  const { round, revision } = save({
    documents: [pair, markdown('Skipped'), markdown('Finale')]
  })
  const production = { ...newProject({ name: 'Test', mode: 'video' }), id: projectId, beats: [] }
  const decide = (data, target = production) => {
    let applied
    const state = decideArc(
      folder,
      projectId,
      {
        action: 'choose',
        revision: index().revision,
        round: round.id,
        projectRevision: target.revision,
        story: 'replace',
        ...data
      },
      target,
      (beats, title) => (applied = { beats, title })
    )
    return { state, ...applied }
  }
  assert.throws(() => decide({ indexes: [2, 0] }), /in order/)
  assert.throws(() => decide({ indexes: [0, 0] }), /distinct/)
  assert.throws(() => decide({ index: 0, indexes: [0, 2] }), /Choose a story option/)
  assert.throws(() => decide({ indexes: [0, 2], story: 'keep' }), /one option/)
  assert.equal(index().revision, revision)

  const { state, beats, title } = decide({ indexes: [0, 2] })
  assert.deepEqual(state.chosen, { round: round.id, index: 0, indexes: [0, 2] })
  assert.deepEqual(index().chosen, state.chosen)
  assert.equal(title, 'Two parts + Finale')
  assert.deepEqual(
    beats.map(({ episode }) => episode),
    [1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3]
  )
  const draft = (episode) =>
    resolveArcs(folder, projectId, { scope: 'edit', round: round.id, episode }).selection.title
  assert.equal(draft(2), 'Two parts')
  assert.equal(draft(3), 'Finale')
  assert.equal(draft(), 'Two parts + Finale')

  const deck = decide({ indexes: [1, 2] }, { ...production, mode: 'slides' })
  assert.equal(deck.beats.length, 8)
  assert.ok(deck.beats.every((beat) => beat.episode === undefined))
})
