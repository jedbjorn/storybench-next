import { checkBriefCuts } from './video-exclusions.js'
import { basename } from 'node:path'
import { z } from 'zod'
import { check, checkedPath } from './storage-files.js'
import { captureVideoInput, videoPath } from './video-input.js'
import {
  createVideoTimeline,
  sourceIndex,
  sourcePaths,
  timelineName,
  videoRange
} from './video-timeline.js'
import { validateVideoTimeline } from './video-tools.js'
import { renderOptions, renderVideo } from './video-render.js'
import { loadVideoSignal, queryVideoAudio } from './video-audio.js'

// Compose the same primitives as the advanced tools. No second edit format,
// automatic trimming, implied overlays, or automatic retirement of earlier cuts.
export function roughCutTool(tool, store) {
  const dimension = z.number().int().min(2).max(8192).multipleOf(2)
  tool(
    'video_rough_cut',
    'Start a rough cut from a privacy-safe source with ordered ranges in seconds. For muted visual cuts use sources and shots with sourceIndex and src instead. Supply a fresh lowercase name and canvas. Saves the editable timeline, checks the cuts, verifies playback and registers the draft. Use render_video for masks or reframing.',
    {
      projectId: z.string().min(1),
      name: timelineName,
      source: videoPath.optional(),
      sources: sourcePaths.optional(),
      transcript: videoPath.optional(),
      brief: timelineName.optional(),
      ranges: z.array(videoRange).min(1).max(500).optional(),
      shots: z
        .array(z.strictObject({ sourceIndex, src: videoRange }))
        .min(1)
        .max(500)
        .optional(),
      width: dimension,
      height: dimension,
      fps: z
        .number()
        .int()
        .min(1)
        .max(60)
        .refine((rate) => 48000 % rate === 0)
    },
    async (
      { projectId, name, source, sources, transcript, brief, ranges, shots, width, height, fps },
      extra
    ) => {
      const folder = store.projectFolder(projectId)
      check(
        sources ? shots && !source && !ranges && !transcript && !brief : source && ranges && !shots,
        'Use source and ranges, or visual-only sources and shots without a transcript or brief.'
      )
      if (brief) check(transcript, 'Supply the transcript for the selected brief.')
      const segments = (shots ?? ranges.map((src) => ({ src }))).map((shot, i) => ({
        ...shot,
        id: 's' + (i + 1)
      }))
      if (brief)
        checkBriefCuts(folder, brief, {
          transcript: captureVideoInput(folder, transcript, 'json'),
          segments
        })
      const version = createVideoTimeline(folder, name, {
        source,
        sources,
        transcript,
        segments
      })
      checkBriefCuts(folder, brief, version)
      const options = renderOptions(extra)
      const validation = await validateVideoTimeline(folder, version, { limit: 8 })
      if (validation.total || (validation.audioRequired && !validation.audioAnalysis)) {
        return {
          rendered: false,
          validation,
          instruction:
            'Saved the timeline. Inspect flagged cuts and audio, edit by ID with video_timeline and use render_video after review.'
        }
      }
      const result = await renderVideo(
        folder,
        { timeline: name, revision: version.revision, name, width, height, fps, brief },
        options
      )
      return registerCut(store, projectId, folder, result, version, validation, options)
    }
  )
}

export async function registerCut(store, projectId, folder, result, version, validation, options) {
  const draft = captureVideoInput(folder, result.path, 'source')
  const { signal } = await loadVideoSignal(folder, draft)
  const { peakDb, items, total } = queryVideoAudio(signal, null, { minSilence: 0.6, limit: 5 })
  options.signal?.throwIfAborted()
  check(folder === store.projectFolder(projectId), 'Production moved before registration.', 409)
  const file = await store.addFile(
    projectId,
    { name: basename(result.path), kind: 'draft', mode: 'video' },
    checkedPath(folder, result.path),
    'agent'
  )
  return {
    rendered: true,
    registered: true,
    fileId: file.id,
    path: result.path,
    timeline: version.timeline,
    reuse: result.reuse,
    revision: version.revision,
    boundaries: validation.boundaries,
    transcriptWords: validation.transcriptWords,
    media: result.media,
    decoded: true,
    peakDb,
    pausesOver600ms: { total, items },
    manifest: result.manifest,
    proofs: result.proofs,
    review:
      'Check the draft for pacing, privacy and framing. Playback checks cover decoding, timing and levels.'
  }
}
