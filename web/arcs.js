import { esc, icon, when } from './ui.js'

const letters = ['A', 'B', 'C']
const route = (projectId, round) =>
  '#p/' + encodeURIComponent(projectId) + '/arcs' + (round ? '/' + encodeURIComponent(round) : '')
function button(action, label, symbol, primary = false, disabled = false) {
  const cost = { choose: 'arc-choice-cost', escalate: 'arc-escalation-cost' }[action]
  return `<button type="button" class="btn${primary ? ' primary' : ''}" data-arc="${action}" ${cost ? 'aria-describedby="' + cost + '"' : ''} ${disabled ? 'disabled' : ''}>${icon(symbol, 16)} ${label}</button>`
}

function history(projectId, round, rounds) {
  if (!rounds.length) return ''
  return `<label class="arc-history"><span>Proposal round</span>
    <select aria-label="Proposal round" data-arc="history">
      ${rounds
        .map(
          (
            row,
            i
          ) => `<option value="${route(projectId, row.id)}" ${row.id === round?.id ? 'selected' : ''}>
        Round ${rounds.length - i} · ${esc(row.name)}
      </option>`
        )
        .join('')}
    </select></label>`
}

function options(documents, active, chosen) {
  if (!documents.length) return ''
  return `<div class="arc-options" aria-label="Compare story arcs">${documents
    .map(
      (doc, index) => `
    <button class="arc-option" type="button" data-arc="select" data-index="${index}" aria-pressed="${index === active}" aria-controls="arc-document">
      <span class="arc-option-top"><span class="arc-letter">${letters[index]}</span>
        ${index === chosen ? '<span class="arc-selected">' + icon('check', 14) + ' Chosen</span>' : icon('arrow-up-right', 16)}
      </span>
      <strong>${esc(doc.title)}</strong>
      <span class="arc-summary">${esc(doc.summary)}</span>
    </button>`
    )
    .join('')}</div>`
}

function inputs(round) {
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

function preview(doc, count, reapply) {
  const rows = doc.beats
    .map(
      ({ title, body }) =>
        '<li><strong>' +
        esc(title) +
        '</strong>' +
        (body ? '<div>' + esc(body) + '</div>' : '') +
        '</li>'
    )
    .join('')
  const current = count === 1 ? 'your current Story beat' : 'all ' + count + ' Story beats'
  return `<div class="arc-preview">
    ${
      reapply
        ? `<p>“${esc(doc.title)}” will replace ${current}, including notes and asset links.</p>`
        : `<label class="check"><input type="radio" name="story" value="keep" checked> Keep my beats</label>
           <p>Your current Story will guide the draft using this arc’s source material.</p>
           <label class="check"><input type="radio" name="story" value="replace"> Replace with this arc</label>
           <p>This replaces ${current}, including notes and asset links.</p>`
    }
    <p>Your brief and files will stay.</p>
    <h3>New Story</h3><ol>${rows}</ol>
  </div>`
}

function reader(doc, index, state, pending, projectId) {
  const { round, chosen } = state
  const isChosen = chosen?.round === round.id && chosen?.index === index
  return `<article id="arc-document" class="arc-document" aria-labelledby="arc-document-title">
    <header class="arc-document-head">
      <div>
        <div class="arc-document-kicker">Arc ${letters[index]}${isChosen ? ' · Chosen' : ''}</div>
        <h3 id="arc-document-title">${esc(doc.title)}</h3>
      </div>
      <div class="arc-reader-tools">
        <div class="arc-reader-buttons">
          ${button('download', 'Download .md', 'download')}
          ${isChosen ? button('draft', 'Make draft', 'clapperboard', true, round.stale || pending) : button('choose', 'Choose this arc', 'check', true, round.stale || pending)}
        </div>
        ${!isChosen ? '<small id="arc-choice-cost">Choosing is free.</small>' : ''}
      </div>
    </header>
    <div class="arc-story">
      ${
        isChosen
          ? `<span>${state.storyMode ? 'Your current Story guides the draft. Edit or reorder beats before drafting.' : 'Apply this arc to Story to edit its beats.'}</span>
            <a class="btn" href="#p/${encodeURIComponent(projectId)}/story">${icon('pencil', 16)} Edit Story</a>
            ${button('reapply', state.storyMode === 'replace' ? 'Reapply to Story' : 'Apply to Story', 'refresh-cw', false, round.stale || pending)}`
          : `<span>${state.story?.hasAuthoredBeats ? 'Choose whether to keep your beats or replace them with this arc.' : 'Choosing adds the opening, beats and ending to Story for you to edit.'} Your brief stays the same.</span>`
      }
    </div>
    <div class="arc-document-body">
      ${doc.sections
        .map(
          ({ heading, html }) => `<section class="arc-section">
        <h4>${esc(heading === 'TLDR Summary' ? 'Summary' : heading)}</h4><div>${html}</div>
      </section>`
        )
        .join('')}
    </div>
    ${inputs(round)}
    <div class="arc-document-actions">
      <div class="arc-primary-actions">
        ${button('discuss', 'Discuss this arc', 'message-circle')}
        ${button('refine', round.stale ? 'Propose updated arcs' : 'Refine this arc', 'pencil')}
      </div>
      <details class="arc-more">
        <summary>More options ${icon('chevron-down', 14)}</summary>
        <div>
          ${button('escalate', 'Explore with a stronger model', 'sparkles', false, round.stale)}
          <small id="arc-escalation-cost">A stronger-model run may cost more and starts only with your approval.</small>
          ${button('dismiss', 'Dismiss arc selection', 'x', false, pending || state.dismissed)}
        </div>
      </details>
    </div>
  </article>`
}

function download(doc, index, round) {
  const link = document.createElement('a')
  link.download = round.name + '-arc-' + letters[index] + '.md'
  link.href = URL.createObjectURL(new Blob([doc.markdown], { type: 'text/markdown;charset=utf-8' }))
  link.click()
  setTimeout(() => URL.revokeObjectURL(link.href), 30000)
}

export function mountArcs(
  host,
  { project, roundId, api, toast, compose, changed, updated, promptForm }
) {
  const base = 'arcs/' + encodeURIComponent(project.id)
  const controller = new AbortController()
  let state
  let index = 0
  let pending = false
  let loadId = 0

  function draw() {
    const { round, rounds, chosen, dismissed } = state
    const select = chosen?.round === round?.id ? chosen?.index : undefined
    host.innerHTML = `<section class="arc-workspace">
      <header class="arc-header">
        <div><h2>Story arcs</h2>
          ${round ? `<p>${esc(round.name)}${round.model ? ' · ' + esc(round.model) : ''} · ${esc(when(round.createdAt))}</p>` : ''}
        </div>
        <div class="arc-header-controls">
          ${history(project.id, round, rounds)}
          ${button('reload', 'Refresh arcs', 'refresh-cw', false, pending)}
        </div>
      </header>
      ${
        !round
          ? `<section class="arc-empty">
        <span class="arc-empty-icon">${icon('git-branch', 24)}</span>
        <h3>No story arcs yet</h3>
        <p>Ask for story options based on your footage or transcript.</p>
        ${button('propose', 'Propose story arcs', 'message-circle', true)}
      </section>`
          : `
        ${round.stale ? `<p class="arc-status" role="status">${icon('triangle-alert', 18)} ${esc(round.reason || 'The inputs for this round have changed.')}</p>` : ''}
        ${dismissed ? '<p class="arc-status arc-status-neutral" role="status">Selection dismissed. You can still compare the saved arcs.</p>' : ''}
        ${!round.inputs?.transcript && round.inputs?.sources?.length ? `<p class="arc-evidence">${icon('film', 16)} <span><strong>Visual-only round.</strong> The proposals use sampled frames and may miss events between them. Drafts start muted.</span></p>` : ''}
        ${options(round.documents, index, select)}
        ${
          round.documents[index]
            ? reader(round.documents[index], index, state, pending, project.id)
            : `
          <section class="arc-empty"><h3>Saved arcs are unavailable</h3>
            ${button('propose', 'Propose a new round', 'message-circle', true)}
          </section>`
        }
      `
      }
    </section>`
    changed()
  }

  async function load() {
    const request = ++loadId
    try {
      const result = await api(
        base + (roundId ? '/' + encodeURIComponent(roundId) : ''),
        null,
        controller.signal
      )
      if (controller.signal.aborted || request !== loadId) return
      if (result.round?.id !== state?.round?.id || !result.round?.documents[index]) {
        index = result.chosen?.round === result.round?.id ? (result.chosen?.index ?? 0) : 0
      }
      state = result
      draw()
    } catch (error) {
      if (controller.signal.aborted || request !== loadId) return
      host.innerHTML = `<section class="arc-empty">
        <h2>Arc round unavailable</h2>
        <p role="status">${esc(error.message)}</p>
        ${roundId ? `<a href="${route(project.id)}" class="btn">Latest round ${icon('arrow-right', 16)}</a>` : button('reload', 'Retry', 'refresh-cw')}
      </section>`
      state = undefined
      changed()
    }
  }

  async function decide(action, story) {
    if (pending) return
    pending = true
    loadId++
    draw()
    try {
      const result = await api(base, {
        action,
        round: state.round.id,
        revision: state.revision,
        ...(action === 'choose' && { index, projectRevision: state.story.revision, story })
      })
      if (controller.signal.aborted) return
      state = result
      if (action === 'choose') {
        index = result.chosen.index
        updated(result.story.revision)
      }
      toast(
        action === 'dismiss'
          ? 'Arc selection dismissed'
          : story === 'keep'
            ? 'Arc chosen · Story kept'
            : 'Story beats updated'
      )
    } catch (error) {
      if (controller.signal.aborted) return
      toast(error.message)
      if (error.status === 409) await load()
    } finally {
      pending = false
      if (!controller.signal.aborted && state) {
        draw()
        host
          .querySelector(
            '[data-arc="' + (action === 'choose' && state.chosen ? 'draft' : 'dismiss') + '"]'
          )
          ?.focus()
      }
    }
  }

  const click = (event) => {
    const button = event.target.closest('button[data-arc]')
    if (!button) return
    const reapply = button.dataset.arc === 'reapply'
    const action = reapply ? 'choose' : button.dataset.arc
    if (action === 'reload') return void load()
    const round = state?.round
    const doc = round?.documents[index]
    if (action === 'propose') {
      return void compose(
        'Propose story arcs for this production using my footage or transcript. Ask if you need me to select the material.'
      )
    }
    if (action === 'select') {
      index = Number(button.dataset.index)
      draw()
      host.querySelector('[data-arc="select"][data-index="' + index + '"]')?.focus()
      return
    }
    if (!doc) return
    if (action === 'download') return download(doc, index, round)
    if (action === 'choose' && state.story.hasAuthoredBeats) {
      loadId++
      return promptForm(
        reapply ? 'Replace Story beats?' : 'Choose this arc?',
        preview(doc, state.story.count, reapply),
        reapply ? 'Replace beats' : 'Choose arc',
        (form) => decide('choose', reapply ? 'replace' : form.get('story'))
      )
    }
    if (action === 'choose' || action === 'dismiss') return void decide(action)
    const title = '“' + doc.title + '”'
    const prompts = {
      discuss: 'Let’s discuss ' + title + '. What works here, and what should we reconsider?',
      refine: round.stale
        ? 'The inputs for ' +
          title +
          ' have changed. Check the current footage or transcript and propose a new round.'
        : 'Propose a refined version of ' + title + '. Keep the current round available for comparison.',
      escalate:
        'I’d like to explore a stronger-model pass on ' +
        title +
        '. Explain the expected benefit and ask me for approval before starting it.',
      draft:
        'Make a video draft based on my chosen arc, ' +
        title +
        '. Follow my latest Story edits and beat order. Ask if any material or treatment needs a decision.'
    }
    if (prompts[action]) void compose(prompts[action])
  }

  const selectRound = (event) => {
    if (event.target.dataset.arc === 'history') location.hash = event.target.value
  }
  host.addEventListener('click', click)
  host.addEventListener('change', selectRound)
  host.innerHTML = '<p class="arc-loading" role="status">Loading story arcs…</p>'
  void load()
  return {
    context() {
      if (state?.round?.documents[index])
        return { arc: { round: state.round.id, index, revision: state.revision } }
    },
    close() {
      controller.abort()
      host.removeEventListener('click', click)
      host.removeEventListener('change', selectRound)
    }
  }
}
