import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { renderArc } from './arc-document.js'
import { check, checkedPath, directory, fingerprint, locked, writeJSON } from './storage-files.js'
import { readBriefForTimeline } from './video-brief.js'
import { hasAuthoredBeats } from './video-story.js'
import {
  assertVideoInput,
  captureVideoInput,
  openVideoInput,
  videoFormat,
  videoInputRef
} from './video-input.js'
import { loadVideoTimeline, timelineName, timelineRevision, videoMetadata } from './video-timeline.js'

// renderArc limits Markdown to 6,000 UTF-16 code units.
const maxMarkdown = 18000
const maxIndex = 4 * 1024 * 1024
const maxRound = 512 * 1024
const maxRounds = 2000
const project = z.string().min(1).max(128)
const id = z.uuid()
const revision = z.number().int().nonnegative()
const arcNumber = z.number().int().min(0).max(2)
const storyMode = z.enum(['keep', 'replace'])
const renderName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/)
const line = (limit) =>
  z
    .string()
    .trim()
    .max(limit)
    .regex(/^[^\x00-\x1f\x7f]*$/)
const inputs = z
  .strictObject({
    sources: z.array(videoInputRef).max(50),
    samples: z
      .array(
        z.strictObject({
          id: z.string().regex(/^v-[a-f0-9]{20}$/),
          sourceIndex: z.number().int().min(0).max(49),
          time: z.number().min(0).max(86400)
        })
      )
      .min(1)
      .max(48)
      .optional(),
    transcript: videoInputRef.optional(),
    brief: timelineName.optional(),
    briefRevision: timelineRevision.optional(),
    from: renderName.optional()
  })
  .refine(
    ({ sources, samples }) => !samples || samples.every((s) => s.sourceIndex < sources.length),
    'Unknown visual source.'
  )
  .refine(
    ({ sources, transcript }) => sources.length > 0 || !!transcript,
    'Choose source footage or a transcript.'
  )
  .refine(
    ({ sources }) => new Set(sources.map(({ path }) => path)).size === sources.length,
    'Choose distinct sources.'
  )
  .refine(
    ({ transcript, brief, briefRevision }) =>
      brief === undefined ? briefRevision === undefined : !!transcript && briefRevision !== undefined,
    'Bind the brief and its revision to the transcript.'
  )
const summary = z.strictObject({
  id,
  name: line(120).min(1),
  model: line(200),
  createdAt: z.iso.datetime(),
  count: z.number().int().min(1).max(3),
  parent: id.optional()
})
const renderRef = z.strictObject({
  manifest: videoInputRef,
  timeline: timelineName,
  revision: timelineRevision,
  timelineFingerprint: z.string().regex(/^[a-f0-9]{64}$/)
})
const draftEvidence = { draft: videoInputRef.optional(), render: renderRef.optional() }
const savedRound = z.strictObject({
  format: z.literal(1),
  projectId: project,
  summary,
  inputs,
  ...draftEvidence,
  hashes: z
    .array(z.string().regex(/^[a-f0-9]{64}$/))
    .min(1)
    .max(3)
})
const index = z
  .strictObject({
    format: z.literal(1),
    projectId: project,
    revision,
    rounds: z.array(summary).max(maxRounds),
    chosen: z.strictObject({ round: id, index: arcNumber }).nullable(),
    dismissed: z.boolean(),
    storyMode: storyMode.optional()
  })
  .refine(({ rounds }) => new Set(rounds.map(({ id }) => id)).size === rounds.length)
  .refine(
    ({ rounds, chosen, dismissed }) =>
      !chosen ||
      (!dismissed && rounds.some(({ id, count }) => id === chosen.round && chosen.index < count))
  )
const proposal = z
  .strictObject({
    baseRevision: revision,
    documents: z.array(z.string()).min(1).max(3),
    model: summary.shape.model,
    name: summary.shape.name,
    inputs,
    ...draftEvidence,
    parent: id.optional()
  })
  .refine(
    ({ inputs, draft, render }) =>
      inputs.from
        ? draft?.path === draftPath(inputs.from) && render?.manifest.path === manifestPath(inputs.from)
        : !draft && !render,
    'Supply the pinned draft and render metadata for a prior draft.'
  )
const decision = z
  .strictObject({
    action: z.enum(['choose', 'dismiss']),
    revision,
    round: id,
    index: arcNumber.optional(),
    projectRevision: revision.optional(),
    story: storyMode.optional()
  })
  .refine(({ action, index }) => action === 'dismiss' || index !== undefined, 'Choose an arc.')

const draftPath = (name) => 'Drafts/Video/' + name + '.mp4'
const manifestPath = (name) => 'Work/Video/Renders/' + name + '/render.json'
const filename = (index) => ['A.md', 'B.md', 'C.md'][index]
const markdownPath = (round, index) => 'Arcs/' + round + '/' + filename(index)
const hash = (file) => createHash('sha256').update(file).digest('hex')

function checkedInput(schema, value) {
  const parsed = schema.safeParse(value)
  check(parsed.success, parsed.error?.issues[0]?.message ?? 'Invalid arc request.')
  return parsed.data
}

// Snapshot the size and identity before opening, then read at most that many
// bytes. A renamed or growing file must never allow an unbounded read.
function readFile(folder, relative, limit) {
  const target = checkedPath(folder, relative)
  const info = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false })
  if (!info) return null
  check(info.isFile() && info.nlink === 1n && info.size <= limit, 'Invalid arc file.')
  const ref = { path: relative, fingerprint: fingerprint(info) }
  const { fd, size } = openVideoInput(folder, ref)
  try {
    const data = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const read = fs.readSync(fd, data, offset, size - offset, null)
      check(read > 0, 'Arc file changed while reading.')
      offset += read
    }
    assertVideoInput(folder, ref)
    return data
  } finally {
    fs.closeSync(fd)
  }
}

function loadIndex(dir, projectId) {
  const data = dir && readFile(dir, 'index.json', maxIndex)
  if (!data) return { format: 1, projectId, revision: 0, rounds: [], chosen: null, dismissed: false }
  const value = index.parse(JSON.parse(data))
  check(value.projectId === projectId, 'Arc history belongs to a different production.', 409)
  return value
}

function publicIndex({ revision, rounds, chosen, dismissed, storyMode }) {
  return { revision, rounds, chosen, dismissed, ...(storyMode && { storyMode }) }
}

export function arcIndex(folder, projectId) {
  return publicIndex(loadIndex(videoMetadata(folder, 'arcs'), project.parse(projectId)))
}

function roundSummary(history, roundId) {
  if (roundId === undefined) return history.rounds[0]
  id.parse(roundId)
  const row = history.rounds.find(({ id }) => id === roundId)
  check(row, 'Arc proposal round not found.', 404)
  return row
}

export function captureArcDraft(folder, from) {
  renderName.parse(from)
  return {
    draft: captureVideoInput(folder, draftPath(from), 'source'),
    manifest: captureVideoInput(folder, manifestPath(from), 'json')
  }
}

function staleInputs(folder, { inputs, draft, render }) {
  for (const [label, ref] of [
    ...inputs.sources.map((ref) => ['Source footage', ref]),
    ['Transcript', inputs.transcript],
    ['Draft', draft],
    ['Draft render manifest', render?.manifest]
  ]) {
    if (!ref) continue
    try {
      assertVideoInput(folder, ref)
    } catch {
      return label + ' changed or is unavailable. Reopen the current inputs and create a new round.'
    }
  }
  if (inputs.from && !render) return 'The prior draft metadata was not pinned. Create a new round.'
  if (render) {
    try {
      const version = loadVideoTimeline(folder, render.timeline, render.revision)
      if (
        hash(JSON.stringify(version)) !== render.timelineFingerprint ||
        !isDeepStrictEqual(version.sources ?? [version.source], inputs.sources) ||
        !isDeepStrictEqual(version.transcript, inputs.transcript)
      )
        throw new Error()
    } catch {
      return 'The prior draft timeline changed or is unavailable. Reopen the current inputs and create a new round.'
    }
  }
  if (inputs.brief) {
    let brief
    try {
      brief = readBriefForTimeline(folder, inputs.brief, { transcript: inputs.transcript })
    } catch {
      return 'The transcript brief is unavailable. Open the current brief and create a new round.'
    }
    if (brief.stale || brief.briefRevision !== inputs.briefRevision)
      return 'The transcript brief has changed. Open the current brief and create a new round.'
  }
}

export function assertArcInputs(folder, record) {
  const reason = staleInputs(folder, record)
  check(!reason, reason, 409)
}

function readRound(folder, dir, projectId, row) {
  const { count, ...summary } = row
  let record
  try {
    const file = readFile(dir, row.id + '.json', maxRound)
    check(file, 'Arc round metadata is missing.')
    record = savedRound.parse(JSON.parse(file))
    check(
      record.projectId === projectId &&
        JSON.stringify(record.summary) === JSON.stringify(row) &&
        record.hashes.length === count &&
        record.draft?.path === (record.inputs.from ? draftPath(record.inputs.from) : undefined) &&
        (!record.render ||
          (record.inputs.from && record.render.manifest.path === manifestPath(record.inputs.from))),
      'Invalid arc round metadata.'
    )
  } catch {
    return {
      ...summary,
      inputs: { sources: [] },
      documents: [],
      stale: true,
      reason: 'The saved arc round metadata is missing or unreadable. Create a new round.'
    }
  }
  const documents = []
  for (const [index, digest] of record.hashes.entries()) {
    const relative = markdownPath(row.id, index)
    try {
      const file = readFile(folder, relative, maxMarkdown)
      check(file && hash(file) === digest, 'Arc document changed.')
      documents.push({ ...renderArc(file.toString('utf8')), path: relative })
    } catch {
      return {
        ...summary,
        inputs: record.inputs,
        documents: [],
        stale: true,
        reason: 'Arc document ' + filename(index) + ' changed or is unavailable. Create a new round.'
      }
    }
  }
  const reason = staleInputs(folder, record)
  return {
    ...summary,
    inputs: record.inputs,
    ...(record.draft && { draft: record.draft }),
    ...(record.render && { render: record.render }),
    documents,
    stale: !!reason,
    ...(reason && { reason })
  }
}

function view(folder, dir, history, roundId) {
  const row = roundSummary(history, roundId)
  return {
    ...publicIndex(history),
    round: row ? readRound(folder, dir, history.projectId, row) : null
  }
}

export function readArcState(folder, projectId, roundId) {
  const dir = videoMetadata(folder, 'arcs')
  return view(folder, dir, loadIndex(dir, project.parse(projectId)), roundId)
}

function persistIndex(dir, value) {
  const serialized = JSON.stringify(value, null, 2)
  check(Buffer.byteLength(serialized) + 1 <= maxIndex, 'Arc proposal history is full.')
  writeJSON(path.join(dir, 'index.json'), value)
}

export function saveArcRound(folder, projectId, value) {
  project.parse(projectId)
  const next = checkedInput(proposal, value)
  const dir = videoMetadata(folder, 'arcs', true)
  return locked(path.join(dir, 'lock.db'), () => {
    const history = loadIndex(dir, projectId)
    check(
      next.baseRevision === history.revision,
      'Arc proposals changed. Reopen the current round.',
      409
    )
    check(history.rounds.length < maxRounds, 'Arc proposal history is full.')
    if (next.parent) {
      const parent = readRound(folder, dir, projectId, roundSummary(history, next.parent))
      check(!parent.stale, parent.reason, 409)
      check(
        isDeepStrictEqual(next.inputs, parent.inputs) &&
          isDeepStrictEqual(next.draft, parent.draft) &&
          isDeepStrictEqual(next.render, parent.render),
        'Use the exact saved evidence when revising an arc round.',
        409
      )
    }
    for (const { path } of next.inputs.sources) videoFormat(path, 'source')
    if (next.inputs.transcript)
      check(
        path.extname(next.inputs.transcript.path).toLowerCase() === '.json',
        'Choose a JSON transcript.'
      )
    const { draft, render } = next
    const references = { inputs: next.inputs, ...(draft && { draft, render }) }
    assertArcInputs(folder, references)

    const documents = next.documents.map((markdown) => renderArc(markdown).markdown)
    const row = {
      id: randomUUID(),
      name: next.name,
      model: next.model,
      createdAt: new Date().toISOString(),
      count: documents.length,
      ...(next.parent && { parent: next.parent })
    }
    const record = {
      format: 1,
      projectId,
      summary: row,
      ...references,
      hashes: documents.map(hash)
    }
    check(
      Buffer.byteLength(JSON.stringify(record, null, 2)) + 1 <= maxRound,
      'Arc inputs are too large.'
    )
    const root = directory(folder, 'Arcs')
    const staging = fs.mkdtempSync(path.join(root, '.arc-'))
    try {
      for (const [index, markdown] of documents.entries()) {
        check(Buffer.byteLength(markdown) <= maxMarkdown, 'Arc document is too long.')
        fs.writeFileSync(path.join(staging, filename(index)), markdown, {
          flag: 'wx',
          mode: 0o600,
          flush: true
        })
      }
      assertArcInputs(folder, record)
      const destination = checkedPath(folder, 'Arcs/' + row.id)
      const metadata = checkedPath(dir, row.id + '.json')
      check(
        !fs.existsSync(destination) && !fs.existsSync(metadata),
        'Arc proposal round already exists.',
        409
      )
      fs.renameSync(staging, destination)
      writeJSON(metadata, record)
      const saved = {
        ...history,
        revision: history.revision + 1,
        rounds: [row, ...history.rounds],
        chosen: null,
        dismissed: false,
        storyMode: undefined
      }
      persistIndex(dir, saved)
      return view(folder, dir, saved, row.id)
    } finally {
      fs.rmSync(staging, { recursive: true, force: true })
    }
  })
}

export function decideArc(folder, projectId, value, production, applyStory) {
  project.parse(projectId)
  const choice = checkedInput(decision, value)
  const dir = videoMetadata(folder, 'arcs')
  check(dir, 'Arc proposal round not found.', 404)
  return locked(path.join(dir, 'lock.db'), () => {
    const history = loadIndex(dir, projectId)
    check(choice.revision === history.revision, 'Arc proposals changed. Reopen the current round.', 409)
    const record = roundSummary(history, choice.round)
    const round = readRound(folder, dir, projectId, record)
    const dismissed = choice.action === 'dismiss'
    let story
    if (!dismissed) {
      check(choice.index < record.count, 'Arc proposal not found.', 404)
      check(!round.stale, round.reason, 409)
      if (production) {
        const authored = hasAuthoredBeats(production)
        check(
          production.id === projectId &&
            (choice.projectRevision === production.revision ||
              (!authored && choice.projectRevision === undefined)),
          'This output changed. Review the current Story beats before choosing this arc.',
          409
        )
        check(
          !authored || choice.story,
          'Preview the new Story and choose whether to keep or replace your current beats.',
          409
        )
        story = choice.story ?? 'replace'
      }
    }
    const saved = {
      ...history,
      revision: history.revision + 1,
      chosen: dismissed ? null : { round: choice.round, index: choice.index },
      storyMode: story,
      dismissed
    }
    persistIndex(dir, saved)
    if (story === 'replace') {
      // The library and arc locks are both held. Restore the choice if the
      // synchronous manifest commit fails, without touching saved proposals.
      const doc = round.documents[choice.index]
      try {
        applyStory(doc.beats, doc.title)
      } catch (error) {
        persistIndex(dir, history)
        throw error
      }
    }
    return { ...publicIndex(saved), round }
  })
}
