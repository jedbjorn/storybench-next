import { z } from 'zod'
import { check } from './storage-files.js'
import {
  loadVideoSignal,
  measureCut,
  probeVideoSource,
  queryVideoAudio,
  suggestVideoCut,
  wordAtCut
} from './video-audio.js'
import {
  assertVideoInput,
  captureVideoInput,
  readVideoJSON,
  videoPage,
  videoPath
} from './video-input.js'
import {
  createVideoTimeline,
  editVideoTimeline,
  loadVideoTimeline,
  planTimings,
  timelineCreate,
  timelineEdit,
  timelineName,
  timelineRevision,
  videoTime,
  videoTimelineDiff
} from './video-timeline.js'
import { loadVideoTranscript, queryVideoTranscript } from './video-transcript.js'

const projectId = z.string().min(1).max(128)
const page = {
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(50).optional()
}
const timeline = { timeline: timelineName, revision: timelineRevision.optional() }
const range = { start: videoTime.optional(), end: videoTime.optional() }
const evidence = {
  thresholdDb: z.number().min(-80).max(-15).optional(),
  minSilence: z.number().min(0.06).max(2).optional(),
  radius: z.number().min(0.05).max(3).optional()
}
const change = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('create'), ...timelineCreate }),
  z.strictObject({ op: z.literal('edit'), ...timelineEdit })
])
const roundTime = (time) => Math.round(time * 1000) / 1000

function timelineSummary({
  timeline,
  revision,
  createdAt,
  source,
  sources,
  audio,
  transcript,
  segments
}) {
  return {
    timeline,
    revision,
    createdAt,
    source: source.path,
    ...(sources && { sources: sources.map(({ path }) => path) }),
    ...(audio && { audio: audio.path }),
    ...(transcript && { transcript: transcript.path }),
    duration: roundTime(
      segments.reduce((total, { src, duration }) => total + (duration ?? src[1] - src[0]), 0)
    ),
    pictureInserts: segments.filter((row) => !row.src).length,
    segmentCount: segments.length
  }
}

function readTimeline(folder, args) {
  if (!args.timeline) {
    check(args.revision === undefined, 'Choose a timeline for the revision.')
    return null
  }
  return loadVideoTimeline(folder, args.timeline, args.revision)
}

function timelineTool(folder, { timeline, revision, compareRevision, segmentIds, change, ...page }) {
  let version
  if (change) {
    check(
      revision === undefined && compareRevision === undefined,
      'Use baseRevision inside change for timeline edits.'
    )
    const { op, ...input } = change
    version =
      op === 'create'
        ? createVideoTimeline(folder, timeline, input)
        : editVideoTimeline(folder, timeline, input)
    if (op === 'edit') compareRevision = input.baseRevision
  } else {
    version = loadVideoTimeline(folder, timeline, revision)
  }
  const summary = timelineSummary(version)
  if (compareRevision !== undefined) {
    const before =
      compareRevision === version.revision
        ? version
        : loadVideoTimeline(folder, timeline, compareRevision)
    const { changes, ...diff } = videoTimelineDiff(before, version)
    return {
      ...summary,
      ...diff,
      ...videoPage(segmentIds ? changes.filter(({ id }) => segmentIds.includes(id)) : changes, page)
    }
  }
  return {
    ...summary,
    ...videoPage(
      segmentIds ? version.segments.filter(({ id }) => segmentIds.includes(id)) : version.segments,
      page
    )
  }
}

export async function validateVideoTimeline(
  folder,
  version,
  { thresholdDb = -42, radius, minSilence, ...page } = {}
) {
  // Validate all explicit references before launching either process.
  const sources = version.sources ?? [version.source]
  const inputs = [...sources, version.audio, version.transcript].filter(Boolean)
  for (const input of inputs) assertVideoInput(folder, input)
  const mediaBySource = []
  for (const source of sources) mediaBySource.push(await probeVideoSource(folder, source))
  const analysisPath = version.sources
    ? null
    : (version.audio ?? (mediaBySource[0].hasAudio ? version.source : null))
  const transcript = version.transcript ? loadVideoTranscript(folder, version.transcript) : null
  const { signal, reused } = analysisPath ? await loadVideoSignal(folder, analysisPath) : {}
  const audioRequired = !!(analysisPath || transcript)
  for (const input of inputs) assertVideoInput(folder, input)
  const counts = {
    outsideSource: 0,
    insideWord: 0,
    activeAudio: 0,
    audioUnavailable: 0,
    quiet: 0,
    continuous: 0,
    endpoint: 0
  }
  const issues = []
  const rows = version.segments
  for (let index = 0; index < rows.length; index++) {
    const { id, src, sourceIndex } = rows[index]
    if (!src) continue
    const media = mediaBySource[sourceIndex ?? 0]
    const before = rows[index - 1],
      after = rows[index + 1]
    const adjacent = [
      before?.sourceIndex === sourceIndex ? before?.src?.[1] : undefined,
      after?.sourceIndex === sourceIndex ? after?.src?.[0] : undefined
    ]
    for (const [side, time] of src.entries()) {
      const base = {
        id,
        boundary: side === 0 ? 'start' : 'end',
        time,
        ...(sourceIndex !== undefined && { sourceIndex })
      }
      if (time > media.duration + 0.000001) {
        counts.outsideSource++
        issues.push({ ...base, code: 'outsideSource' })
        continue
      }
      if (time === adjacent[side]) {
        counts.continuous++
        continue
      }
      if (time === 0 || Math.abs(time - media.duration) < 0.001) {
        counts.endpoint++
        continue
      }
      if (!audioRequired) continue
      const word = wordAtCut(transcript, time)
      const energy = measureCut(signal, time)
      let code
      if (word) code = 'insideWord'
      else if (!energy) code = 'audioUnavailable'
      else if (energy.rmsDb > thresholdDb || energy.peakDb > thresholdDb + 9) code = 'activeAudio'
      else code = 'quiet'
      counts[code]++
      if (code === 'quiet' || (code === 'audioUnavailable' && !signal)) continue
      const suggestion = suggestVideoCut(signal, transcript, time, { thresholdDb, radius, minSilence })
      const valid =
        suggestion &&
        suggestion.time <= media.duration &&
        (side === 0 ? suggestion.time < src[1] : suggestion.time > src[0])
      issues.push({
        ...base,
        code,
        ...(word && { word }),
        ...(energy && { energy }),
        ...(valid && { suggested: suggestion })
      })
    }
  }
  issues.sort((a, b) => Number(b.code === 'outsideSource') - Number(a.code === 'outsideSource'))
  return {
    ...timelineSummary(version),
    sourceDuration: roundTime(mediaBySource[0].duration),
    ...(version.sources && { sourceDurations: mediaBySource.map((media) => roundTime(media.duration)) }),
    audioRequired,
    audioAnalysis: signal
      ? { path: analysisPath.path, duration: roundTime(signal.duration), reused, thresholdDb }
      : null,
    transcriptWords: transcript?.words ?? null,
    boundsValid: counts.outsideSource === 0,
    boundaries: counts,
    ...videoPage(issues, page)
  }
}

export function videoTools(tool, store) {
  const scoped =
    (handler) =>
    ({ projectId, ...args }) =>
      handler(store.projectFolder(projectId), args)

  tool(
    'video_timeline',
    'Read, compare or edit a local video timeline by revision and stable segment IDs. Create from a plan JSON array or inline segments. Each segment has src [start,end] or duration for a silent picture insert, in seconds. For muted visual edits use sources instead of source, and include a zero-based sourceIndex per timed segment. Inputs are project-relative.',
    {
      projectId,
      ...timeline,
      compareRevision: timelineRevision.optional(),
      segmentIds: z.array(z.string().max(100)).min(1).max(50).optional(),
      change: change.optional(),
      ...page
    },
    scoped(timelineTool)
  )

  tool(
    'video_transcript',
    'Find short transcript passages, individual words, or a spoken phrase with source timestamps. Use either a project-relative transcript JSON file or the input bound to a video timeline revision. Narrow start/end or search and paginate.',
    {
      projectId,
      timeline: timelineName.optional(),
      revision: timelineRevision.optional(),
      transcript: videoPath.optional(),
      plan: videoPath.optional().describe('Prior plan JSON array for a compact list of edit ranges.'),
      ...range,
      ...page,
      view: z.enum(['segments', 'words']).optional(),
      search: z.string().trim().min(1).max(180).optional()
    },
    scoped((folder, args) => {
      check(!!args.timeline !== !!args.transcript, 'Choose a timeline or a transcript path.')
      const version = readTimeline(folder, args)
      const input = version ? version.transcript : captureVideoInput(folder, args.transcript, 'json')
      check(input, 'This timeline has no transcript inputs.')
      const response = queryVideoTranscript(folder, input, args)
      if (args.plan) {
        const plan = readVideoJSON(
          folder,
          captureVideoInput(folder, args.plan, 'json'),
          16 * 1024 * 1024
        )
        const ranges = planTimings.parse(plan)
        response.priorRanges = videoPage(
          ranges.map((row) => row.src ?? { duration: row.duration }),
          args
        )
      }
      return response
    }),
    true
  )

  tool(
    'video_audio_analysis',
    'Measure actual local audio levels and quiet intervals. Choose a timeline with synchronized audio or a project-relative audio path. Use targets to evaluate nearby cut suggestions, and narrow start/end for summaries. Results are evidence for review and reusable across revisions.',
    {
      projectId,
      timeline: timelineName.optional(),
      revision: timelineRevision.optional(),
      audio: videoPath.optional(),
      transcript: videoPath.optional(),
      ...range,
      ...page,
      ...evidence,
      targets: z.array(videoTime).max(24).optional()
    },
    scoped(async (folder, args) => {
      check(!!args.timeline !== !!args.audio, 'Choose a timeline or an audio path.')
      check(!args.timeline || !args.transcript, 'Use the transcript bound to this timeline revision.')
      const version = readTimeline(folder, args)
      check(!version?.sources, 'This visual-only timeline has no audio analysis.')
      const input = version
        ? (version.audio ?? version.source)
        : captureVideoInput(folder, args.audio, 'audio')
      const words = version
        ? version.transcript
        : args.transcript && captureVideoInput(folder, args.transcript, 'json')
      const transcript = words ? loadVideoTranscript(folder, words) : null
      const { signal, reused } = await loadVideoSignal(folder, input)
      if (words) assertVideoInput(folder, words)
      return { path: input.path, reused, ...queryVideoAudio(signal, transcript, args) }
    })
  )

  tool(
    'video_validate_timeline',
    'Check one timeline revision against local source duration, word timings and audio energy. Reports cuts that merit inspection and nearby quiet suggestions. Review issues and apply deliberate changes with video_timeline before rendering.',
    { projectId, ...timeline, ...evidence, ...page },
    scoped((folder, { timeline, revision, ...options }) =>
      validateVideoTimeline(folder, loadVideoTimeline(folder, timeline, revision), options)
    )
  )
}
