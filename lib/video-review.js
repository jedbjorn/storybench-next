import { compareOutput, focusFrames, joinEvidence, levelComparison } from './video-comparison.js'
import { z } from 'zod'
import { assertArcInputs } from './arc-store.js'
import { check } from './storage-files.js'
import { captureFrame, sourceThumbnail } from './review-frame.js'
import { assertVideoInput, captureVideoInput, videoPage } from './video-input.js'
import { videoBase, projectPage, renderName } from './video-revision.js'
import { readBriefForTimeline } from './video-brief.js'
import { checkBriefCuts } from './video-exclusions.js'
import { verifyVideoRender, renderOptions } from './video-render.js'
import { loadVideoSignal, queryVideoAudio } from './video-audio.js'
import { videoTime } from './video-timeline.js'
import { reviewReceipt } from './worker-tools.js'

function coverage(entries, rows, manifest) {
  const muted = new Set(manifest.cuts.filter((c) => c.mute).map((c) => c.id))
  return entries
    .filter((entry) => entry.text)
    .map(({ kind, text, cite }) => {
      const clips = rows.filter(
        (row) =>
          row.src &&
          !muted.has(row.id) &&
          manifest.audio !== 'silence' &&
          cite.some(({ start, end }) => row.src[0] <= start && row.src[1] >= end)
      )
      return { kind, text, coveredBy: clips.slice(0, 4).map((row) => row.id) }
    })
}

// Return actual output frames as MCP images. A textual path alone is easy to
// mistake for visual evidence. Word coverage is still an inference from cuts.
export function videoReviewTool(server, store, bound, { name: lockedName, draft, loadEvidence } = {}) {
  server.registerTool(
    'video_review',
    {
      description:
        'Verify a registered MP4, decode up to three real output frames, check levels and compare the selected source ranges to its brief. Default samples target changes. Includes verified exclusions, per-cut source versus output RMS, output join levels and differences from the prior render. Request times in output seconds. Inspect the returned images.',
      inputSchema: z.strictObject({
        ...projectPage,
        name: lockedName ? z.literal(lockedName) : renderName,
        times: z.array(videoTime).min(1).max(3).optional()
      }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ projectId, name, times, ...page }, extra) => {
      check(!bound || projectId === bound, 'This chat is bound to one production.')
      const folder = store.projectFolder(projectId)
      const draftPath = 'Drafts/Video/' + name + '.mp4'
      if (draft) {
        check(draft.path === draftPath, 'Choose the assigned draft.')
        assertVideoInput(folder, draft)
      }
      const evidence = loadEvidence && (await loadEvidence())
      if (loadEvidence) {
        check(
          evidence?.inputs?.from === name &&
            evidence.draft?.path === draftPath &&
            evidence.render &&
            (!draft || draft.fingerprint === evidence.draft.fingerprint),
          'The review does not match the assigned draft.',
          409
        )
        assertArcInputs(folder, evidence)
      }
      const current = await videoBase(folder, name)
      const { manifest, rows, version } = current
      const { brief, fps } = manifest.settings
      const file = (await store.get(projectId)).files.find(
        (row) => row.kind === 'draft' && row.mode === 'video' && row.path === draftPath && row.managed
      )
      check(file, 'Register this video draft before review. Verify it again if the video changed.')
      const input = draft ?? evidence?.draft ?? captureVideoInput(folder, file.path, 'source')
      assertVideoInput(folder, input)
      const briefRevision = checkBriefCuts(folder, brief, version)
      const verified = await verifyVideoRender(folder, { name }, renderOptions(extra))
      check(verified.sha256 === manifest.sha256, 'Draft changed during verification.', 409)
      const { signal } = await loadVideoSignal(folder, input)
      const { peakDb, items, total } = queryVideoAudio(signal, null, { minSilence: 0.6, limit: 4 })
      const comparison = await compareOutput(folder, current)
      const selected = times
        ? [...new Set(times.map((time) => Math.floor(time * fps + 1e-8)))]
        : focusFrames(manifest, comparison)
      const images = [],
        samples = []
      for (const frame of selected) {
        extra.signal?.throwIfAborted()
        assertVideoInput(folder, input)
        const index = manifest.cuts.findIndex((c) => c.frames[0] <= frame && c.frames[1] > frame)
        check(index >= 0, 'Time outside draft.')
        const { id, output, src, sourceIndex } = rows[index]
        const png = await captureFrame(store, projectId, file, {
          time: Math.max(0, (frame - 0.5) / fps)
        })
        images.push({ type: 'image', mimeType: 'image/png', data: png.toString('base64') })
        samples.push({ id, output, src, sourceIndex, time: frame / fps })
      }
      const levels = await levelComparison(folder, current, signal)
      const entries = brief ? readBriefForTimeline(folder, brief, version).entries : []
      const claims = coverage(entries, rows, manifest)
      const exclusions = entries.reduce(
        (total, row) =>
          total +
          (['avoid', 'private'].includes(row.kind) ? row.cite.length : (row.supersedes?.length ?? 0)),
        0
      )
      check(
        checkBriefCuts(folder, brief, version) === briefRevision,
        'Brief changed during review.',
        409
      )
      assertVideoInput(folder, input)
      const report = {
        name,
        sha256: verified.sha256,
        media: verified.media,
        reuse: manifest.reuse,
        samples,
        ...(version.sources && { sources: version.sources.map((s) => s.path) }),
        comparison,
        ...(!comparison || comparison.unavailable
          ? {
              sequence: videoPage(
                rows.map(({ id, src, sourceIndex, duration, output }) => ({
                  id,
                  src,
                  sourceIndex,
                  duration,
                  output
                })),
                { limit: 12 }
              )
            }
          : {}),
        joins: joinEvidence(signal, rows, comparison),
        ...(brief && { exclusionWindowsChecked: exclusions, exclusionConflicts: 0 }),
        audio: {
          peakDb,
          levels,
          pausesOver600ms: { total, items }
        },
        brief,
        briefRevision,
        ...(brief && {
          renderedBriefRevision: manifest.briefRevision,
          briefChangedSinceRender: manifest.briefRevision !== briefRevision,
          claims: videoPage(claims, page),
          uncitedInCut: claims.filter((c) => !c.coveredBy.length).length
        }),
        limits:
          'Coverage is inferred from cited source intervals. Sampled frames, decoding and levels do not establish spoken meaning, full privacy or creative approval.'
      }
      await reviewReceipt(store.root, projectId, name, verified.sha256, selected)
      check(folder === store.projectFolder(projectId), 'The production has moved.', 409)
      assertVideoInput(folder, input)
      if (evidence) assertArcInputs(folder, evidence)
      return { content: [{ type: 'text', text: JSON.stringify(report) }, ...images] }
    }
  )
}

// A one-shot look at new, cleared footage. The worker cannot choose arbitrary
// files or timestamps. Never sample the raw source of a masked revision.
export function videoGlanceTool(server, store, bound, { source, transcript, brief }) {
  let sampled = false
  server.registerTool(
    'video_glance',
    {
      description:
        'After saving the brief, sample up to three small source images at public citations once for story options.',
      inputSchema: z.strictObject({ projectId: z.string().min(1) }),
      annotations: { readOnlyHint: true, openWorldHint: false }
    },
    async ({ projectId }, extra) => {
      check(projectId === bound, 'This chat is bound to one production.')
      check(!sampled, 'Use the existing preview.')
      const folder = store.projectFolder(projectId)
      const read = () => readBriefForTimeline(folder, brief, { source, transcript })
      const saved = read()
      check(!saved.stale, 'The brief is stale.')
      const times = [
        ...new Set(
          saved.entries
            .filter((e) => e.text)
            .flatMap((e) => e.cite.map(({ start, end }) => (start + end) / 2))
        )
      ].sort((a, b) => a - b)
      const samples =
        times.length <= 3 ? times : [times[0], times[Math.floor(times.length / 2)], times.at(-1)]
      const images = []
      sampled = true
      for (const time of samples) {
        extra.signal?.throwIfAborted()
        const png = await sourceThumbnail(assertVideoInput(folder, source), time)
        images.push({ type: 'image', mimeType: 'image/png', data: png.toString('base64') })
      }
      assertVideoInput(folder, source)
      const after = read()
      check(
        !after.stale && after.briefRevision === saved.briefRevision,
        'Brief changed during preview.',
        409
      )
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              samples,
              limits:
                'Source timestamps requested in seconds. These previews cannot establish full coverage or privacy.'
            })
          },
          ...images
        ]
      }
    }
  )
}
