import { z } from 'zod'
import { isDeepStrictEqual } from 'node:util'
import { check } from './storage-files.js'
import { checkSuccessor, draftFormat, releaseInfo } from './storage-deliverables.js'
import { assertVideoInput, captureVideoInput, videoPage, videoPath } from './video-input.js'
import {
  applyTimelineEdits,
  editVideoTimeline,
  loadVideoTimeline,
  timelineName,
  timelineRevision,
  videoTime,
  videoTimelineDiff
} from './video-timeline.js'
import { checkBriefCuts } from './video-exclusions.js'
import {
  readVideoRenderManifest,
  renderOptions,
  renderVideo,
  requireFreshRender,
  validateRenderSettings,
  verifyRenderMovie
} from './video-render.js'
import { validateVideoTimeline } from './video-tools.js'
import { registerCut } from './video-rough-cut.js'

export const renderName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/)
const segmentId = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/)
const patch = z.strictObject({
  id: segmentId,
  src: z.array(videoTime).length(2).optional(),
  duration: videoTime.positive().optional(),
  remove: z.literal(true).optional(),
  after: segmentId.nullable().optional(),
  picture: videoPath.optional(),
  mute: z.boolean().optional()
})

export const revisionFocus = {
  segmentIds: z.array(segmentId).min(1).max(50).optional(),
  start: videoTime.optional(),
  end: videoTime.optional()
}
export const projectPage = {
  projectId: z.string().min(1).max(128),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(50).optional()
}

// Use actual output frame boundaries. Source times may run backwards,
// repeat, or be absent altogether for a picture insert.
export function outputMap(version, fps) {
  let seconds = 0,
    frame = 0
  return version.segments.map((row, index) => {
    const start = frame
    seconds += row.duration ?? row.src[1] - row.src[0]
    frame = Math.round(seconds * fps)
    return { ...row, index, output: [start / fps, frame / fps] }
  })
}
export function focusRows(rows, { segmentIds, start, end }) {
  check(end === undefined || (start !== undefined && end > start), 'Use an output start before end.')
  check(!segmentIds || start === undefined, 'Choose output time or segment IDs.')
  if (segmentIds) {
    const ids = new Set(segmentIds)
    const selected = rows.filter((row) => ids.has(row.id))
    check(selected.length === ids.size, 'Unknown segment in this render.')
    return selected
  }
  if (start === undefined) return rows
  const selected = rows.filter(
    ({ output: [a, b] }) => b > start && (end === undefined ? a <= start : a < end)
  )
  check(selected.length, 'Time outside the rendered draft.')
  return selected
}

export async function videoBase(folder, from) {
  const manifest = await readVideoRenderManifest(folder, { name: from })
  const { timeline, revision, fps } = manifest.settings
  const version = loadVideoTimeline(folder, timeline, revision)
  const rows = outputMap(version, fps)
  check(
    Math.round(rows.at(-1).output[1] * fps) === manifest.frames,
    'Render timing does not match the saved timeline.'
  )
  return { version, rows, manifest }
}

function renderDraft(project, name) {
  return project.files.find(
    (f) => f.mode === 'video' && f.kind === 'draft' && f.path === 'Drafts/Video/' + name + '.mp4'
  )
}

// A staged release can stand in for its retired review draft until it is replaced.
export function revisionDraft(project, name) {
  const file = renderDraft(project, name)
  if (!file?.managed || file.missing) return
  if (
    !file.retired ||
    project.files.some((f) => f.sourceId === file.id && releaseInfo(f)?.releaseState === 'staged')
  )
    return file
}

export async function captureReplacement(folder, file, manifest, format, signal) {
  const from = manifest.settings.name
  const movie = await verifyRenderMovie(folder, from, manifest.sha256, signal)
  return { id: file.id, format, from, movie }
}

export function linkRevision(store, folder, project, previous, next, output, signal) {
  const source = revisionDraft(project, previous.from)
  check(
    source?.id === previous.id && draftFormat(project, source) === previous.format,
    'The prior draft changed or is no longer current.',
    409
  )
  const format = previous.format ?? previous.storyFormat
  check(
    next?.managed &&
      next.path === output.path &&
      !next.retired &&
      !next.missing &&
      (!next.format || next.format === format),
    'The new draft changed or has a different format.',
    409
  )
  assertVideoInput(folder, previous.movie)
  assertVideoInput(folder, output)
  const patch = { previousId: source.id }
  if (!previous.format && previous.storyFormat && !next.format) patch.format = previous.storyFormat
  signal?.throwIfAborted()
  return store.deliverable(project.id, next.id, patch, 'agent', project.revision)
}

export function inspectRevision(base, args, project) {
  const {
    rows,
    version,
    manifest: { settings }
  } = base
  const selected = focusRows(rows, args)
  const layouts = new Map(settings.layouts.map(({ segment, ...layout }) => [segment, layout]))
  const draft = renderDraft(project, settings.name)
  const notes =
    draft && !draft.retired
      ? project.notes.filter((n) => n.fileId === draft.id && !n.resolved && !n.addressed)
      : []
  const items = selected.map((row) => {
    const {
      index,
      output: [start, end]
    } = row
    const feedback = notes
      .filter(
        (n) =>
          !n.fromFileId &&
          n.time != null &&
          n.time < end &&
          (n.end > n.time ? n.end > start : n.time >= start)
      )
      .map((n) => n.id)
    return {
      ...row,
      layout: layouts.get(row.id),
      previous: rows[index - 1]?.id,
      next: rows[index + 1]?.id,
      ...(feedback.length && { feedback })
    }
  })
  return {
    from: settings.name,
    timeline: version.timeline,
    revision: version.revision,
    brief: settings.brief,
    transcript: version.transcript?.path,
    source: version.source.path,
    ...(version.sources && { sources: version.sources.map(({ path }) => path) }),
    canvas: [settings.width, settings.height, settings.fps],
    fileId: draft?.id,
    openNotes: notes.length,
    segments: rows.length,
    ...videoPage(items, args)
  }
}

function changesFor(patches, folder) {
  const edits = [],
    layouts = [],
    seen = new Set()
  for (const entry of patches) {
    const { id, src, duration, remove, after, picture, mute } = entry
    check(!seen.has(id), 'Combine changes to the same segment.')
    seen.add(id)
    check(Object.keys(entry).length > 1, 'Supply a change for ' + id)
    if (remove) {
      check(Object.keys(entry).length === 2, 'A removal cannot include edits.')
      edits.push({ op: 'remove', id })
      continue
    }
    check(!src || !duration, 'Choose a source range or insert duration.')
    if (src || duration) edits.push({ op: 'update', id, patch: src ? { src } : { duration } })
    if (after !== undefined) edits.push({ op: 'move', id, after })
    if (picture) captureVideoInput(folder, picture, 'picture')
    if (picture || mute !== undefined)
      layouts.push({ segment: id, ...(picture && { picture }), ...(mute !== undefined && { mute }) })
  }
  return { edits, layouts }
}

// A changed join affects both sides. A shift in absolute output time alone
// does not require the editor to revisit every downstream scene.
export function affectedSegments(before, after, layoutIds = []) {
  const old = new Map(
    before.segments.map((row, i) => [
      row.id,
      { row, prev: before.segments[i - 1]?.id, next: before.segments[i + 1]?.id }
    ])
  )
  const changed = new Set(layoutIds)
  const joins = new Set()
  for (const [i, row] of after.segments.entries()) {
    const original = old.get(row.id)
    if (!isDeepStrictEqual(original?.row, row)) changed.add(row.id)
    if (original?.prev !== after.segments[i - 1]?.id || original?.next !== after.segments[i + 1]?.id)
      joins.add(row.id)
  }
  for (const [i, row] of after.segments.entries()) {
    if (changed.has(row.id)) {
      if (i) joins.add(after.segments[i - 1].id)
      if (after.segments[i + 1]) joins.add(after.segments[i + 1].id)
    }
  }
  return [...new Set([...changed, ...joins])]
}

export async function reviseVideo(store, args, extra, stage) {
  const { projectId, from, name, revision, patches = [] } = args
  const folder = store.projectFolder(projectId)
  const base = await videoBase(folder, from)
  const before = base.version
  const settings = base.manifest.settings
  if (!name) {
    check(!patches.length && !revision, 'Choose a fresh name to render changes.')
    return inspectRevision(base, args, await store.get(projectId))
  }
  check(
    !args.segmentIds && args.start === undefined && args.end === undefined,
    'Select segments by patch ID when writing.'
  )
  requireFreshRender(folder, name)
  const current = loadVideoTimeline(folder, before.timeline)
  check(
    current.revision === (revision ?? before.revision) && current.revision >= before.revision,
    'Timeline changed. Inspect the current revision, then pass its revision explicitly to resume.',
    409
  )
  const { edits, layouts } = changesFor(patches, folder)
  const input = { baseRevision: current.revision, edits }
  const next = applyTimelineEdits(folder, current, input)
  check(
    isDeepStrictEqual(next.source, before.source) &&
      isDeepStrictEqual(next.sources, before.sources) &&
      isDeepStrictEqual(next.audio, before.audio) &&
      isDeepStrictEqual(next.transcript, before.transcript),
    'Inputs changed. Review the new bindings and use render_video explicitly.'
  )
  const affected = affectedSegments(
    before,
    next,
    layouts.map((l) => l.segment)
  )
  check(affected.length, 'No changes to render.')
  const output = outputMap(next, settings.fps)
  const mids = new Map(output.map((row) => [row.id, (row.output[0] + row.output[1]) / 2]))
  check(
    affected.every((id) => mids.has(id)),
    'Unknown layout segment.'
  )
  const brief = args.brief ?? settings.brief
  check(!settings.brief || brief === settings.brief, 'Use the brief bound to this draft.')
  const briefRevision = checkBriefCuts(folder, brief, next)
  const options = renderOptions(extra)
  const validation = await validateVideoTimeline(folder, next, { limit: 8 })
  if (validation.total || (validation.audioRequired && !validation.audioAnalysis))
    return {
      rendered: false,
      validation,
      instruction:
        'The proposal was not applied. Inspect flagged joins and revise. Use video_timeline and render_video for deliberate exceptions.'
    }
  // A saved timeline can still render when the original review movie is gone.
  let previous
  if (stage !== 'bulk') {
    const project = await store.get(projectId)
    const file = revisionDraft(project, from)
    if (file) {
      checkSuccessor(project, file)
      const format = draftFormat(project, file)
      previous = await captureReplacement(folder, file, base.manifest, format, options.signal).catch(
        () => null
      )
    }
  }
  options.signal?.throwIfAborted()
  check(
    checkBriefCuts(folder, brief, next) === briefRevision,
    'Brief changed. Read the new guidance.',
    409
  )
  const request = {
    timeline: next.timeline,
    revision: next.revision,
    name,
    inheritFrom: from,
    brief,
    layouts,
    proofTimes: affected.slice(0, 12).map((id) => mids.get(id))
  }
  validateRenderSettings(folder, next, request)
  const version = editVideoTimeline(folder, before.timeline, input)
  let result
  try {
    result = await renderVideo(folder, request, options)
  } catch (error) {
    throw Error(
      'Timeline revision ' +
        version.revision +
        ' saved. Retry with that revision. Reapply picture and mute overrides only. ' +
        error.message
    )
  }
  const registered = await registerCut(store, projectId, folder, result, version, validation, options)
  // Delegated edits must pass the assignment checks in finishStage first.
  if (stage !== 'bulk') {
    try {
      check(previous, 'The prior draft is unavailable, changed or no longer active or staged.')
      const output = await verifyRenderMovie(folder, name, result.sha256, options.signal)
      const project = await store.get(projectId)
      const file = project.files.find((f) => f.id === registered.fileId)
      await linkRevision(store, folder, project, previous, file, output, options.signal)
    } catch (error) {
      registered.warning = 'Draft registered but not linked as a replacement. ' + error.message
    }
  }
  return {
    ...registered,
    from,
    brief,
    briefRevision,
    diff: videoTimelineDiff(before, version).counts,
    reviewIds: affected.slice(0, 24),
    reviewCount: affected.length
  }
}

export function videoRevisionTool(tool, store, stage) {
  tool(
    'video_revision',
    'Inspect an existing render by name, output time or IDs. To replace that cut, supply a fresh name and only changed patches by ID. Preserves other layouts and edits, checks brief exclusions and joins, renders and registers. The replacement retires the prior draft and carries its open notes. Pass revision only to include deliberate video_timeline edits made since the render.',
    {
      ...projectPage,
      from: renderName,
      ...revisionFocus,
      name: timelineName.optional(),
      revision: timelineRevision.optional(),
      brief: timelineName.optional(),
      patches: z.array(patch).min(1).max(300).optional()
    },
    (args, extra) => reviseVideo(store, args, extra, stage)
  )
}
