import { paint } from './changes.js'
import { chosenIndexes, combineOptions } from './arc-choice.js'
import { esc, icon, when } from './ui.js'

const letters = ['A', 'B', 'C']
const formatQuery = (format) => (format === 'short' ? '?storyFormat=short' : '')
export const storyRoute = (projectId, round, format) =>
  '#p/' +
  encodeURIComponent(projectId) +
  '/story' +
  (round ? '/' + encodeURIComponent(round) : formatQuery(format))
export const optionsUrl = (projectId, round, format) =>
  'arcs/' +
  encodeURIComponent(projectId) +
  (round ? '/' + encodeURIComponent(round) : formatQuery(format))
function button(action, label, symbol, primary = false, disabled = false) {
  const cost = action === 'escalate' && 'arc-escalation-cost'
  return `<button type="button" class="btn${primary ? ' primary' : ''}" data-arc="${action}" ${cost ? 'aria-describedby="' + cost + '"' : ''} ${disabled ? 'disabled' : ''}>${icon(symbol, 16)} ${label}</button>`
}

function history(projectId, round, rounds) {
  if (rounds.length < 2) return ''
  return `<label class="arc-history">
    <select aria-label="Proposal round" data-arc="history">
      ${rounds
        .map(
          (
            row,
            i
          ) => `<option value="${storyRoute(projectId, row.id)}" ${row.id === round?.id ? 'selected' : ''}>
        Round ${rounds.length - i} · ${esc(row.name)}
      </option>`
        )
        .join('')}
    </select></label>`
}

function options(documents, active, chosen, picks, disabled) {
  if (!documents.length) return ''
  return `<div class="arc-options" aria-label="Proposed stories">${documents
    .map(
      (doc, index) => `
    <div class="arc-card"><button class="arc-option" type="button" data-arc="select" data-index="${index}" aria-expanded="${index === active}" aria-controls="arc-preview">
      <span class="arc-option-top"><span class="arc-letter">${letters[index]}</span>
        ${chosen.includes(index) ? '<span class="arc-selected">' + icon('check', 14) + ' Chosen</span>' : ''}
      </span>
      <strong>${esc(doc.title)}</strong>
      <span class="arc-summary">${esc(doc.summary)}</span>
      <span class="arc-see">${index === active ? 'Hide' : 'Preview'} ${doc.beats.length} beats ${icon(index === active ? 'chevron-up' : 'chevron-down', 14)}</span>
    </button>
    ${documents.length > 1 ? `<label class="arc-pick"><input type="checkbox" data-arc="pick" value="${index}" aria-label="Pick option ${letters[index]}" ${picks.has(index) ? 'checked' : ''} ${disabled ? 'disabled' : ''}> Pick</label>` : ''}</div>`
    )
    .join('')}</div>`
}

function inputs(round) {
  if (round.inputs?.kind === 'slides') return ''
  const sources = round.inputs?.sources ?? []
  const transcript = round.inputs?.transcript
  const draft = round.inputs?.from
  if (!sources.length && !transcript && !draft) return ''
  const files = sources.map((source) => '<li>' + esc(source) + '</li>').join('')
  const other =
    (transcript ? '<li>' + esc(transcript) + '</li>' : '') +
    (draft ? '<li>Draft · ' + esc(draft) + '</li>' : '')
  return `<details class="arc-inputs"><summary>Inputs used ${icon('chevron-down', 14)}</summary>
    ${sources.length > 1 ? '<ol aria-label="Source index">' + files + '</ol>' : ''}
    ${other || sources.length === 1 ? '<ul>' + (sources.length === 1 ? files : '') + other + '</ul>' : ''}
  </details>`
}

function preview(doc, count) {
  const rows = doc.beats
    .map(
      ({ title, body, episode }) =>
        '<li><strong>' +
        (episode ? 'Part ' + episode + ' · ' : '') +
        esc(title) +
        '</strong>' +
        (body ? '<div>' + esc(body) + '</div>' : '') +
        '</li>'
    )
    .join('')
  return `<div class="arc-preview">
    <p>“${esc(doc.title)}” will replace ${count === 1 ? 'your current beat' : 'all ' + count + ' beats'}. You can restore the previous beats, notes and file links later. Your brief stays the same.</p>
    <ol>${rows}</ol>
  </div>`
}

const headings = {
  'TLDR Summary': 'Pitch',
  Open: 'Opening',
  Close: 'Ending',
  'Why this arc': 'Why it works'
}

function sectionLabel(section, short) {
  const title = headings[section.heading] ?? section.heading
  return section.episode ? (short ? 'Short ' : 'Video ') + section.episode + ' · ' + title : title
}

function comparison(documents, short) {
  const longest = documents.reduce((a, b) => (a.sections.length >= b.sections.length ? a : b))
  return `<div class="arc-comparison" tabindex="0" role="region" aria-label="Compare story options">
    <table><thead><tr>${documents.map((doc, i) => '<th scope="col">' + letters[i] + ' · ' + esc(doc.title) + '</th>').join('')}</tr></thead>
    <tbody>${longest.sections
      .slice(1)
      .map(
        ({ heading }, i) =>
          `<tr>${documents
            .map(({ sections }) => {
              const section = heading === 'Why this arc' ? sections.at(-1) : sections[i + 1]
              if (section?.heading !== heading) return '<td></td>'
              return `<td><h4>${esc(sectionLabel(section, short))}</h4>${section.html}</td>`
            })
            .join('')}</tr>`
      )
      .join('')}</tbody></table>
  </div>`
}

function reader(doc, index, state, pending) {
  const { round, chosen } = state
  const picks = chosen?.round === round.id ? chosenIndexes(chosen) : []
  const isChosen = picks.includes(index)
  const deck = round.inputs.kind === 'slides'
  return `<article class="arc-document" aria-labelledby="arc-document-title">
    <header class="arc-document-head">
      <div>
        <div class="arc-document-kicker">Option ${letters[index]}${isChosen ? ' · Chosen' : ''}</div>
        <h3 id="arc-document-title">${esc(doc.title)}</h3>
      </div>
      ${button('choose', isChosen && picks.length === 1 ? 'Reapply beats' : 'Use these beats', 'check', true, round.stale || pending)}
    </header>
    <div class="arc-document-body">
      ${doc.sections
        .map(
          (section) => `<section class="arc-section">
        <h4>${esc(sectionLabel(section, state.storyFormat === 'short'))}</h4><div>${section.html}</div>
      </section>`
        )
        .join('')}
    </div>
    ${inputs(round)}
    <div class="arc-document-actions">
      <div class="arc-primary-actions">
        ${button('discuss', 'Discuss', 'message-circle')}
        ${button('refine', round.stale ? 'Suggest updated options' : 'Refine', 'pencil')}
      </div>
      <details class="arc-more">
        <summary>More options ${icon('chevron-down', 14)}</summary>
        <div>
          ${button('download', 'Download .md', 'download')}
          ${
            deck
              ? ''
              : `
            ${state.story.hasAuthoredBeats ? button('keep', 'Use sources only', 'film', false, round.stale || pending) : ''}
            ${button('escalate', 'Explore with a stronger model', 'sparkles', false, round.stale)}
            <small id="arc-escalation-cost">A stronger-model run may cost more and starts only with your approval.</small>`
          }
        </div>
      </details>
    </div>
  </article>`
}

function download(doc, index, round) {
  const link = document.createElement('a')
  link.download = round.name + '-option-' + letters[index] + '.md'
  link.href = URL.createObjectURL(new Blob([doc.markdown], { type: 'text/markdown;charset=utf-8' }))
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 30000)
}

export function mountArcs(
  host,
  { project, roundId, initialOptions, saved, api, toast, compose, changed, updated, promptForm }
) {
  const base = 'arcs/' + encodeURIComponent(project.id)
  const controller = new AbortController()
  let state = saved?.state
  let index = saved?.index
  const picks = new Set(saved?.picks)
  let expanded = saved?.expanded
  let comparing = saved?.comparing ?? false
  let historyHead = saved?.historyHead
  let completedRound = saved?.completedRound
  let pending = false
  let loadId = 0
  const format = project.storyFormat
  let target = saved?.target ?? format ?? 'long'

  function draw() {
    const { round, rounds, chosen, versions } = state
    const selected = chosen?.round === round?.id ? chosenIndexes(chosen) : []
    const latest = rounds[0]
    const refresh = `<button type="button" class="icon-btn" data-arc="reload" aria-label="Refresh story options" title="Refresh story options" ${pending ? 'disabled' : ''}>${icon('refresh-cw', 15)}</button>`
    const switcher = state.both
      ? `<nav class="arc-formats" aria-label="Story format">
      <a href="${storyRoute(project.id)}" ${!format ? 'aria-current="page"' : ''}>Long videos</a>
      <a href="${storyRoute(project.id, undefined, 'short')}" ${format ? 'aria-current="page"' : ''}>Shorts</a>
    </nav>`
      : ''
    const suggest = button('propose', 'Suggest story options', 'sparkles')
    const proposal =
      project.mode === 'video'
        ? `<div class="arc-request">
      <select aria-label="Suggest options for" data-arc="target">
        ${[
          ['long', 'Long videos'],
          ['short', 'Shorts'],
          ['both', 'Both formats']
        ]
          .map(
            ([value, label]) =>
              `<option value="${value}" ${target === value ? 'selected' : ''}>${label}</option>`
          )
          .join('')}
      </select>${suggest}</div>`
        : suggest
    if (!round) {
      paint(
        host,
        switcher +
          `<section class="arc-empty">
        <div><h3>Proposed options</h3>
        <p>Ask your agent for a few ways to structure ${project.mode === 'slides' ? 'your deck from the brief' : 'your video from footage or a transcript'}.</p></div>
        <div class="arc-primary-actions">${proposal}${refresh}</div>
      </section>`
      )
      changed()
      return
    }

    paint(
      host,
      switcher +
        `<section class="arc-workspace">
      <header class="arc-header">
        <h3><button type="button" data-arc="toggle" aria-expanded="${expanded}" aria-controls="arc-list">
          ${icon(expanded ? 'chevron-down' : 'chevron-right', 17)} Proposed options
          <small>${round.documents.length}</small>
        </button></h3>
        ${versions?.length ? button('restore', 'Restore previous beats', 'history', false, pending) : ''}
      </header>
      <div id="arc-list" ${expanded ? '' : 'hidden'}>
        <div class="arc-header-controls">
          ${history(project.id, round, rounds)}
          <small>${esc(round.model)} · ${esc(when(round.createdAt))}</small>
          ${refresh}
        </div>
        ${round.stale ? `<p class="arc-status" role="status">${icon('triangle-alert', 18)} ${esc(round.reason || 'The inputs for this round have changed.')}</p>` : ''}
        ${!round.inputs?.transcript && round.inputs?.sources?.length ? `<p class="arc-evidence">${icon('film', 16)} <span><strong>Visual-only round.</strong> The proposals use sampled frames and may miss events between them. Drafts start muted.</span></p>` : ''}
        ${options(round.documents, index, selected, picks, round.stale || pending)}
        <div class="arc-controls">
          ${picks.size ? button('combine', picks.size === 1 ? 'Use 1 option' : 'Use ' + picks.size + ' options', 'check', true, round.stale || pending) : ''}
          ${round.documents.length > 1 ? button('compare', comparing ? 'Close comparison' : 'Compare', 'columns-2') : ''}
          ${proposal}
          ${!state.dismissed && (chosen?.round ?? latest.id) === round.id ? button('dismiss', chosen ? 'Clear choice' : 'Dismiss', 'x', false, pending) : ''}
        </div>
        <div id="arc-preview">
          ${
            comparing
              ? comparison(round.documents, format === 'short')
              : round.documents[index]
                ? reader(round.documents[index], index, state, pending)
                : ''
          }
        </div>
      </div>
    </section>`
    )
    changed()
  }

  async function load() {
    if (pending) return
    const request = ++loadId
    try {
      const cached = initialOptions
      initialOptions = undefined
      if (cached?.error) throw cached.error
      const result =
        cached ?? (await api(optionsUrl(project.id, roundId, format), null, controller.signal))
      if (controller.signal.aborted || request !== loadId) return
      if (result.storyFormat && result.storyFormat !== (format ?? 'long'))
        return updated(result.storyFormat)
      if (result.round?.id !== state?.round?.id || !result.round?.documents.length) {
        historyHead = result.rounds[0]?.id
        completedRound = undefined
        expanded = !!roundId || (!result.chosen && !result.dismissed)
        index = roundId ? (result.chosen?.round === roundId ? result.chosen.index : 0) : undefined
        comparing = false
        picks.clear()
      }
      state = result
      draw()
    } catch (error) {
      if (controller.signal.aborted || request !== loadId) return
      host.innerHTML = `<section class="arc-empty">
        <h3>Proposed options unavailable</h3>
        <p role="status">${esc(error.message)}</p>
        ${roundId ? `<a href="${storyRoute(project.id, undefined, format)}" class="btn">Latest round ${icon('arrow-right', 16)}</a>` : button('reload', 'Retry', 'refresh-cw')}
      </section>`
      state = undefined
      changed()
    }
  }

  async function decide(action, fields = {}) {
    if (pending) return
    pending = true
    loadId++
    draw()
    try {
      const result = await api(base, {
        action,
        storyFormat: format,
        round: state.round.id,
        revision: state.revision,
        ...(action !== 'dismiss' && { projectRevision: project.revision }),
        ...fields
      })
      if (controller.signal.aborted) return
      state = result
      expanded = false
      picks.clear()
      toast(
        action === 'dismiss'
          ? 'Options dismissed'
          : action === 'restore'
            ? 'Previous beats restored'
            : fields.story === 'keep'
              ? 'Sources selected · Story kept'
              : 'Story beats updated'
      )
      await updated()
    } catch (error) {
      if (controller.signal.aborted) return
      toast(error.message)
      if (error.status === 409) await updated()
    } finally {
      pending = false
      if (!controller.signal.aborted && state) draw()
    }
  }

  function apply(indexes) {
    const fields = indexes.length > 1 ? { indexes } : { index: indexes[0] }
    if (!state.story.hasAuthoredBeats) return decide('choose', fields)
    const plan = combineOptions(
      indexes.map((row) => state.round.documents[row]),
      project.mode === 'video'
    )
    return promptForm('Replace Story beats?', preview(plan, state.story.count), 'Replace beats', () =>
      decide('choose', { ...fields, story: 'replace' })
    )
  }

  const click = (event) => {
    const control = event.target.closest('button[data-arc]')
    if (!control || pending) return
    const action = control.dataset.arc
    if (action === 'reload') return void load()
    if (action === 'propose') {
      if (project.mode === 'slides')
        return void compose(
          'Suggest story options for this slide deck. Use my brief and current beats to propose two or three distinct deck structures. Show them in Story for me to choose before drafting.',
          { propose: true }
        )
      const request = {
        long: 'Propose three plans for one or more long videos.',
        short: 'Propose three plans for a series of standalone shorts.',
        both: 'Propose three plans for one or more long videos and three separate plans for a companion shorts series. Let me mix and match.'
      }
      return void compose(
        'Suggest story options from the same footage or transcript. ' +
          request[target] +
          ' Give each video its own hook, beats, payoff and source times. Show the options in Story and stop before drafting.',
        { propose: true, storyFormat: target }
      )
    }
    const { round, versions } = state
    if (action === 'restore') {
      return promptForm(
        'Restore previous beats?',
        `<label>Saved Story<select name="version">${versions
          .map(
            (row) =>
              `<option value="${row.id}">${esc(when(row.createdAt))} · ${row.count} ${row.count === 1 ? 'beat' : 'beats'} · ${esc(row.first)}</option>`
          )
          .join('')}</select></label>
        <p>Your current beats will be saved first. Restoring brings back notes and links to files still in this production. It clears the current proposal choice.</p>`,
        'Restore beats',
        (form) => decide('restore', { version: form.get('version') })
      )
    }
    if (['select', 'toggle', 'compare'].includes(action)) {
      if (action === 'toggle') expanded = !expanded
      if (action === 'select') {
        const next = Number(control.dataset.index)
        index = index === next ? undefined : next
        comparing = false
      }
      if (action === 'compare') {
        comparing = !comparing
        index = undefined
      }
      draw()
      host
        .querySelector(
          '[data-arc="' +
            action +
            '"]' +
            (action === 'select' ? '[data-index="' + control.dataset.index + '"]' : '')
        )
        ?.focus()
      return
    }
    if (action === 'dismiss') return void decide('dismiss')
    if (action === 'combine') return void apply([...picks].sort())
    const doc = round.documents[index]
    if (!doc) return
    if (action === 'download') return download(doc, index, round)
    if (action === 'keep')
      return promptForm(
        'Keep your current beats?',
        '<p>Use the sources from “' +
          esc(doc.title) +
          '” for a draft. Your current Story will guide the draft.</p>',
        'Use sources only',
        () => decide('choose', { index, story: 'keep' })
      )
    if (action === 'choose') return void apply([index])
    const title = '“' + doc.title + '”'
    const prompts = {
      discuss: 'Let’s discuss ' + title + '. What works here, and what should we reconsider?',
      refine: round.stale
        ? 'The inputs for ' + title + ' have changed. Check the current inputs and propose a new round.'
        : 'Propose a refined version of ' + title + '. Keep the current round available for comparison.',
      escalate:
        'I’d like to explore a stronger-model pass on ' +
        title +
        '. Explain the expected benefit and ask me for approval before starting it.'
    }
    if (prompts[action]) void compose(prompts[action], context())
  }

  function follows(latest) {
    // Chat and the change feed can finish in either order. Follow only a
    // new child of this selection that the completed turn actually saved.
    return (
      !!roundId &&
      latest?.parent === roundId &&
      latest.id === completedRound &&
      latest.id !== historyHead
    )
  }

  function context() {
    if (expanded && state?.round?.documents[index])
      return { storyFormat: format, arc: { round: state.round.id, index, revision: state.revision } }
    if (format) return { storyFormat: format }
  }

  const selectRound = (event) => {
    if (event.target.dataset.arc === 'pick') {
      const { value, checked } = event.target
      if (checked) picks.add(Number(value))
      else picks.delete(Number(value))
      draw()
      host.querySelector('[data-arc=pick][value="' + value + '"]')?.focus()
    }
    if (event.target.dataset.arc === 'target') target = event.target.value
    if (event.target.dataset.arc === 'history') location.hash = event.target.value
  }
  host.addEventListener('click', click)
  host.addEventListener('change', selectRound)
  if (!saved) host.innerHTML = '<p class="arc-loading" role="status">Loading story options…</p>'
  void load()
  return {
    context,
    busy: () => pending,
    follows,
    afterChat(round) {
      if (!roundId || !round) return false
      completedRound = round
      return follows(state?.rounds[0])
    },
    remember: () => ({ state, index, picks, expanded, comparing, target, historyHead, completedRound }),
    close() {
      controller.abort()
      host.removeEventListener('click', click)
      host.removeEventListener('change', selectRound)
    }
  }
}
