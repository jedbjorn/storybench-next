import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { check, directory, fileName, locked, readJSON, writeText } from './storage-files.js'
import {
  assertVideoInput,
  captureVideoInput,
  readVideoJSON,
  videoInputRef,
  videoPath
} from './video-input.js'

export const timelineName = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,62}$/)
export const timelineRevision = z.number().int().positive()
export const videoTime = z.number().min(0).max(86400)
const segmentId = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/)
// Emit a single numeric items schema. Tuple-style draft-07 items can make
// the whole editing tool disappear in clients that only support arrays.
export const videoRange = z
  .array(videoTime)
  .length(2)
  .refine(([start, end]) => end > start, 'End must be after start')
export const sourceIndex = z.number().int().min(0).max(49)
export const sourcePaths = z.array(videoPath).min(1).max(50)
const timing = { src: videoRange.optional(), duration: videoTime.positive().optional() }
const timed = (schema) =>
  schema.refine(
    (row) => !!row.src !== !!row.duration,
    'Provide either a source range or an insert duration.'
  )
export const planTimings = z.array(timed(z.object(timing))).max(2000)
const textFields = {
  section: z.string().max(200).optional(),
  visual: z.string().max(400).optional(),
  headline: z.string().max(500).optional(),
  detail: z.string().max(1500).optional()
}
const fields = { ...timing, sourceIndex: sourceIndex.optional(), ...textFields }
const segment = timed(z.strictObject({ id: segmentId, ...fields }))
const importSegment = timed(z.strictObject({ id: segmentId.optional(), ...fields }))
const importSegments = z.array(importSegment).min(1).max(2000)
const inputFields = ['source', 'audio', 'transcript']
const bindingFields = ['source', 'sources', 'audio', 'transcript']
const maxRevisionBytes = 16 * 1024 * 1024
const record = z
  .strictObject({
    format: z.literal(1),
    timeline: timelineName,
    revision: timelineRevision,
    createdAt: z.iso.datetime(),
    source: videoInputRef,
    sources: z.array(videoInputRef).min(1).max(50).optional(),
    audio: videoInputRef.optional(),
    transcript: videoInputRef.optional(),
    segments: z.array(segment).min(1).max(2000)
  })
  .superRefine(({ source, sources, audio, transcript, segments }, ctx) => {
    if (sources && (audio || transcript || !isDeepStrictEqual(source, sources[0]))) {
      ctx.addIssue({
        code: 'custom',
        message: 'Visual-only timelines bind the first source and have no audio or transcript.'
      })
    }
    for (const [index, row] of segments.entries()) {
      if (
        sources && row.src
          ? row.sourceIndex === undefined || row.sourceIndex >= sources.length
          : row.sourceIndex !== undefined
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['segments', index, 'sourceIndex'],
          message: 'Use a valid source index on each visual-only video segment.'
        })
      }
    }
  })

const placement = segmentId.nullable().optional()
const patch = z
  .strictObject({
    ...timing,
    sourceIndex: sourceIndex.optional(),
    ...Object.fromEntries(Object.entries(textFields).map(([key, schema]) => [key, schema.nullable()]))
  })
  .refine((row) => !(row.src && row.duration), 'Choose one timing type.')
export const timelineEdits = z
  .array(
    z.discriminatedUnion('op', [
      z.strictObject({
        op: z.literal('insert'),
        after: placement,
        segment: timed(z.strictObject(fields))
      }),
      z.strictObject({ op: z.literal('remove'), id: segmentId }),
      z.strictObject({ op: z.literal('move'), id: segmentId, after: placement }),
      z.strictObject({ op: z.literal('update'), id: segmentId, patch })
    ])
  )
  .max(300)
export const timelineCreate = {
  source: videoPath.optional(),
  sources: sourcePaths.optional(),
  audio: videoPath.optional(),
  transcript: videoPath.optional(),
  plan: videoPath.optional(),
  segments: importSegments.optional()
}
export const timelineEdit = {
  baseRevision: timelineRevision,
  source: videoPath.optional(),
  audio: videoPath.nullable().optional(),
  transcript: videoPath.nullable().optional(),
  edits: timelineEdits.optional()
}

export function videoMetadata(folder, name, create = false) {
  check(
    fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory(),
    'Production folder unavailable',
    404
  )
  if (create) return directory(directory(folder, '.storybench-video'), name)
  const base = path.join(folder, '.storybench-video')
  for (const dir of [base, path.join(base, name)]) {
    const info = fs.lstatSync(dir, { throwIfNoEntry: false })
    if (!info) return null
    check(info.isDirectory(), 'Invalid video metadata directory')
  }
  return path.join(base, name)
}

function timelineDirectory(folder, timeline, create = false) {
  timelineName.parse(timeline)
  fileName(timeline)
  const base = videoMetadata(folder, 'timelines', create)
  if (!base) return null
  if (create) return directory(base, timeline)
  const dir = path.join(base, timeline)
  const info = fs.lstatSync(dir, { throwIfNoEntry: false })
  if (!info) return null
  check(info.isDirectory(), 'Invalid video timeline directory')
  return dir
}

function head(dir) {
  return fs.readdirSync(dir).reduce((revision, name) => {
    const match = /^([1-9]\d{0,14})\.json$/.exec(name)
    return match ? Math.max(revision, Number(match[1])) : revision
  }, 0)
}

function readRevision(dir, timeline, revision) {
  const target = path.join(dir, revision + '.json')
  const info = fs.lstatSync(target, { throwIfNoEntry: false })
  check(info, 'Video timeline revision not found', 404)
  check(
    info.isFile() && info.nlink === 1 && info.size <= maxRevisionBytes,
    'Invalid video timeline revision'
  )
  const result = record.parse(readJSON(target))
  check(result.timeline === timeline && result.revision === revision, 'Invalid video timeline revision')
  check(
    new Set(result.segments.map((row) => row.id)).size === result.segments.length,
    'Duplicate segment ID'
  )
  return result
}

export function loadVideoTimeline(folder, timeline, revision) {
  if (revision !== undefined) timelineRevision.parse(revision)
  const dir = timelineDirectory(folder, timeline)
  check(dir, 'Video timeline not found', 404)
  const version = revision ?? head(dir)
  check(version, 'Video timeline not found', 404)
  return readRevision(dir, timeline, version)
}

function saveRevision(dir, next) {
  const target = path.join(dir, next.revision + '.json')
  check(!fs.lstatSync(target, { throwIfNoEntry: false }), 'Video timeline revision already exists', 409)
  const value = record.parse(next)
  const json = JSON.stringify(value, null, 2) + '\n'
  check(
    Buffer.byteLength(json) <= maxRevisionBytes,
    'Video timeline revision exceeds the storage limit.'
  )
  writeText(target, json)
  return value
}

function nextInputs(folder, options, previous = {}) {
  if (options.sources || previous.sources) {
    check(
      options.source === undefined && options.audio === undefined && options.transcript === undefined,
      'Visual-only timelines have immutable source bindings and no audio or transcript.'
    )
    const sources =
      previous.sources ??
      options.sources.map((relative) => captureVideoInput(folder, relative, 'source'))
    for (const source of sources) assertVideoInput(folder, source)
    return { source: sources[0], sources }
  }
  const result = {}
  for (const key of inputFields) {
    const relative = options[key]
    if (relative === null) continue
    const saved =
      relative === undefined
        ? previous[key]
        : captureVideoInput(folder, relative, key === 'transcript' ? 'json' : key)
    if (saved) {
      assertVideoInput(folder, saved)
      result[key] = saved
    }
  }
  return result
}

export function createVideoTimeline(folder, timeline, input) {
  const options = z.strictObject(timelineCreate).parse(input)
  check(!!options.source !== !!options.sources, 'Provide one source or a visual-only sources list.')
  check(
    !!options.segments !== !!options.plan,
    'Provide inline segments or a project-relative plan JSON path.'
  )
  const dir = timelineDirectory(folder, timeline, true)
  return locked(path.join(dir, 'lock.db'), () => {
    check(!head(dir), 'Video timeline already exists', 409)
    const inputs = nextInputs(folder, options)
    const plan = options.plan
      ? readVideoJSON(folder, captureVideoInput(folder, options.plan, 'json'), maxRevisionBytes)
      : options.segments
    const segments = importSegments.parse(plan).map((row) => ({ ...row, id: row.id ?? randomUUID() }))
    check(new Set(segments.map((row) => row.id)).size === segments.length, 'Duplicate segment ID')
    return saveRevision(dir, {
      format: 1,
      timeline,
      revision: 1,
      createdAt: new Date().toISOString(),
      ...inputs,
      segments
    })
  })
}

function segmentIndex(segments, id) {
  const index = segments.findIndex((row) => row.id === id)
  check(index !== -1, 'Segment ID not found: ' + id, 404)
  return index
}

function insert(segments, row, after) {
  const index =
    after === undefined ? segments.length : after === null ? 0 : segmentIndex(segments, after) + 1
  segments.splice(index, 0, row)
}

export function editVideoTimeline(folder, timeline, input) {
  const { baseRevision, edits = [], ...options } = z.strictObject(timelineEdit).parse(input)
  const dir = timelineDirectory(folder, timeline)
  check(dir, 'Video timeline not found', 404)
  return locked(path.join(dir, 'lock.db'), () => {
    const currentRevision = head(dir)
    check(currentRevision, 'Video timeline not found', 404)
    check(
      currentRevision === baseRevision,
      `Video timeline changed. Read revision ${currentRevision} before editing.`,
      409
    )
    const previous = readRevision(dir, timeline, baseRevision)
    const next = applyTimelineEdits(folder, previous, { baseRevision, edits, ...options })
    return next === previous ? previous : saveRevision(dir, next)
  })
}

export function videoTimelineDiff(before, after) {
  const changes = new Map()
  const previous = new Map(before.segments.map((segment) => [segment.id, segment]))
  const current = new Map(after.segments.map((segment) => [segment.id, segment]))
  const retainedBefore = [...previous.keys()].filter((id) => current.has(id))
  const retainedAfter = [...current.keys()].filter((id) => previous.has(id))
  const positions = new Map(retainedAfter.map((id, index) => [id, index]))
  const inputs = bindingFields.filter((key) => !isDeepStrictEqual(before[key], after[key]))
  const cutKey = (version, row) => JSON.stringify([shotSource(version, row), row.src])
  const previousCuts = new Set(
    before.segments.filter((row) => row.src).map((row) => cutKey(before, row))
  )
  const timingOf = (row) =>
    row.src
      ? { src: row.src, ...(row.sourceIndex !== undefined && { sourceIndex: row.sourceIndex }) }
      : { duration: row.duration }
  const counts = { added: 0, removed: 0, updated: 0, moved: 0, reusedSourceRanges: 0 }
  for (const [id, row] of current) {
    if (row.src && previousCuts.has(cutKey(after, row))) counts.reusedSourceRanges++
    const old = previous.get(id)
    if (!old) {
      counts.added++
      changes.set(id, { id, added: true, ...timingOf(row) })
      continue
    }
    const fieldsChanged = Object.keys(fields).filter((key) => !isDeepStrictEqual(old[key], row[key]))
    if (!fieldsChanged.length) continue
    counts.updated++
    changes.set(id, {
      id,
      fields: fieldsChanged,
      ...(fieldsChanged.some((key) => key in timing) && {
        from: old.src ?? old.duration,
        to: row.src ?? row.duration
      }),
      ...(fieldsChanged.includes('sourceIndex') && {
        sourceIndex: row.sourceIndex,
        fromSourceIndex: old.sourceIndex
      })
    })
  }
  for (const [id, row] of previous) {
    if (current.has(id)) continue
    counts.removed++
    changes.set(id, { id, removed: true, ...timingOf(row) })
  }
  retainedBefore.forEach((id, index) => {
    const to = positions.get(id)
    if (index === to) return
    counts.moved++
    changes.set(id, { ...changes.get(id), id, moved: { from: index, to } })
  })
  return {
    fromRevision: before.revision,
    revision: after.revision,
    counts,
    inputs,
    changes: [...changes.values()]
  }
}

export function shotSource(version, segment) {
  return version.sources ? version.sources[segment.sourceIndex] : version.source
}

// Simulate the same mutations before changing the head. Validation and
// rendering can be asynchronous and must never hold the metadata mutex.
export function applyTimelineEdits(folder, previous, input) {
  const { baseRevision, edits = [], ...options } = z.strictObject(timelineEdit).parse(input)
  check(baseRevision === previous.revision, 'Unexpected timeline revision.', 409)
  const bindings = nextInputs(folder, options, previous)
  const segments = [...previous.segments]
  for (const edit of edits) {
    if (edit.op === 'insert') {
      insert(segments, { id: randomUUID(), ...edit.segment }, edit.after)
      continue
    }
    const index = segmentIndex(segments, edit.id)
    if (edit.op === 'update') {
      const updated = { ...segments[index] }
      if (edit.patch.src) delete updated.duration
      if (edit.patch.duration) {
        delete updated.src
        delete updated.sourceIndex
      }
      for (const [field, value] of Object.entries(edit.patch)) {
        if (value === null) delete updated[field]
        else updated[field] = value
      }
      segments[index] = updated
      continue
    }
    if (edit.op === 'move' && edit.after === edit.id) continue
    const [row] = segments.splice(index, 1)
    if (edit.op === 'move') insert(segments, row, edit.after)
  }
  if (
    bindingFields.every((key) => isDeepStrictEqual(bindings[key], previous[key])) &&
    isDeepStrictEqual(segments, previous.segments)
  )
    return previous
  return record.parse({
    format: 1,
    timeline: previous.timeline,
    revision: baseRevision + 1,
    createdAt: new Date().toISOString(),
    ...bindings,
    segments
  })
}
