import { isDeepStrictEqual } from 'node:util'
import { check } from './storage-files.js'
import { chosenIndexes, optionForEpisode } from './arc-choice.js'
import { renderArc, arcTemplate } from './arc-document.js'
import { arcIndex, readArcState, saveArcRound } from './arc-store.js'
import { hasAuthoredBeats, storyFor } from './video-story.js'

// Keep filesystem fingerprints and the rendered markup out of model context.
// The browser receives the same safe, checked sections that were saved.
function paths({ sources, transcript, samples, ...rest }) {
  return {
    ...rest,
    ...(samples && {
      sampleCount: samples.length,
      sampledSources: new Set(samples.map((s) => s.sourceIndex)).size
    }),
    sources: sources.map(({ path }) => path),
    transcript: transcript?.path
  }
}

export function browserArcs(state, project) {
  if (!state.round) return state
  if (project) project = storyFor(project, state.storyFormat)
  const { inputs, draft, render, ...round } = state.round
  return {
    ...state,
    round: { ...round, inputs: paths(inputs) },
    ...(project && {
      story: {
        revision: project.revision,
        count: project.beats.length,
        hasAuthoredBeats: hasAuthoredBeats(project)
      }
    })
  }
}

function titles(round) {
  return round.documents.map(({ title, summary, path }, index) => ({ index, title, summary, path }))
}

export function arcResult(state, index) {
  const { revision, round, chosen, dismissed } = state
  if (!round) return { revision, chosen, dismissed, round: null }
  const doc = index === undefined ? undefined : round.documents[index]
  check(index === undefined || doc, 'Choose an available proposal index.')
  return {
    revision,
    chosen,
    dismissed,
    round: round.id,
    name: round.name,
    inputs: paths(round.inputs),
    stale: round.stale,
    reason: round.reason,
    options: titles(round),
    ...(doc && { markdown: doc.markdown })
  }
}

function ready(state) {
  check(state.round, 'Create a round of proposals first.')
  check(!state.round.stale, state.round.reason || 'The inputs changed. Make new proposals.', 409)
  return state.round
}

export function submitPitches(job, input) {
  check(
    job.plan?.context.scope === 'arcs' &&
      job.info.started &&
      !job.finished &&
      !job.controller.signal.aborted,
    'Only the active proposal worker can submit pitches.',
    403
  )
  const { documents, shortDocuments, round, index, baseRevision } = input
  const format = job.plan.context.storyFormat
  check(
    !input.storyFormat && (format === 'both' ? shortDocuments?.length === 3 : !shortDocuments),
    'For both formats, submit long plans in documents and three shorts plans in shortDocuments. For one format use documents only.'
  )
  if (format && !job.plan.arc.parent)
    check(documents?.length === 3, 'Submit three distinct options per format.')
  check(
    documents?.length >= 2 && !round && index === undefined && baseRevision === undefined,
    'Submit two or three distinct Markdown documents together.'
  )
  function validate(rows) {
    const rendered = rows.map((doc) => renderArc(doc, { series: true }))
    check(
      new Set(rendered.map((d) => d.title.toLowerCase())).size === rendered.length,
      'Use a distinct title for each option.'
    )
    return rendered
  }
  const rendered = validate(documents)
  const shorts = shortDocuments && validate(shortDocuments)
  job.pitches = rendered.map((d) => d.markdown)
  job.shortPitches = shorts?.map((d) => d.markdown)
  return {
    ...(shorts && { validatedShorts: shorts.map((d) => d.title) }),
    validated: rendered.map((d) => d.title),
    instruction: 'Finish with a short report. Storybench will save the round when this job succeeds.'
  }
}

// A lead can discuss or revise options. Only the browser decision endpoint
// changes a choice. The parent round fixes which inputs a revision describes.
export function discussArcs(owner, input) {
  const { projectId, round, index, baseRevision, documents } = input
  const storyFormat = input.storyFormat ?? owner.storyFormat
  check(!input.shortDocuments && storyFormat !== 'both', 'Read or refine one format at a time.')
  const state = readArcState(owner.cwd, projectId, round, storyFormat)
  if (!documents) {
    check(baseRevision === undefined, 'Send baseRevision only when saving a revision.')
    return arcResult(state, index)
  }
  check(
    !owner.workers.length && !owner.revisedArcs,
    'Discuss the current options first. Save revisions in a fresh turn.',
    409
  )
  const firstDeck = owner.mode === 'slides' && !round
  check(
    (firstDeck || round) && baseRevision === state.revision && index === undefined,
    firstDeck
      ? 'Supply the current baseRevision and a new documents array.'
      : 'Supply the current parent round, baseRevision and a new documents array.',
    409
  )
  const parent = firstDeck ? null : ready(state)
  if (firstDeck) check(documents.length >= 2, 'Submit two or three distinct deck options together.')
  if (parent)
    check(
      (parent.inputs.kind === 'slides') === (owner.mode === 'slides'),
      'Propose fresh options for this production format.'
    )
  const saved = saveArcRound(owner.cwd, projectId, {
    storyFormat,
    name: parent?.name ?? 'Deck options',
    model: owner.model || owner.provider,
    baseRevision,
    inputs: parent?.inputs ?? { kind: 'slides', sources: [] },
    draft: parent?.draft,
    render: parent?.render,
    parent: parent?.id,
    documents
  })
  owner.revisedArcs = saved.round.id
  owner.version++
  return {
    ...arcResult(saved),
    instruction: 'Invite the creator to review Proposed options in Story. Stop before drafting.'
  }
}

export function arcContext(folder, projectId, view, storyFormat) {
  const history = arcIndex(folder, projectId, storyFormat)
  if (view) {
    const row = history.rounds.find(({ id }) => id === view.round)
    check(
      view.revision === history.revision && row && view.index < row.count,
      'The proposal changed. Refresh Story before sending.',
      409
    )
  }
  if ((history.dismissed && !view) || !history.rounds.length) return
  return {
    revision: history.revision,
    viewed: view?.round,
    index: view?.index,
    latest: history.rounds[0].id,
    chosen: history.chosen,
    dismissed: history.dismissed
  }
}

export function resolveArcs(folder, projectId, input) {
  const proposals = input.scope === 'arcs'
  const { storyFormat } = input
  check(
    storyFormat !== 'both' || (proposals && !input.round),
    'Choose one format for revisions or drafts.'
  )
  const history = arcIndex(folder, projectId, storyFormat)
  check(!input.escalate || (proposals && input.round), 'Escalate only an existing proposal round.')
  if (proposals) {
    check(
      !input.round || input.escalate,
      'Use video_arcs for a chat revision. Only escalate a round by request.'
    )
    if (!input.round)
      return {
        baseRevision: history.revision,
        ...(storyFormat === 'both' && { shortRevision: arcIndex(folder, projectId, 'short').revision })
      }
    check(
      !input.from &&
        !input.source &&
        !input.sources &&
        !input.transcript &&
        !input.brief &&
        !input.glance,
      'An escalation uses only the saved evidence for its parent round.'
    )
    const parent = ready(readArcState(folder, projectId, input.round, storyFormat))
    check(parent.inputs.kind !== 'slides', 'Choose video evidence for a new proposal round.')
    return {
      baseRevision: history.revision,
      parent,
      ...(parent.draft && { priorDraft: { draft: parent.draft, render: parent.render } }),
      previous: titles(parent).map(({ title, summary }) => ({ title, summary }))
    }
  }
  if (input.round)
    check(history.chosen?.round === input.round, 'Choose that option in Story before drafting.', 409)
  if (!history.rounds.length || history.dismissed) return {}
  const state = readArcState(folder, projectId, input.round || history.chosen?.round, storyFormat)
  const refs = state.round.inputs
  if (refs.kind === 'slides') {
    check(!input.round, 'Deck options cannot provide footage. Supply video sources.')
    return {}
  }
  const matches = input.from
    ? input.from === refs.from
    : (input.transcript && input.transcript === refs.transcript?.path) ||
      [input.source, ...(input.sources ?? [])].some((p) => p && refs.sources.some((r) => r.path === p))
  if (!input.round && !matches) return {}
  check(
    history.chosen,
    'Review Proposed options in Story. Choose one or dismiss the round before drafting.',
    409
  )
  const selected = ready(state)
  const chosen = history.chosen
  const picked = chosenIndexes(chosen).map((index) => selected.documents[index])
  // A combined plan numbers its videos across the chosen options. Give one
  // video only its own premise.
  const own = input.episode && optionForEpisode(picked, input.episode)
  const docs = own ? [own] : picked
  check(
    input.scope === (refs.from ? 'edit' : 'first-cut') ||
      (!input.round && refs.from && ['fix', 'redesign'].includes(input.scope)),
    refs.from ? 'Use edit with the chosen option.' : 'Use first-cut with the chosen option.'
  )
  check(!input.from || input.from === refs.from, 'The prior draft differs from this option.')
  check(!input.brief || input.brief === refs.brief, 'Use the brief saved with this option.')
  check(
    !input.transcript || input.transcript === refs.transcript?.path,
    'The transcript differs from this option.'
  )
  check(
    !input.sources &&
      (!input.source ||
        !refs.sources.length ||
        (refs.sources.length === 1 && refs.sources[0].path === input.source)),
    'Use the footage saved with this option.'
  )
  return {
    baseRevision: history.revision,
    chosen,
    inputs: refs,
    // Older selections predate editable Story. For applied arcs even an empty
    // Story can be deliberate, so never reintroduce deleted or reordered text.
    selection: history.storyMode
      ? {
          title: docs.map(({ title }) => title).join(' + '),
          summary: docs.map(({ summary }) => summary).join('\n\n')
        }
      : docs.map(({ markdown }) => markdown).join('\n\n'),
    ...(selected.draft && { priorDraft: { draft: selected.draft, render: selected.render } })
  }
}

export function checkArcChoice(plan, folder, projectId) {
  if (!plan.arc?.chosen) return
  const state = readArcState(folder, projectId, plan.arc.chosen.round, plan.context.storyFormat)
  check(
    state.revision === plan.arc.baseRevision && isDeepStrictEqual(state.chosen, plan.arc.chosen),
    'The creator changed the selected option. Review it before continuing.',
    409
  )
  ready(state)
}

export function pitchPrompt(plan, prepare) {
  const { context, arc } = plan
  return [
    arc.parent
      ? 'Offer fresh alternatives to the saved pitches, using the supplied summaries, current Story and saved brief if available. Do not fetch raw material.'
      : context.visual && context.from
        ? 'Review only the selected draft with video_review. Use its verified cuts, observations and timecodes. Avoid unsupported assumptions.'
        : !context.transcript
          ? 'Call video_scout with preview true for one overview. If needed, use one focused grid page. Use numbered cells, file names and source times. These visual-only drafts will be muted. Be candid about unseen footage. Do not infer dialogue, causality or continuous action from snapshots.'
          : [
              plan.briefRevision
                ? 'Read the saved video_brief. Reuse it unchanged. Only fetch missing transcript evidence.'
                : prepare,
              context.glance
                ? 'After saving the brief, call video_glance once. Describe only what the sampled frames support.'
                : 'Use transcript evidence only. Do not fetch frames.'
            ].join(' '),
    context.storyFormat === 'both'
      ? 'Submit one video_arcs call with three long video plans in documents and three companion shorts series plans in shortDocuments. Story is the long plan and shortStory is the shorts plan. Coordinate them but allow the creator to mix choices.'
      : 'Use video_arcs documents for ' +
        (context.storyFormat && !arc.parent ? 'three' : 'two or three') +
        ' distinct ' +
        (context.storyFormat === 'short' ? 'shorts series plans.' : 'long video plans.'),
    'Pitch distinct story arcs. Each option is a complete plan. For multiple videos repeat the entire ## Open, ## Beats, ## Close sequence once per episode or short between one ## TLDR Summary and one ## Why this arc. Give each its own hook, progression, payoff and source times. Keep shorts self-contained. One short document per pitch, max 6000 characters each. Use these exact headings, 2–8 actual list items for beats and no links or HTML. Replace the example text. Ground beats in source times. Explain the trade-off, evidence and uncertainties. Respect omissions. Never choose for the creator, edit, or render.',
    arcTemplate,
    'A successful video_arcs response is required. Then finish with a short report.'
  ].join('\n')
}

export function savePitches(plan, job, folder) {
  check(job.pitches, 'The worker must submit checked Markdown with video_arcs before finishing.')
  const { context, version, arc } = plan
  check(
    context.storyFormat !== 'both' || job.shortPitches?.length === 3,
    'Submit both sets of options before finishing.'
  )
  if (context.visual && !arc.parent && !context.from)
    check(job.samples?.size, 'Inspect at least one approved preview with video_scout before pitching.')
  const inputs = arc.parent?.inputs ?? {
    sources: plan.sources,
    ...(job.samples?.size && { samples: [...job.samples.values()] }),
    transcript: version.transcript,
    brief: context.brief,
    briefRevision: plan.briefRevision,
    from: context.from
  }
  const state = saveArcRound(
    folder,
    job.project,
    {
      storyFormat: context.storyFormat === 'both' ? 'long' : context.storyFormat,
      baseRevision: arc.baseRevision,
      inputs,
      ...plan.priorDraft,
      name: context.name,
      model: job.info.model,
      parent: arc.parent?.id,
      documents: job.pitches
    },
    job.shortPitches && { baseRevision: arc.shortRevision, documents: job.shortPitches }
  )
  job.info.arcRound = state.round.id
  const report = (round) =>
    round.documents
      .map((d, i) => String.fromCharCode(65 + i) + '. ' + d.title + ' — ' + d.summary)
      .join('\n')
  job.info.report = state.companion
    ? 'Long videos\n' +
      report(state.round).slice(0, 950) +
      '\nShorts\n' +
      report(state.companion.round).slice(0, 950)
    : report(state.round).slice(0, 2000)
  delete job.shortPitches
  delete job.pitches
}
