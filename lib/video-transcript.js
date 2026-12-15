import { z } from 'zod'
import { check } from './storage-files.js'
import { assertVideoInput, readVideoJSON, videoPage } from './video-input.js'
import { videoTime } from './video-timeline.js'

const word = z
  .object({
    start: videoTime,
    end: videoTime,
    word: z.string().max(512),
    p: z.number().min(0).max(1).optional()
  })
  .refine(({ start, end }) => end >= start)
const spokenSegment = z
  .object({
    start: videoTime,
    end: videoTime,
    text: z.string().max(6000),
    words: z.array(word).max(2000).optional()
  })
  .refine(({ start, end }) => end >= start)
const transcriptShape = z.union([
  z.object({ duration: videoTime.optional(), segments: z.array(spokenSegment).max(40000) }),
  z
    .array(spokenSegment)
    .max(40000)
    .transform((segments) => ({ segments }))
])
const transcripts = new Map()

function timed(rows) {
  rows.sort((a, b) => a.start - b.start)
  let maxEnd = 0
  const ends = rows.map(({ end }) => (maxEnd = Math.max(maxEnd, end)))
  return (start, end) => {
    let low = 0
    let high = rows.length
    while (low < high) {
      const middle = Math.floor((low + high) / 2)
      if (ends[middle] < start) low = middle + 1
      else high = middle
    }
    const result = []
    for (let i = low; i < rows.length && rows[i].start <= end; i++) {
      if (rows[i].end >= start) result.push(rows[i])
    }
    return result
  }
}

function tokens(text) {
  return (
    text
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
  )
}

export function loadVideoTranscript(folder, input) {
  const file = assertVideoInput(folder, input)
  const cached = transcripts.get(file)
  if (cached?.fingerprint === input.fingerprint) return cached.transcript
  const validated = transcriptShape.safeParse(readVideoJSON(folder, input, 32 * 1024 * 1024))
  check(
    validated.success,
    'Invalid transcript. Expected segments with start, end, text and optional timed words.'
  )
  const segments = []
  const words = []
  let duration = validated.data.duration ?? 0
  for (const [segmentIndex, row] of validated.data.segments.entries()) {
    segments.push({ segmentIndex, start: row.start, end: row.end, text: row.text })
    duration = Math.max(duration, row.end)
    for (const entry of row.words ?? []) {
      if (!entry.word.trim()) continue
      words.push({ ...entry, segmentIndex })
      duration = Math.max(duration, entry.end)
    }
  }
  const segmentRange = timed(segments)
  const wordRange = timed(words)
  const transcript = { duration, words: words.length, segmentRange, wordRange }
  transcripts.delete(file)
  if (transcripts.size >= 4) transcripts.delete(transcripts.keys().next().value)
  transcripts.set(file, { fingerprint: input.fingerprint, transcript })
  return transcript
}

function phraseMatches(transcript, start, end, phrase) {
  const query = tokens(phrase)
  check(query.length, 'Search with one or more spoken words.')
  if (!transcript.words) {
    const needle = ' ' + query.join(' ') + ' '
    return transcript
      .segmentRange(start, end)
      .filter(({ text }) => (' ' + tokens(text).join(' ') + ' ').includes(needle))
  }
  const rows = transcript.wordRange(start, end)
  const stream = rows.flatMap((row, index) => tokens(row.word).map((token) => ({ index, token })))
  const matches = []
  for (let i = 0; i + query.length <= stream.length; i++) {
    if (!query.every((token, offset) => stream[i + offset].token === token)) continue
    const match = rows.slice(stream[i].index, stream[i + query.length - 1].index + 1)
    matches.push({
      start: match[0].start,
      end: Math.max(...match.map(({ end }) => end)),
      text: match.map(({ word }) => word.trim()).join(' ')
    })
  }
  return matches
}

export function queryVideoTranscript(
  folder,
  input,
  { start = 0, end, view = 'segments', search, ...page } = {}
) {
  const transcript = loadVideoTranscript(folder, input)
  const stop = end ?? transcript.duration
  check(stop >= start, 'The query end is before the start.')
  const rows =
    search === undefined
      ? view === 'words'
        ? transcript.wordRange(start, stop)
        : transcript.segmentRange(start, stop)
      : phraseMatches(transcript, start, stop, search)
  return {
    path: input.path,
    duration: transcript.duration,
    wordCount: transcript.words,
    view: search === undefined ? view : 'matches',
    ...videoPage(rows, page)
  }
}
