import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { check, fileName, locked, readJSON, writeJSON } from './storage-files.js'
import {
  assertVideoInput,
  captureVideoInput,
  videoInputRef,
  videoPage,
  videoPath
} from './video-input.js'
import {
  loadVideoTimeline,
  timelineName,
  timelineRevision,
  videoMetadata,
  videoTime
} from './video-timeline.js'
import { loadVideoTranscript } from './video-transcript.js'

const kinds = z.enum(['claim', 'correction', 'private', 'avoid'])
const timeRange = { start: videoTime, end: videoTime }
const quote = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/[\p{L}\p{N}]/u)
const citation = z
  .strictObject({ ...timeRange, quote })
  .refine(({ start, end }) => end > start && end - start <= 60)
const window = z.strictObject(timeRange).refine(({ start, end }) => end > start)
const evidence = z.array(citation).min(1).max(3)
const windows = z.array(window).min(1).max(3)
const text = z.string().trim().min(1).max(280)
const privateReason = z.enum(['personal', 'confidential', 'creator-request']).optional()
const avoidReason = z
  .enum(['false-start', 'repeated', 'off-topic', 'unverified', 'creator-request'])
  .optional()
const entries = (protectedCite, supersedes) =>
  z
    .array(
      z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('claim'), text, cite: evidence }),
        z.strictObject({ kind: z.literal('correction'), text, cite: evidence, supersedes }),
        z.strictObject({ kind: z.literal('private'), cite: protectedCite, reason: privateReason }),
        z.strictObject({ kind: z.literal('avoid'), cite: protectedCite, reason: avoidReason })
      ])
    )
    .min(1)
    .max(100)
const changeShape = z.strictObject({
  baseRevision: timelineRevision.optional(),
  entries: entries(evidence, evidence)
})
const stored = z.strictObject({
  format: z.literal(1),
  brief: timelineName,
  briefRevision: timelineRevision,
  transcript: videoInputRef,
  entries: entries(windows, windows)
})

function briefPath(folder, brief, create = false) {
  timelineName.parse(brief)
  fileName(brief)
  const dir = videoMetadata(folder, 'briefs', create)
  check(dir, 'Video brief not found.', 404)
  return path.join(dir, brief + '.json')
}

function loadBrief(file, brief) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false })
  if (!info) return null
  check(info.isFile() && info.nlink === 1 && info.size <= 1024 * 1024, 'Invalid video brief file.')
  const row = stored.parse(readJSON(file))
  check(row.brief === brief, 'Invalid video brief name.')
  return row
}

const normalize = (value) => value.normalize('NFC').replace(/\s+/gu, ' ').trim()
const folded = (value) => normalize(value).toLowerCase()
const tokenText = (value) => ' ' + (folded(value).match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).join(' ') + ' '
const onlyTimes = ({ start, end }) => ({ start, end })
const near = 0.001

function quoteMatches(quote) {
  const literal = normalize(quote).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${literal}(?![\\p{L}\\p{M}\\p{N}])`, 'giu')
}

function verifyCitation(transcript, { start, end, quote }, label) {
  check(end <= transcript.duration + near, `${label} exceeds the transcript duration.`)
  const rows = transcript.wordRange(start, end)
  const inside = (word) => word.start >= start - near && word.end <= end + near
  const matches = []
  if (rows.some(inside)) {
    const wanted = folded(quote)
    const words = rows.map((row) => normalize(row.word))
    for (let first = 0; first < rows.length; first++) {
      let phrase = ''
      let lastEnd = rows[first].start
      for (let last = first; last < rows.length && inside(rows[last]); last++) {
        phrase += (phrase ? ' ' : '') + words[last]
        lastEnd = Math.max(lastEnd, rows[last].end)
        const key = folded(phrase)
        if (key === wanted && lastEnd > rows[first].start) {
          matches.push({ start: rows[first].start, end: lastEnd, quote: phrase })
          break
        }
        if (!wanted.startsWith(key + ' ')) break
      }
      if (matches.length > 1) break
    }
  } else {
    // Older transcripts can ground a quotation at the enclosing segment's times.
    for (const row of transcript.segmentRange(start, end)) {
      if (row.start < start - near || row.end > end + near || row.end <= row.start) continue
      for (const [phrase] of normalize(row.text).matchAll(quoteMatches(quote))) {
        matches.push({ start: row.start, end: row.end, quote: phrase })
      }
      if (matches.length > 1) break
    }
  }
  check(matches.length, `${label} quote does not match the words in its time range.`)
  check(matches.length === 1, `${label} quote repeats in its time range. Narrow the citation.`)
  return matches[0]
}

function groundEntries(transcript, proposed) {
  const protectedRanges = []
  function protect(rows, label, sensitive) {
    return rows.map((row) => {
      const { quote } = verifyCitation(transcript, row, label)
      const range = onlyTimes(row)
      protectedRanges.push({ ...range, ...(sensitive && { restricted: tokenText(quote) }) })
      return range
    })
  }
  const result = proposed.map((row, i) => {
    const label = `Brief entry ${i + 1}`
    const { kind } = row
    if (kind === 'private' || kind === 'avoid') {
      return {
        kind,
        cite: protect(row.cite, label, kind === 'private'),
        ...(row.reason && { reason: row.reason })
      }
    }
    const cite = row.cite.map((item) => verifyCitation(transcript, item, label))
    return {
      kind,
      text: row.text,
      cite,
      ...(kind === 'correction' && {
        supersedes: protect(row.supersedes, label + ' superseded evidence', true)
      })
    }
  })
  for (const [i, row] of result.entries()) {
    if (!row.text) continue
    const publicText = [row.text, ...row.cite.map(({ quote }) => quote)].map(tokenText)
    for (const region of protectedRanges) {
      check(
        !row.cite.some((cite) => cite.start < region.end && region.start < cite.end),
        `Brief entry ${i + 1} cites a range marked for omission.`
      )
      const repeated = region.restricted && publicText.some((value) => value.includes(region.restricted))
      check(!repeated, `Brief entry ${i + 1} repeats restricted evidence.`)
    }
  }
  return result
}

function readStatus(folder, saved, version, requestedPath) {
  let reason
  try {
    assertVideoInput(folder, saved.transcript)
  } catch (error) {
    reason = error.status === 409 ? 'transcriptChanged' : 'transcriptUnavailable'
  }
  const { transcript } = saved
  if (!reason && requestedPath && requestedPath !== transcript.path) reason = 'transcriptMismatch'
  if (
    !reason &&
    version &&
    (version.transcript?.path !== transcript.path ||
      version.transcript?.fingerprint !== transcript.fingerprint)
  )
    reason = 'timelineTranscriptMismatch'
  return {
    brief: saved.brief,
    briefRevision: saved.briefRevision,
    transcript: transcript.path,
    ...(version && { timeline: version.timeline, revision: version.revision }),
    stale: !!reason,
    ...(reason && { reason })
  }
}

export function readBriefForTimeline(folder, brief, version) {
  const saved = loadBrief(briefPath(folder, brief), brief)
  check(saved, 'Video brief not found.', 404)
  const status = readStatus(folder, saved, version)
  return { ...status, entries: status.stale ? [] : saved.entries }
}

function saveBrief(folder, brief, input, change) {
  const file = briefPath(folder, brief, true)
  return locked(path.join(path.dirname(file), 'lock.db'), () => {
    const previous = loadBrief(file, brief)
    check(
      previous?.briefRevision === change.baseRevision,
      previous
        ? `Read brief revision ${previous.briefRevision} before replacing it.`
        : 'Video brief does not exist.',
      409
    )
    const transcript = loadVideoTranscript(folder, input)
    const next = stored.parse({
      format: 1,
      brief,
      briefRevision: (previous?.briefRevision ?? 0) + 1,
      transcript: input,
      entries: groundEntries(transcript, change.entries)
    })
    assertVideoInput(folder, input)
    writeJSON(file, next)
    return next
  })
}

function briefTool(
  folder,
  { brief, timeline, revision, transcript, change, kind, search, includeQuotes, limit = 8, offset }
) {
  check(!timeline || !transcript, 'Choose a timeline or a transcript path.')
  check(revision === undefined || timeline, 'Choose a timeline for its revision.')
  const version = timeline ? loadVideoTimeline(folder, timeline, revision) : null
  if (change) {
    const input = version
      ? version.transcript
      : transcript && captureVideoInput(folder, transcript, 'json')
    check(input, 'Choose a timeline with a transcript or a transcript JSON path.')
    const saved = saveBrief(folder, brief, input, change)
    return { ...readStatus(folder, saved, version), entries: saved.entries.length }
  }
  const saved = loadBrief(briefPath(folder, brief), brief)
  check(saved, 'Video brief not found.', 404)
  const status = readStatus(folder, saved, version, transcript)
  if (status.stale) return { ...status, items: [], total: 0 }
  const needle = search && folded(search)
  const rows = saved.entries.filter((row) => {
    if (kind && row.kind !== kind) return false
    if (!needle) return true
    return [row.kind, row.text, row.reason, ...row.cite.map((cite) => cite.quote)].some(
      (value) => value && folded(value).includes(needle)
    )
  })
  return {
    ...status,
    ...videoPage(
      rows.map((row) => (includeQuotes ? row : { ...row, cite: row.cite.map(onlyTimes) })),
      { offset, limit }
    )
  }
}

export function videoBriefTool(tool, store) {
  tool(
    'video_brief',
    'Save or read a scoped transcript brief for design and QA. On save provide either a timeline or a transcript JSON path, approved claims, corrections and protected ranges with short verbatim evidence. On read filter by kind or search and paginate. Optional includeQuotes returns approved quotes. Protected ranges return timestamps only. Reuse across timeline revisions that share the same transcript.',
    {
      projectId: z.string().min(1).max(128),
      brief: timelineName,
      timeline: timelineName.optional(),
      revision: timelineRevision.optional(),
      transcript: videoPath.optional(),
      change: changeShape.optional(),
      kind: kinds.optional(),
      search: z.string().trim().min(1).max(180).optional(),
      includeQuotes: z.boolean().optional(),
      offset: z.number().int().nonnegative().optional(),
      limit: z.number().int().min(1).max(30).optional()
    },
    ({ projectId, ...args }) => briefTool(store.projectFolder(projectId), args)
  )
}
