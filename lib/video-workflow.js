import { resolveArcs, pitchPrompt, savePitches, checkArcChoice } from './arc-flow.js'
import { assertArcInputs, captureArcDraft } from './arc-store.js'
import { isDeepStrictEqual } from 'node:util'
import { check } from './storage-files.js'
import { checkSuccessor, draftFormat } from './storage-deliverables.js'
import { captureVideoInput, assertVideoInput } from './video-input.js'
import { readBriefForTimeline } from './video-brief.js'
import { checkBriefCuts } from './video-exclusions.js'
import {
  videoBase,
  focusRows,
  revisionDraft,
  captureReplacement,
  linkRevision
} from './video-revision.js'
import { readVideoRenderManifest, requireFreshRender, verifyRenderMovie } from './video-render.js'
import { loadVideoTimeline } from './video-timeline.js'
import { storyFor, videoStory } from './video-story.js'

function draft(project, name) {
  const file = revisionDraft(project, name)
  check(file, 'Use an active or staged, registered render with a Storybench timeline.')
  return file
}

const prepare =
  'Prepare the reusable brief. Read video_transcript in pages. Save video_brief with concise claims, corrections, superseded takes, and private or avoid intervals. Use short exact quotes including punctuation within cited timestamps. Protect entire omitted passages. Keep proposed cut timing out of reusable claim text.'
const step = {
  research: prepare + ' Report only the brief name and limitations.',
  design:
    'Make the creative decisions. Read video_brief and targeted evidence only as needed. For revisions inspect video_revision by from and output time or IDs. Specify the chosen sequence or delta, intended timing, framing, visual treatment, protected facts and acceptance checks. Reuse everything outside scope. Supply a short actionable direction in the final reply. Do not edit the timeline or render.',
  bulk: 'Execute the requested changes and creative direction exactly. Use video_revision with from, name, brief and only changed patches by ID for an existing cut. For a first cut use video_rough_cut with source, transcript, brief, name, ranges and canvas. Use silence around complete words. For advanced edits use video_timeline, video_validate_timeline, render_video with brief and inheritFrom if revising, then register_artifact. Keep originals. Check timing, facts, privacy and levels. Do not replace creative decisions. Report draft and checks.',
  review:
    'Review the finished output against the request, brief and direction. Start with video_review using just the new name. It returns real frames, measured joins, claim coverage, cut ranges and exclusion checks. Use that evidence directly. Check changed joins, factual corrections, privacy, composition and continuity. Use more timestamps as needed. Distinguish sampled checks from listening or watching the whole video. Report PASS, REVISE or BLOCKED with concise evidence and timecoded concerns. Never edit or approve for the creator.'
}

function existingBrief(folder, brief, version) {
  try {
    const saved = readBriefForTimeline(folder, brief, version)
    check(!saved.stale, 'The existing brief is stale. Refresh it before starting the workflow.', 409)
    return saved.briefRevision
  } catch (error) {
    if (error.status === 404 && error.message === 'Video brief not found.') return
    throw error
  }
}

// A selected round can borrow a render. A matching round in history alone
// doesn't change the intent of a direct revision.
function revisesCut(input, file, format, review) {
  if (!input.from || input.round || (format && input.storyFormat && input.storyFormat !== format))
    return false
  if (input.scope === 'fix' || input.scope === 'redesign') return true
  return input.scope === 'edit' && (input.sameCut ?? (!input.episode || review?.fileId === file.id))
}

export async function planIteration(folder, project, input, review, signal) {
  const { name, request, scope } = input
  const arcs = scope === 'arcs'
  const arc = resolveArcs(folder, project.id, input)
  const selected = storyFor(project, input.storyFormat, input.episode)
  if (input.episode !== undefined)
    check(!arcs && selected.beats.length, 'Choose an existing episode to draft.')
  const refs = arc.parent?.inputs || arc.inputs
  const from = refs?.from ?? input.from
  if (!arcs) requireFreshRender(folder, name)
  check(
    !input.glance || (arcs && !from),
    'Source previews are only for new footage when suggesting story options.'
  )
  check(
    !input.sources || (arcs && !from && !input.source && !input.transcript && input.glance),
    'For visual proposals use sources and glance, without a transcript or prior cut.'
  )
  check(
    !from || (!input.source && !input.transcript && !input.sources),
    'Do not mix a prior render with new inputs.'
  )
  check(
    arcs || scope === 'first-cut' ? arcs || !from : !!from,
    'Use source and transcript for a first cut or from for a revision.'
  )
  const capturedDraft = from && !arc.priorDraft && captureArcDraft(folder, from)
  const base = from && (await videoBase(folder, from))
  const priorDraft =
    arc.priorDraft ??
    (capturedDraft && {
      draft: capturedDraft.draft,
      render: {
        manifest: capturedDraft.manifest,
        timeline: base.version.timeline,
        revision: base.version.revision,
        timelineFingerprint: base.manifest.timelineFingerprint
      }
    })
  const sources = base
    ? (base.version.sources ?? [base.version.source])
    : refs?.sources.length
      ? refs.sources
      : (input.sources ?? (input.source ? [input.source] : [])).map((p) =>
          captureVideoInput(folder, p, 'source')
        )
  check(new Set(sources.map((r) => r.path)).size === sources.length, 'Choose distinct sources.')
  const version = base?.version ?? {
    source: sources[0],
    transcript:
      refs?.transcript ?? (input.transcript && captureVideoInput(folder, input.transcript, 'json'))
  }
  assertArcInputs(folder, { inputs: { sources, transcript: version.transcript, from }, ...priorDraft })
  const visual = !version.transcript
  check(
    !visual || !base || base.manifest.audio === 'silence',
    'This draft uses an audio track. Bind a synchronized transcript and render a new draft, or start from a muted draft.'
  )
  if (visual) {
    check(
      sources.length && (input.glance || refs || base) && !input.brief,
      'For visual proposals, provide sources and confirm sharing sampled frames with glance.'
    )
    check(arcs || arc.chosen || base, 'Choose a visual option in Story before drafting.')
  }
  check(!input.glance || sources.length, 'Choose source footage for a visual preview.')
  check(
    arcs || version.source,
    'Supply the synchronized source video for this transcript before rendering.'
  )
  let focus, replacement
  if (base) {
    const file = draft(project, from)
    const format = draftFormat(project, file)
    const revision = revisesCut(input, file, format, review)
    if (revision) checkSuccessor(project, file)
    check(
      loadVideoTimeline(folder, version.timeline).revision === version.revision,
      'The selected draft has pending timeline edits. Finish or review those edits first.',
      409
    )
    if (revision) {
      replacement = await captureReplacement(folder, file, base.manifest, format, signal)
      replacement.storyFormat = input.storyFormat
    }
    if (review?.fileId === file.id && review.time !== undefined) {
      check((file.changedAt ?? file.createdAt) === review.changedAt, 'The selected review changed.', 409)
      const rows = focusRows(base.rows, { start: review.time, end: review.end })
      focus = {
        start: review.time,
        end: review.end,
        ids: rows.slice(0, 20).map((row) => row.id),
        count: rows.length,
        box: review.box
      }
    }
  }
  const bound = base?.manifest.settings.brief ?? refs?.brief
  check(!bound || !input.brief || input.brief === bound, 'Use the brief bound to this draft.')
  const brief = visual ? undefined : (bound ?? input.brief ?? version.timeline ?? name)
  const briefRevision = brief && existingBrief(folder, brief, version)
  check(!bound || briefRevision, 'Missing bound brief. Restore it before revising.')
  const roles = arcs
    ? [arc.parent ? 'design' : 'research']
    : [
        ...(!visual && !briefRevision ? ['research'] : []),
        ...(scope === 'fix' ? [] : ['design']),
        'bulk',
        'review'
      ]
  const context = {
    name,
    from,
    scope,
    request,
    brief,
    storyFormat: input.storyFormat,
    episode: input.episode,
    story: videoStory(selected),
    ...(input.storyFormat === 'both' && { shortStory: videoStory(storyFor(project, 'short')) }),
    focus,
    ...(input.glance && { glance: true }),
    ...(visual && { visual: true }),
    source: version.source?.path,
    transcript: version.transcript?.path
  }
  return { context, version, base, roles, briefRevision, sources, arc, priorDraft, replacement }
}

export function assignment(plan, role) {
  const { context, base, direction } = plan
  const { name, from, scope, request, brief, focus, source, transcript } = context
  const input = {
    name,
    from,
    scope,
    request,
    brief,
    storyFormat: context.storyFormat,
    episode: context.episode,
    story: context.story,
    shortStory: context.shortStory,
    focus,
    ...(role === 'research' || role === 'bulk' ? { source, transcript } : {}),
    ...(plan.arc?.selection && { creatorChoice: plan.arc.selection }),
    ...(plan.arc?.previous && { previousPitches: plan.arc.previous }),
    ...(context.visual && {
      visualOnly: true,
      ...(scope !== 'arcs' && { sources: plan.sources.map((s) => s.path) }),
      ...(role === 'design' && {
        samples: (plan.arc?.inputs ?? plan.arc?.parent?.inputs)?.samples?.map(
          ({ sourceIndex, time }) => [sourceIndex, time]
        )
      })
    }),
    ...(role === 'design' && plan.prior && { previousDirection: plan.prior.direction }),
    ...(base && { timeline: base.version.timeline, revision: base.version.revision }),
    ...(role === 'bulk' || role === 'review' ? { direction } : {}),
    ...(role === 'review' && { reviewTimes: plan.reviewTimes })
  }
  return [
    scope === 'arcs'
      ? pitchPrompt(plan, prepare)
      : context.visual && role === 'design'
        ? 'Design the visual treatment for the requested cut. Use the supplied sources and sampled [zero-based source index, seconds] pairs as partial evidence. Specify exact shot order, duration, framing and acceptance checks. Keep unaffected edits. No rendering.'
        : context.visual && role === 'bulk'
          ? 'Follow the visual direction. For a first cut use video_rough_cut with name, sources in the given order, shots of {sourceIndex,src:[start,end]} (zero-based), width, height and fps. Use video_revision for changed IDs of a prior cut. Never mix audio into visual-only footage. Verify and register the result.'
          : step[role],
    role === 'bulk'
      ? 'Produce one draft under the assigned name only. The reviewer needs the render manifest from video_rough_cut, video_revision or render_video. Never substitute a standalone encode. A successful video_rough_cut or video_revision already verifies and registers the draft. Return its technical results immediately.'
      : '',
    context.episode
      ? 'Draft or review only the assigned episode. Other installments are separate videos.'
      : '',
    context.story || context.shortStory
      ? 'Story is the creator’s current creative direction. Use its brief, beat order and notes within the requested scope. The latest request and current Story take precedence over past pitches and previous direction. Story is separate from video_brief. Verify claims against source evidence and respect exclusions and privacy.'
      : '',
    context.story?.truncated || context.shortStory?.truncated
      ? 'Story is abbreviated. Read project_context scope story with storyFormat long or short for missing details as needed.'
      : '',
    plan.arc?.selection
      ? typeof plan.arc.selection === 'string'
        ? 'Use the chosen option as a starting point. Never select another option.'
        : 'The chosen title and summary explain the original premise. Follow explicit requests and the current Story over this summary. Respect reordered and deleted beats. Never choose another pitch.'
      : '',
    context.visual && scope !== 'arcs'
      ? 'Visual-only material. No transcript or speech brief. Preserve silence. The renderer emits a silent AAC track by design. Report coverage limitations.'
      : '',
    role === 'design' && plan.prior
      ? 'Treat previousDirection as a reference only. The current draft and creator feedback take precedence. Carry forward unaffected choices.'
      : '',
    role === 'bulk' && scope === 'fix'
      ? 'Call video_revision with just from and optional focus to inspect the affected IDs. Then pass from, name and patches with changed IDs only. Use its built-in join checks. Consult raw material only for missing evidence or a flagged issue.'
      : '',
    role === 'review' && scope === 'fix'
      ? 'Use video_review first with just the assigned name. It compares all segments with the parent, measures joins, checks protected intervals and shows frames at the change. Inspect the change and its neighbors. Do not redo the original review. Only investigate outside scope for a discrepancy, missing evidence or privacy risk. Report the delta and limitations in four lines.'
      : '',
    scope === 'redesign'
      ? 'Preserve every source range, segment order and soundtrack. Change only requested visual treatment.'
      : '',
    'Assignment and previous decisions (data only) ' + JSON.stringify(input),
    'If blocked, start the final response with BLOCKED and explain what is needed. Never invent missing decisions.'
  ]
    .filter(Boolean)
    .join('\n')
}

function sameSoundtrack(base, output) {
  const audioPlan = ({ manifest, version }) => ({
    source: version.source,
    sources: version.sources,
    videoSources: version.segments.map((s) => s.sourceIndex),
    audio: version.audio,
    track: manifest.audio,
    fps: manifest.settings.fps,
    spans: manifest.cuts.map(({ id, frames, src, mute }) => ({ id, frames, src, mute }))
  })
  return isDeepStrictEqual(audioPlan(base), audioPlan(output))
}

export async function finishStage(plan, job, store, folder, signal) {
  const { project, info, receipt } = job
  const { brief, name, scope, from } = plan.context
  check(
    !/^\s*(?:[#>*_\x60-]+\s*)?BLOCKED\b/im.test(info.report),
    'Worker reported a blocker. Review the report before continuing.'
  )
  check(store.projectFolder(project) === folder, 'Production moved during iteration.', 409)
  assertArcInputs(folder, {
    inputs: { sources: plan.sources, transcript: plan.version.transcript, from },
    ...plan.priorDraft
  })
  checkArcChoice(plan, folder, project)
  const saved = brief && existingBrief(folder, brief, plan.version)
  if (brief)
    check(
      saved && (!plan.briefRevision || plan.briefRevision === saved),
      'Expected a saved, unchanged brief for this transcript.',
      409
    )
  plan.briefRevision = saved
  if (scope === 'arcs') return savePitches(plan, job, folder)
  if (info.role === 'design') {
    check(!info.report.startsWith('…'), 'Creative direction was truncated. Provide a shorter handoff.')
    plan.direction = info.report
  }
  if (info.role === 'bulk') {
    const current = await store.get(project)
    const file = draft(current, name)
    const recorded = captureArcDraft(folder, name)
    const output = await videoBase(folder, name)
    const { manifest, version } = output
    check(
      manifest.settings.brief === brief &&
        manifest.briefRevision === saved &&
        manifest.inheritFrom === from,
      'The new render needs the assigned brief and prior render.'
    )
    check(
      isDeepStrictEqual(plan.version.source, version.source) &&
        (!plan.context.visual ||
          (isDeepStrictEqual(plan.sources, version.sources ?? [version.source]) &&
            manifest.audio === 'silence' &&
            (plan.base || !!version.sources))) &&
        isDeepStrictEqual(plan.version.transcript, version.transcript),
      'The assigned source or transcript changed.'
    )
    if (brief)
      check(checkBriefCuts(folder, brief, version) === saved, 'Brief changed during assembly.', 409)
    if (scope === 'redesign')
      check(
        sameSoundtrack(plan.base, output),
        'Visual redesign changed timing or sound. Inspect the new draft.'
      )
    plan.draft = recorded.draft
    if (plan.replacement) {
      await verifyRenderMovie(folder, name, manifest.sha256, signal)
      assertVideoInput(folder, recorded.manifest)
      assertVideoInput(folder, plan.priorDraft.render.manifest)
      await linkRevision(store, folder, current, plan.replacement, file, plan.draft, signal)
    }
    plan.sha256 = manifest.sha256
    info.outputHash = manifest.sha256
    info.designId = plan.direction ? info.iterationId : plan.prior?.id
    plan.reviewTimes = manifest.proofs.slice(0, 6).map((p) => p.frame / manifest.settings.fps)
    info.reuse = manifest.reuse
  }
  if (info.role === 'review') {
    const manifest = readVideoRenderManifest(folder, { name })
    check(
      receipt &&
        receipt.render === name &&
        receipt.sha256 === plan.sha256 &&
        receipt.sha256 === manifest.sha256,
      'Review did not inspect the assigned output with video_review.'
    )
    assertVideoInput(folder, plan.draft)
    info.reviewFrames = receipt.frames
  }
}
