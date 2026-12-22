import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { chosenIndexes, combineOptions } from './arc-choice.js'
import { renderArc } from './arc-document.js'
import {
  check,
  checkedPath,
  directory,
  fingerprint,
  locked,
  writeJSON,
  writeText
} from './storage-files.js'
import { readBriefForTimeline } from './video-brief.js'
import { hasAuthoredBeats, storyFor } from './video-story.js'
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
// Several options in the order they appear. One option uses index alone.
const arcNumbers = z
  .array(arcNumber)
  .min(2)
  .max(3)
  .refine((rows) => rows.every((row, i) => !i || row > rows[i - 1]), 'Choose distinct options in order.')
const storyMode = z.enum(['keep', 'replace'])
const renderName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/)
const line = (limit) =>
  z
    .string()
    .trim()
    .max(limit)
    .regex(/^[^\x00-\x1f\x7f]*$/)
const videoInputs = z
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
// A deck pitch uses the production brief and Story. Keep the existing video
// evidence contract intact, including for rounds saved before deck proposals.
const inputs = z.union([
  videoInputs,
  z.strictObject({ kind: z.literal('slides'), sources: z.tuple([]) })
])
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
const snapshotId = z.string().regex(/^[a-f0-9]{64}$/)
const snapshot = z.strictObject({
  id: snapshotId,
  createdAt: z.iso.datetime(),
  first: z.string().max(300),
  count: z.number().int().positive()
})
const historySchema = z
  .strictObject({
    format: z.literal(1),
    projectId: project,
    revision,
    rounds: z.array(summary).max(maxRounds),
    chosen: z
      .strictObject({ round: id, index: arcNumber, indexes: arcNumbers.optional() })
      .refine(({ index, indexes }) => !indexes || indexes[0] === index)
      .nullable(),
    dismissed: z.boolean(),
    storyMode: storyMode.optional(),
    versions: z.array(snapshot).optional()
  })
  .refine(({ rounds }) => new Set(rounds.map(({ id }) => id)).size === rounds.length)
  .refine(
    ({ rounds, chosen, dismissed }) =>
      !chosen ||
      (!dismissed &&
        rounds.some(
          ({ id, count }) => id === chosen.round && chosenIndexes(chosen).every((row) => row < count)
        ))
  )
// The legacy root remains the long video (or deck) history. Both video
// histories share a lock and one atomic index replacement.
const index = historySchema.safeExtend({ short: historySchema.optional() })
const storyFormat = z.enum(['long', 'short'])
const proposal = z
  .strictObject({
    baseRevision: revision,
    storyFormat: storyFormat.optional(),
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
const choiceSchema = z
  .strictObject({
    action: z.enum(['choose', 'dismiss']),
    storyFormat: storyFormat.optional(),
    revision,
    round: id,
    index: arcNumber.optional(),
    indexes: arcNumbers.optional(),
    projectRevision: revision.optional(),
    story: storyMode.optional()
  })
  .refine(
    ({ action, index, indexes }) =>
      action === 'dismiss' || (index === undefined) !== (indexes === undefined),
    'Choose a story option.'
  )
  .refine(({ indexes, story }) => !indexes || story !== 'keep', 'Choose one option to keep your beats.')
const decision = z.union([
  choiceSchema,
  z.strictObject({
    action: z.literal('restore'),
    storyFormat: storyFormat.optional(),
    revision,
    projectRevision: revision,
    round: id,
    version: snapshotId
  })
])

const draftPath = (name) => 'Drafts/Video/' + name + '.mp4'
const manifestPath = (name) => 'Work/Video/Renders/' + name + '/render.json'
const filename = (index) => ['A.md', 'B.md', 'C.md'][index]
const markdownPath = (round, index) => 'Arcs/' + round + '/' + filename(index)
const hash = (file) => createHash('sha256').update(file).digest('hex')

function checkedInput(schema, value) {
  const parsed = schema.safeParse(value)
  check(parsed.success, parsed.error?.issues[0]?.message ?? 'Invalid story option request.')
  return parsed.data
}

// Snapshot the size and identity before opening, then read at most that many
// bytes. A renamed or growing file must never allow an unbounded read.
function readFile(folder, relative, limit) {
  const target = checkedPath(folder, relative)
  const info = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false })
  if (!info) return null
  check(info.isFile() && info.nlink === 1n && info.size <= limit, 'Invalid proposal file.')
  const ref = { path: relative, fingerprint: fingerprint(info) }
  const { fd, size } = openVideoInput(folder, ref)
  try {
    const data = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const read = fs.readSync(fd, data, offset, size - offset, null)
      check(read > 0, 'Proposal file changed while reading.')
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
  check(
    value.projectId === projectId && (!value.short || value.short.projectId === projectId),
    'Proposal history belongs to a different production.',
    409
  )
  return value
}

function historyFor(root, format) {
  if (format !== 'short') return root
  return root.short ?? loadIndex(null, root.projectId)
}

function replaceHistory(root, format, saved) {
  return format === 'short' ? { ...root, short: saved } : saved
}

function publicIndex({ revision, rounds, chosen, dismissed, storyMode, versions }) {
  return {
    revision,
    rounds,
    chosen,
    dismissed,
    ...(storyMode && { storyMode }),
    ...(versions && { versions })
  }
}

export function arcIndex(folder, projectId, format) {
  const root = loadIndex(videoMetadata(folder, 'arcs'), project.parse(projectId))
  return publicIndex(historyFor(root, format))
}

function roundSummary(history, roundId) {
  if (roundId === undefined) return history.rounds[0]
  id.parse(roundId)
  const row = history.rounds.find(({ id }) => id === roundId)
  check(row, 'Proposal round not found.', 404)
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
    check(file, 'Proposal round metadata is missing.')
    record = savedRound.parse(JSON.parse(file))
    check(
      record.projectId === projectId &&
        JSON.stringify(record.summary) === JSON.stringify(row) &&
        record.hashes.length === count &&
        record.draft?.path === (record.inputs.from ? draftPath(record.inputs.from) : undefined) &&
        (!record.render ||
          (record.inputs.from && record.render.manifest.path === manifestPath(record.inputs.from))),
      'Invalid proposal round metadata.'
    )
  } catch {
    return {
      ...summary,
      inputs: { sources: [] },
      documents: [],
      stale: true,
      reason: 'The saved proposal round metadata is missing or unreadable. Create a new round.'
    }
  }
  const documents = []
  for (const [index, digest] of record.hashes.entries()) {
    const relative = markdownPath(row.id, index)
    try {
      const file = readFile(folder, relative, maxMarkdown)
      check(file && hash(file) === digest, 'Proposal document changed.')
      documents.push({
        ...renderArc(file.toString('utf8'), { series: record.inputs.kind !== 'slides' }),
        path: relative
      })
    } catch {
      return {
        ...summary,
        inputs: record.inputs,
        documents: [],
        stale: true,
        reason:
          'Proposal document ' + filename(index) + ' changed or is unavailable. Create a new round.'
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

export function readArcState(folder, projectId, roundId, format) {
  const dir = videoMetadata(folder, 'arcs')
  const root = loadIndex(dir, project.parse(projectId))
  return view(folder, dir, historyFor(root, format), roundId)
}

// Old chat links identify just the round. Resolve them before rendering
// the beat editor. Untouched template rows do not create a second tab.
export function readStoryOptions(folder, production, roundId, requested) {
  const dir = videoMetadata(folder, 'arcs')
  const root = loadIndex(dir, production.id)
  if (production.mode !== 'video') return view(folder, dir, root, roundId)
  const shorts = historyFor(root, 'short')
  const hasShort = !!(shorts.rounds.length || production.shortBeats?.length)
  const hasLong = !!root.rounds.length || hasAuthoredBeats(production)
  const short = roundId
    ? shorts.rounds.some((row) => row.id === roundId)
    : hasShort && (!hasLong || requested === 'short')
  return {
    ...view(folder, dir, short ? shorts : root, roundId),
    storyFormat: short ? 'short' : 'long',
    both: hasLong && hasShort
  }
}

function persistIndex(dir, value) {
  const serialized = JSON.stringify(value, null, 2)
  check(Buffer.byteLength(serialized) + 1 <= maxIndex, 'Proposal history is full.')
  writeJSON(path.join(dir, 'index.json'), value)
}

export function saveArcRound(folder, projectId, value, companion) {
  project.parse(projectId)
  const next = checkedInput(proposal, value)
  const shorts =
    companion &&
    checkedInput(proposal, {
      ...next,
      storyFormat: 'short',
      baseRevision: companion.baseRevision,
      documents: companion.documents
    })
  check(
    !shorts || (!next.parent && next.storyFormat !== 'short'),
    'Pair only fresh long and short rounds.'
  )
  check(
    next.inputs.kind !== 'slides' || (!shorts && !next.storyFormat),
    'Choose video for a story format.'
  )
  const dir = videoMetadata(folder, 'arcs', true)
  return locked(path.join(dir, 'lock.db'), () => {
    const root = loadIndex(dir, projectId)
    const history = historyFor(root, next.storyFormat)
    const shortHistory = historyFor(root, 'short')
    // Check both revisions and all documents before writing either set.
    const prepared = prepareRound(folder, dir, projectId, history, next)
    const paired = shorts && prepareRound(folder, dir, projectId, shortHistory, shorts)
    const saved = prepared()
    const updated = replaceHistory(root, next.storyFormat, saved)
    if (paired) updated.short = paired()
    persistIndex(dir, updated)
    return {
      ...view(folder, dir, saved),
      ...(paired && { companion: view(folder, dir, updated.short) })
    }
  })
}

function prepareRound(folder, dir, projectId, history, next) {
  check(
    next.baseRevision === history.revision,
    'Story proposals changed. Reopen the current round.',
    409
  )
  check(history.rounds.length < maxRounds, 'Proposal history is full.')
  if (next.parent) {
    const parent = readRound(folder, dir, projectId, roundSummary(history, next.parent))
    check(!parent.stale, parent.reason, 409)
    check(
      isDeepStrictEqual(next.inputs, parent.inputs) &&
        isDeepStrictEqual(next.draft, parent.draft) &&
        isDeepStrictEqual(next.render, parent.render),
      'Use the exact saved evidence when revising a proposal round.',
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

  const rendered = next.documents.map((doc) => renderArc(doc, { series: next.inputs.kind !== 'slides' }))
  check(
    new Set(rendered.map((doc) => doc.title.toLowerCase())).size === rendered.length,
    'Use a distinct title for each option.'
  )
  const documents = rendered.map((doc) => doc.markdown)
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
    'Proposal inputs are too large.'
  )
  return () => {
    const root = directory(folder, 'Arcs')
    const staging = fs.mkdtempSync(path.join(root, '.arc-'))
    try {
      for (const [index, markdown] of documents.entries()) {
        check(Buffer.byteLength(markdown) <= maxMarkdown, 'Proposal document is too long.')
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
        'Proposal round already exists.',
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
      return saved
    } finally {
      fs.rmSync(staging, { recursive: true, force: true })
    }
  }
}

// Keep full beats out of the round index, browser payload and model context.
// The digest identifies duplicate versions and catches on-disk changes.
const versionPath = (id) => 'story-' + id + '.json'
const maxVersion = 64 * 1024 * 1024
function saveVersion(dir, versions = [], beats) {
  const data = JSON.stringify(beats, null, 2) + '\n'
  check(Buffer.byteLength(data) <= maxVersion, 'Story is too large to back up. Current beats kept.')
  const id = hash(data)
  writeText(checkedPath(dir, versionPath(id)), data)
  return [
    { id, createdAt: new Date().toISOString(), first: beats[0].title, count: beats.length },
    ...versions.filter((version) => version.id !== id)
  ]
}

function readVersion(dir, history, id, production) {
  check(
    history.versions?.some((version) => version.id === id),
    'Story version not found.',
    404
  )
  const data = readFile(dir, versionPath(id), maxVersion)
  check(data && hash(data) === id, 'This saved Story changed or is unavailable.', 409)
  const files = new Set(production.files.map((file) => file.id))
  return JSON.parse(data).map((beat) => ({
    speakerNotes: '',
    visualIdea: '',
    ...beat,
    assets: beat.assets.filter((asset) => files.has(asset))
  }))
}

export function decideArc(folder, projectId, value, production, applyStory, canRollback) {
  project.parse(projectId)
  const choice = checkedInput(decision, value)
  const dir = videoMetadata(folder, 'arcs')
  check(dir, 'Proposal round not found.', 404)
  return locked(path.join(dir, 'lock.db'), () => {
    const root = loadIndex(dir, projectId)
    const history = historyFor(root, choice.storyFormat)
    if (choice.storyFormat === 'short' && production) {
      check(production.mode === 'video', 'Choose video for shorts.')
      production = storyFor(production, 'short')
    }
    check(
      choice.revision === history.revision,
      'Story proposals changed. Reopen the current round.',
      409
    )
    const record = roundSummary(history, choice.round)
    const round = readRound(folder, dir, projectId, record)
    const choosing = choice.action === 'choose'
    const picks = choosing ? (choice.indexes ?? [choice.index]) : []
    let next
    let story
    if (choice.action === 'restore' || (choosing && production)) {
      check(
        production?.id === projectId &&
          (choice.projectRevision === production.revision ||
            (!hasAuthoredBeats(production) && choice.projectRevision === undefined)),
        'This production changed. Review the current Story beats and try again.',
        409
      )
    }
    if (choice.action === 'restore') {
      const beats = readVersion(dir, history, choice.version, production)
      next = { beats, title: beats[0].title }
    } else if (choosing) {
      check(
        picks.every((index) => index < record.count),
        'Story proposal not found.',
        404
      )
      check(!round.stale, round.reason, 409)
      if (production) {
        check(
          !hasAuthoredBeats(production) || choice.story,
          'Preview the new Story and choose whether to keep or replace your current beats.',
          409
        )
        story = choice.story ?? 'replace'
        if (story === 'replace')
          next = combineOptions(
            picks.map((index) => round.documents[index]),
            production.mode === 'video'
          )
      }
    }
    const saved = {
      ...history,
      revision: history.revision + 1,
      chosen: choosing
        ? { round: choice.round, index: picks[0], ...(choice.indexes && { indexes: picks }) }
        : null,
      storyMode: story,
      dismissed: !choosing
    }
    if (next && production.beats.length)
      saved.versions = saveVersion(dir, history.versions, production.beats)
    persistIndex(dir, replaceHistory(root, choice.storyFormat, saved))
    if (next) {
      // Both locks are held. A directory sync can fail after the manifest
      // rename. Keep the backup indexed unless the old Story is still current.
      try {
        applyStory(next.beats, next.title)
      } catch (error) {
        if (!canRollback || canRollback()) persistIndex(dir, root)
        throw error
      }
    }
    return {
      ...publicIndex(saved),
      round,
      ...(choice.storyFormat && { storyFormat: choice.storyFormat })
    }
  })
}
