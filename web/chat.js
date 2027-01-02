import { confirmQuota } from './quota.js'
import { displayMessage, displayTitle, packMessage, renderFiles } from './chat-files.js'
import { questionPanel } from './chat-questions.js'
import { renderUsage, usageCaption, usageMetrics } from './chat-usage.js'
import { settingsHTML, presetHTML, clientSettings, toolAccess } from './chat-settings.js'
import { draftName } from './deck.js'
import { esc, icon, when } from './ui.js'

const button = (id, label, symbol) =>
  `<button class="icon-btn" type="button" data-chat="${id}" title="${label}" aria-label="${label}">${icon(symbol, 17)}</button>`
const clock = (sec) => Math.floor(sec / 60) + ':' + String(Math.floor(sec % 60)).padStart(2, '0')
const arcUrl = (projectId, round) =>
  /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(round ?? '')
    ? '#p/' + encodeURIComponent(projectId) + '/story/' + round
    : ''
const queueKey = (/^Mac/i.test(navigator.platform) ? '⌘' : 'Ctrl') + ' + Enter'
const admin = (mode) => mode === 'library' || mode === 'project'
const names = {
  library: 'Library',
  project: 'Project',
  story: 'Story',
  direction: 'Style',
  options: 'Compare',
  review: 'Review',
  release: 'Release',
  history: 'History',
  assets: 'Assets'
}

// Two repeats make a seamless loop of three tiny illustrated frames.
// The playhead stays fixed so the indicator never suggests a completion percentage.
const frames = [
  '<rect width="20" height="16" rx="3" fill="#ffccb3"/><circle cx="14" cy="5" r="2" fill="#fff"/><path d="M2 13l6-8 4 5 2-2 4 5Z" fill="#e85926"/>',
  '<rect width="20" height="16" rx="3" fill="#ded6f9"/><rect x="4" y="6" width="12" height="6" rx="1" fill="#8870cb"/><rect x="6" y="4" width="10" height="6" rx="1" fill="white"/>',
  '<rect width="20" height="16" rx="3" fill="#bce6d6"/><path d="M4 7v2m3-4v6m3-8v10m3-8v6m3-4v2" stroke="#28836a" stroke-width="1.7" stroke-linecap="round"/>'
]
const reel = `<svg class="agent-reel" viewBox="0 0 66 26" width="66" height="26" aria-hidden="true">
  <g>${[...frames, ...frames].map((frame, i) => `<g transform="translate(${1 + i * 22} 6)">${frame}</g>`).join('')}</g>
  <path d="M33 5v19" stroke="#fff" stroke-width="3"/><path d="M33 5v19" stroke="#c7380e" stroke-width="1.5"/>
  <path d="M29 1h8l-4 6Z" fill="#c7380e"/></svg>`

// Three cards fold into one while a long-idle conversation is compacted.
const fold = `<svg class="agent-fold" viewBox="0 0 22 18" width="22" height="18" aria-hidden="true">
  <rect class="agent-fold-a" x="2" y="1" width="18" height="4.5" rx="2" fill="#ffccb3"/>
  <rect class="agent-fold-b" x="2" y="6.75" width="18" height="4.5" rx="2" fill="#ded6f9"/>
  <rect class="agent-fold-c" x="2" y="12.5" width="18" height="4.5" rx="2" fill="#bce6d6"/></svg>`
const compactTokens = (n) =>
  n >= 1e6 ? (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M' : Math.round(n / 1000) + 'k'
function idleSpan(minutes) {
  if (minutes < 120) return minutes + ' min'
  const hours = Math.floor(minutes / 60)
  if (hours < 48) return hours + ' h'
  return Math.floor(hours / 24) + ' days'
}
export function compactionLine(c) {
  if (!c || !Number.isSafeInteger(c.idleMinutes)) return ''
  const idle = idleSpan(c.idleMinutes)
  if (c.status === 'running') return 'Compacting after ' + idle + ' idle…'
  if (c.status === 'failed') return 'Could not compact after ' + idle + ' idle · Sent in full'
  const size = Number.isSafeInteger(c.after)
    ? compactTokens(c.before) + ' → ' + compactTokens(c.after) + ' tokens'
    : 'from ' + compactTokens(c.before) + ' tokens'
  return 'Compacted after ' + idle + ' idle · ' + size
}

export function createChat({ api, toast, refresh }) {
  const panel = document.querySelector('#agent-pane')
  const $ = (q) => panel.querySelector(q)
  const notice = document.createElement('button')
  notice.className = 'agent-notice btn'
  notice.hidden = true
  document.body.append(notice)
  let jump
  const drafts = new Map()
  let project,
    page,
    library,
    picked,
    review,
    beat,
    storySurface,
    epoch = 0,
    expanded = false,
    providers = [],
    thread,
    pending,
    live,
    launching,
    publishListener,
    publishingQueue = [],
    threads = [],
    cursor,
    poll,
    upload,
    attachments = [],
    submitting = false,
    toolPermissions = 'allow',
    queued = [],
    answering = false,
    started = 0
  const send = (action, body = {}) => api('chat/' + project.id, { action, ...body })
  panel.innerHTML = `
    <div class="agent-drag" role="separator" aria-label="Resize chat" tabindex="0" aria-orientation="vertical"></div>
    <div class="agent-top"><span class="agent-emblem">${icon('messages-square', 17)}</span><strong>Agent</strong>
    ${button('history', 'Chat history', 'history')}${button('new', 'New chat', 'square-pen')}${button('hide', 'Close chat', 'panel-right-close')}</div>
    <div class="agent-history" hidden></div>
    <details class="agent-usage agent-chat-usage" hidden></details>
    <button class="textlink agent-older" data-chat="older" hidden>Earlier messages</button>
    <div class="agent-feed" tabindex="0" aria-label="Messages"></div>
    <div class="agent-progress" hidden>
      ${reel}${fold}<b role="status"></b><time aria-hidden="true"></time>
      <button type="button" class="btn" data-chat="stop" aria-label="Stop agent" title="Stop agent">${icon('square', 11)} Stop</button>
    </div>
    <div class="agent-permission" hidden></div>
    <div class="agent-question" hidden></div>
    <section class="agent-queue" aria-label="Message queue" hidden>
      <div class="queue-top">
        <button data-chat="fold" aria-expanded="true" aria-controls="queued-items">${icon('list-ordered', 16)} <b></b> ${icon('chevron-down', 14)}</button>
        <button class="textlink" data-chat="resume-queue" aria-label="Resume queue">${icon('play', 13)} Resume</button>
      </div>
      <small role="status"></small>
      <ol id="queued-items"></ol>
    </section>
    <div class="agent-error" role="alert" hidden></div>
    <div class="agent-base">
      <div class="agent-source"><span>${icon('scan', 15)}<b></b></span>${button('clear', 'Clear beat selection', 'x')}${button('copy', 'Copy project context', 'copy')}</div>
      ${presetHTML}
      <div class="agent-switch" role="status" hidden>This conversation uses another provider. <button class="textlink" data-chat="fresh">Start a new chat</button></div>
      <form class="agent-composer">
        <div class="agent-files" hidden></div>
        <small class="agent-file-warning" hidden>Story options cannot use attachments. Remove the files or return to editing the story.</small>
        <textarea rows="3" maxlength="24000" aria-label="Message agent" placeholder="Ask about this production…"></textarea>
        <small class="agent-upload" role="status" hidden></small>
        <div class="agent-controls">
          ${button('attach', 'Attach files', 'paperclip')}
          ${'webkitdirectory' in document.createElement('input') ? button('folder', 'Attach folder', 'folder-plus') : ''}
          <button type="button" class="agent-selected" data-chat="model" aria-label="Chat settings"
            aria-controls="chat-settings" aria-expanded="false" aria-describedby="chat-provider chat-model">
            <b id="chat-provider" data-chat="client"></b><span id="chat-model" data-chat="selection"></span>${icon('sliders-horizontal', 15)}
          </button>
          ${button('queue', 'Queue message', 'list-plus')}
          <button type="submit" class="btn primary" aria-label="Send message" title="Send message">${icon('arrow-up')}</button>
        </div>
      </form>
      ${settingsHTML}
    </div>`
  const field = $('.agent-composer textarea'),
    uploadStatus = $('.agent-upload'),
    fileList = $('.agent-files'),
    feed = $('.agent-feed'),
    history = $('.agent-history'),
    progress = $('.agent-progress'),
    queue = $('.agent-queue'),
    items = $('#queued-items'),
    submitButton = $('.agent-composer [type=submit]'),
    queueButton = $('[data-chat=queue]'),
    stopButton = $('[data-chat=stop]'),
    permission = $('.agent-permission'),
    error = $('.agent-error')
  const question = questionPanel($('.agent-question'), send, showError)
  const settings = clientSettings({
    panel,
    send,
    report: showError,
    onProvider: controls,
    onChoice: (override) => {
      // An explicit return to the preset is a pending change too.
      pending = { override }
    },
    selectPreset: (preset) => api('delegation', { action: 'select', preset, compact: true }),
    reload: () => read(thread?.id ?? null),
    savePermissions: (value) => mutate('set-permissions', { toolPermissions: value })
  })
  const draftKey = (id = thread?.id) => library + '/' + project?.id + '/' + (id || 'new')
  function remember() {
    if (!project) return
    if (field.value || attachments.length || pending)
      drafts.set(draftKey(), { text: field.value, storySurface, attachments, pending })
    else drafts.delete(draftKey())
  }
  function restoreDraft() {
    const draft = drafts.get(draftKey())
    pending = draft?.pending
    field.value = draft?.text ?? ''
    attachments = draft?.attachments || []
    renderFiles(fileList, attachments)
    // Keep the original proposal revision, or the explicit empty context of
    // Make draft. A newly mounted Story may be previewing another option.
    storySurface = draft?.storySurface
    if (storySurface) beat = null
  }
  function showError(text = '') {
    error.textContent = text
    error.hidden = !text
  }
  function snapshot() {
    if (admin(page)) return { page, mode: page }
    return {
      mode: project.mode,
      page,
      ...(page === 'story'
        ? beat
          ? { beatId: beat.id, storyFormat: project.storyFormat }
          : (storySurface ?? review?.())
        : {}),
      ...(['assets', 'release'].includes(page) && picked.size ? { files: [...picked] } : {}),
      ...(page === 'review' ? review?.() : {})
    }
  }
  function context() {
    const toggle = document.querySelector('.agent-toggle')
    if (toggle) {
      toggle.setAttribute('aria-expanded', String(expanded))
      if (live && !expanded)
        toggle.dataset.state = live.question
          ? 'Needs answer'
          : live.approval
            ? 'Needs permission'
            : 'Working'
      else delete toggle.dataset.state
    }
    if (!expanded || !project) return
    const s = snapshot(),
      r = s.review
    const info = admin(page)
      ? [page === 'project' ? 'Project · ' + project.name : 'Library · All projects']
      : [s.mode === 'slides' ? 'Slides' : 'Video', names[page]]
    if (s.storyFormat === 'short') info.push('Shorts')
    if (s.episode) info.push('Part ' + s.episode)
    if (s.storyFormat === 'both') info.push('Long videos and shorts')
    if (s.arc) info.push('Option ' + ['A', 'B', 'C'][s.arc.index])
    if (s.propose) info.push('Proposed options')
    if (beat) info.push(beat.title)
    if (s.files) {
      const file =
        page === 'release' && s.files.length === 1 && project.files.find((f) => f.id === s.files[0])
      info.push(file ? draftName(file) : s.files.length + ' selected')
    }
    if (r) {
      info[1] = draftName(project.files.find((x) => x.id === r.fileId))
      if (r.slide) info.push('Slide ' + r.slide)
      if (r.stage) info.push('Stage ' + r.stage)
      if (r.time != null) info.push(clock(r.time) + (r.end != null ? '–' + clock(r.end) : ''))
      if (r.box) info.push('Box')
      if (s.noteId) info.push('Feedback')
    }
    if (!admin(page)) {
      const active = new Set(
        project.files.filter((f) => f.kind === 'draft' && !f.retired).map((f) => f.id)
      )
      const open = project.notes.filter(
        (n) => active.has(n.fileId) && !n.resolved && !n.addressed
      ).length
      if (open) info.push(open + (open === 1 ? ' open note' : ' open notes'))
    }
    const label = info.join(' · ')
    const el = $('.agent-source b')
    if (el.textContent !== label) {
      el.textContent = label
      el.title = label
    }
    $('[data-chat=clear]').hidden = !beat
    controls()
  }
  function stacking() {
    return !!live || (!!queued.length && !answering)
  }
  function publishingStatus(id) {
    if (live?.publishing?.includes(id)) return 'running'
    if (queued.some((item) => item.publishing?.includes(id))) return 'queued'
    if (publishingQueue.includes(id)) return 'elsewhere'
    return ''
  }
  function controls() {
    const client = providers.find((x) => x.id === settings.provider())
    const choosing = settings.checking()
    const mismatch = !!thread && !!client && client.id !== thread.provider
    const available = !!client?.executable && !mismatch && !choosing
    $('.agent-switch').hidden = !mismatch || thread.provider === 'external' || !!live
    const active = !!live && thread?.provider !== 'external'
    const canType = available || active || choosing
    const stack = stacking()
    const steer = !!live?.steerable
    const full = stack && queued.length >= 12
    settings.lock(!!live || submitting)
    const blocked = submitting || !!upload || !(available || active) || !field.value.trim()
    submitButton.disabled = blocked || (full && !steer)
    queueButton.hidden = !steer
    queueButton.disabled = blocked || full
    queueButton.title = full ? 'Queue full · 12 messages' : 'Queue for the next turn · ' + queueKey
    const action = steer ? 'Send now' : stack ? 'Queue message' : 'Send message'
    if (submitButton.getAttribute('aria-label') !== action) {
      submitButton.setAttribute('aria-label', action)
      submitButton.innerHTML = icon(stack && !steer ? 'list-plus' : 'arrow-up')
    }
    submitButton.title = steer
      ? 'Send to the working agent · Enter'
      : choosing
        ? 'Choosing an agent…'
        : full
          ? 'Queue full · 12 messages'
          : action
    submitButton.hidden = thread?.provider === 'external'
    stopButton.title = queued.length ? 'Stop agent and pause queue' : 'Stop agent'
    $('[data-chat=new]').disabled = $('[data-chat=fresh]').disabled = !!live || submitting || !!upload
    $('[data-chat=history]').disabled = submitting || !!upload
    if (submitting || upload) history.hidden = true
    $('[data-chat=resume-queue]').disabled = submitting || !available
    for (const remove of items.querySelectorAll('button')) remove.disabled = submitting
    field.placeholder = mismatch
      ? 'Start a new chat to use this provider'
      : choosing
        ? 'Choosing an agent…'
        : !available
          ? 'Copy context for your external agent'
          : steer
            ? 'Message the working agent…'
            : full
              ? 'Queue full · Remove a message to add another'
              : answering
                ? 'Answer before the queued messages…'
                : stack
                  ? 'Queue a follow-up with this context…'
                  : 'Message ' + client.name + '…'
    if (thread?.provider === 'external')
      field.placeholder = 'External request · Start a new chat to send a message'
    field.disabled = !canType || thread?.provider === 'external'
    attachmentControls()
  }
  function noInbox() {
    if (page !== 'story' || beat) return false
    const story = storySurface ?? review?.()
    return !!(story?.arc || story?.propose)
  }
  function attachmentControls() {
    const restricted = noInbox()
    for (const b of panel.querySelectorAll('[data-chat=attach], [data-chat=folder]')) {
      b.disabled = field.disabled || submitting || !!upload || restricted
      b.title = restricted
        ? 'Attachments are unavailable for story options'
        : b.getAttribute('aria-label')
    }
    for (const b of fileList.querySelectorAll('button')) b.disabled = submitting || !!upload
    const conflict = restricted && !!attachments.length
    $('.agent-file-warning').hidden = !conflict
    if (conflict) submitButton.disabled = queueButton.disabled = true
  }
  function activityBar() {
    progress.hidden = !live
    if (!live) return
    const waiting = !!(live.approval || live.question)
    const status = waiting
      ? live.question
        ? 'Waiting for you'
        : 'Waiting for permission'
      : live.status === 'Working…' || !live.status
        ? 'Thinking'
        : live.status
    progress.dataset.state = waiting
      ? 'waiting'
      : status === 'Stopping…'
        ? 'stopping'
        : live.compacting
          ? 'compacting'
          : 'running'
    const label = progress.querySelector('b')
    if (label.textContent !== status) label.textContent = label.title = status
    progress.querySelector('time').textContent = clock(Math.max(0, (Date.now() - started) / 1000))
  }
  function foldQueue(folded) {
    items.hidden = folded
    $('[data-chat=fold]').setAttribute('aria-expanded', String(!folded))
  }
  function renderQueue(result, reset) {
    const previous = queued
    queued = result.queue || []
    publishingQueue = result.publishingQueue || []
    answering = !!queued.length && !live && !!result.question
    queue.hidden = !queued.length
    if (!queued.length) {
      items.replaceChildren()
      return
    }
    const paused = !live
    queue.classList.toggle('paused', paused)
    queue.querySelector('b').textContent = (paused ? 'Paused' : 'Up next') + ' · ' + queued.length
    $('[data-chat=resume-queue]').hidden = !paused
    const hint = queue.querySelector('small')
    const message =
      result.queueIssue || (answering ? 'Reply now to answer before resuming the queue.' : '')
    hint.hidden = !message
    if (hint.textContent !== message) hint.textContent = message
    if (reset || !previous.length || queued.length > previous.length)
      foldQueue(!!(live?.approval || live?.question))
    if (!reset && queued.length === previous.length && queued.every((q, i) => q.id === previous[i].id))
      return
    items.innerHTML = queued
      .map(
        (q, i) => `<li data-id="${esc(q.id)}">
      <span>${i + 1}</span><details><summary><b>${displayMessage(q.text, true)}</b><small>${esc(q.context)}</small></summary></details>
      ${button('dequeue', 'Remove queued message ' + (i + 1), 'x')}</li>`
      )
      .join('')
    items.scrollTop = queued.length > previous.length && !reset ? items.scrollHeight : 0
  }
  function configure(result) {
    settings.close()
    restoreDraft()
    if (result.live) pending = undefined
    settings.reset(result.presetState, providers, pending ? pending.override : result.override)
    controls()
  }
  function intro() {
    const ready = providers.some((x) => x.executable)
    const access = toolAccess[toolPermissions]
    const prompt =
      {
        library: 'Organize your library',
        project: 'Plan this project',
        review: 'Review this moment',
        release: 'Prepare your release',
        assets: 'Work with these files',
        direction: 'Refine the style'
      }[page] || 'Shape the story'
    const description =
      page === 'library'
        ? 'Create projects or organize files across your library. Attach files or a folder, then tell the agent where they belong.'
        : page === 'project'
          ? 'Plan the brief, create videos and slide decks, or organize files for <strong>' +
            esc(project.name) +
            '</strong>.'
          : 'Your message includes the current view of <strong>' +
            esc(project.name) +
            '</strong>. The agent can request a marked still when you’re reviewing a draft.'
    const suggestions =
      page === 'library'
        ? ['Help me set up a new project.', 'Suggest how to organize these files.']
        : page === 'project'
          ? ['Help me write the project brief.', 'Plan a video and a companion slide deck.']
          : [
              'What needs my attention?',
              page === 'review'
                ? 'Suggest one change here.'
                : page === 'assets'
                  ? 'How could these fit the story?'
                  : 'Suggest a stronger opening.'
            ]
    return `<div class="agent-intro"><span>${icon('messages-square', 25)}</span>
      <h2>${ready ? esc(prompt) : 'Bring your agent'}</h2>
      <p>${ready ? description : 'Install and sign in to Codex, Claude Code or OpenCode, then reopen Storybench. You can also copy the current context into your external agent.'}</p>
      ${ready ? suggestions.map((x) => `<button type="button" data-chat="suggest">${esc(x)} ${icon('corner-down-left', 14)}</button>`).join('') : '<a href="#agents" class="textlink">Connect agents →</a>'}
      ${ready ? `<small><strong>${access.label}</strong> · ${access.detail} Change this in Chat settings. Only use agents in folders you trust.</small>` : ''}
      <code>${esc(page === 'library' ? library : library + '/' + project.folder)}</code></div>`
  }
  function message(t, agent) {
    const section = document.createElement('section')
    section.dataset.turn = t.id
    section.dataset.model = t.model || ''
    section.innerHTML = `<div class="agent-compaction" hidden>${fold}<span></span></div><div class="agent-user"><small>${esc(t.context)}</small>${displayMessage(t.message)}</div><h4>${esc(agent || 'External MCP')}${t.model ? ' · ' + esc(t.model) : ''}${t.effort ? ' · ' + esc(t.effort) : ''}</h4><div class="agent-workers"></div><div class="agent-exchanges"></div><div class="agent-answer"></div><div class="agent-arc-result" hidden></div><p></p><details class="agent-usage"></details>`

    reply(section, t)
    return section
  }
  function quietWorker(card, job, quietState, active) {
    const quiet = card.querySelector('.agent-worker-quiet')
    const wasQuiet = !quiet.hidden
    const minutes = quietState?.minutes
    const visible = active && !job.finished && Number.isInteger(minutes) && minutes > 0
    const stop = card.querySelector('.agent-worker-details [data-chat="cancel-worker"]')
    if (stop && stop.hidden !== visible) stop.hidden = visible
    const detail = card.querySelector('.agent-worker-detail')
    if (detail && detail.hidden !== visible) detail.hidden = visible
    if (!visible && !wasQuiet) return
    const announcement = card.querySelector('.agent-worker-announcement')
    if (visible) {
      const age = 'No progress reported for about ' + minutes + (minutes === 1 ? ' minute' : ' minutes')
      const ageLabel = quiet.querySelector('strong')
      if (ageLabel.textContent !== age) ageLabel.textContent = age
      const last = quiet.querySelector('small')
      const activity = typeof job.detail === 'string' ? job.detail.trim() : ''
      const label = activity && activity !== job.status ? 'Last reported activity · ' + activity : ''
      if (last.textContent !== label) last.textContent = label
      if (last.hidden !== !label) last.hidden = !label
      if (!wasQuiet) announcement.textContent = age + '. Storybench is still waiting for this worker.'
    } else {
      if (quiet.contains(document.activeElement))
        card.querySelector('summary').focus({ preventScroll: true })
      announcement.textContent = ''
    }
    if (wasQuiet !== visible) quiet.hidden = !visible
  }
  function workerCards(section, workers, active) {
    const target = section.querySelector('.agent-workers')
    for (const [index, { quiet, ...job }] of workers.entries()) {
      let card = target.children[index]
      if (!card) {
        card = document.createElement('div')
        card.className = 'agent-worker'
        card.innerHTML = `<details class="agent-worker-details"></details>
          <div class="agent-worker-quiet" hidden>
            <header>${icon('clock-3', 15)}<strong></strong></header>
            <p>Storybench is still waiting for this worker.</p>
            <small hidden></small>
            <div class="agent-worker-quiet-actions">
              <button type="button" class="btn" data-chat="keep-waiting">Keep waiting</button>
              <button type="button" class="btn" data-chat="cancel-worker">Stop worker</button>
            </div>
          </div>
          <span class="agent-worker-announcement" role="status"></span>`
        target.append(card)
      }
      const signature = JSON.stringify(job)
      if (card.signature === signature) {
        quietWorker(card, job, quiet, active)
        continue
      }
      card.signature = signature
      card.dataset.worker = job.workerId ?? ''
      card.dataset.status = job.status
      const provider = providers.find((p) => p.id === job.provider)?.name || job.provider
      const model = job.usage?.models?.join(', ') || job.usage?.model || job.model || provider
      const stage =
        job.iterationId &&
        {
          research: job.scope === 'arcs' ? 'Story options' : 'Transcript',
          design: 'Design',
          bulk: 'Assembly',
          review: 'Output QA'
        }[job.role]
      const name = [stage, model, job.effort].filter(Boolean).join(' · ')
      const summary = job.iterationId
        ? [job.render, job.scope, job.briefReused && 'brief reused'].filter(Boolean).join(' · ')
        : job.task
      const waiting = job.status === 'Queued' && job.detail
      const round = job.arcRound ?? job.info?.arcRound
      const url = arcUrl(project.id, round)
      const arcLink = url
        ? `<a class="agent-worker-arcs" href="${url}">${icon('git-branch', 14)} Open story options ${icon('arrow-up-right', 13)}</a>`
        : ''
      card.querySelector('.agent-worker-details').innerHTML =
        `<summary><b>${esc(name)}</b><span>${esc(job.status)}</span><small>${esc(summary)}</small>
      ${waiting ? '<small>' + esc(job.detail) + '</small>' : ''}
      ${job.usage || job.finished ? `<small class="agent-worker-usage">${usageCaption(job.usage)}</small>` : ''}${arcLink}</summary><div>
      <strong>${esc(provider)} · ${esc(job.role)}</strong>
      ${job.reuse ? '<small>' + esc(String(job.reuse.reused)) + ' of ' + esc(String(job.reuse.total)) + ' segments reused · ' + esc(String(job.reuse.encoded)) + ' encoded</small>' : ''}
      ${job.reviewFrames ? '<small>' + job.reviewFrames.length + ' output frames sampled</small>' : ''}
      <div>${esc(job.task)}</div>
      ${job.detail && !waiting ? '<small class="agent-worker-detail">' + esc(job.detail) + '</small>' : ''}
      ${job.report ? '<pre>' + esc(job.report) + '</pre>' : ''}
      ${job.usage ? usageMetrics(job.usage) : job.finished ? '<small>Usage unavailable</small>' : ''}
      ${job.finished ? '' : '<button type="button" class="textlink" data-chat="cancel-worker">Stop worker</button>'}
      </div>`
      quietWorker(card, job, quiet, active)
    }
  }
  function compaction(section, c) {
    const line = section.querySelector('.agent-compaction')
    const label = compactionLine(c)
    line.hidden = !label
    if (!label) return
    const state = c.status === 'running' ? 'running' : c.status === 'failed' ? 'failed' : 'done'
    if (line.dataset.state !== state) line.dataset.state = state
    const span = line.querySelector('span')
    if (span.textContent !== label) span.textContent = label
  }
  // Show each message sent during the turn where the agent received it.
  function answer(target, { reply, steers = [] }) {
    if (!steers.length) {
      if (target.textContent !== reply) target.textContent = reply
      return
    }
    const parts = []
    let from = 0
    for (const steer of steers) {
      const at = steer.at === undefined ? reply.length : Math.max(from, Math.min(steer.at, reply.length))
      parts.push({ text: reply.slice(from, at).trim() }, { steer })
      from = at
    }
    parts.push({ text: reply.slice(from).trim() })
    if (target.childElementCount !== parts.length) target.replaceChildren()
    for (const [index, { text, steer }] of parts.entries()) {
      let part = target.children[index]
      if (!part) {
        part = document.createElement('div')
        target.append(part)
      }
      if (steer) {
        const state = steer.id + (steer.at === undefined ? ' waiting' : '')
        if (part.dataset.steer === state) continue
        part.dataset.steer = state
        part.className = 'agent-steer'
        part.innerHTML = `<small>${steer.at === undefined ? 'Sending · The agent gets this at its next step' : esc(steer.context)}</small>${displayMessage(steer.text)}`
      } else if (part.textContent !== text) part.textContent = text
      part.hidden = !steer && !text
    }
  }
  function reply(section, t) {
    compaction(section, t.compaction)
    if (t.workers) workerCards(section, t.workers, t.id === live?.id)
    const round = t.arcRound ?? (live?.id === t.id ? live.arcRound : undefined)
    const url = arcUrl(project.id, round)
    if (url && section.dataset.arcRound !== round) {
      section.dataset.arcRound = round
      const result = section.querySelector('.agent-arc-result')
      result.hidden = false
      result.innerHTML = `<a href="${url}">${icon('git-branch', 15)} Open proposed options ${icon('arrow-up-right', 13)}</a>`
    }
    if (t.questions?.length) {
      const exchanges = section.querySelector('.agent-exchanges')
      for (const q of t.questions.slice(exchanges.childElementCount)) {
        const card = document.createElement('details')
        card.innerHTML = `<summary>${esc(q.source || 'Question')} · ${q.answers ? 'Answered' : 'Skipped'}</summary><div>${esc(q.prompt)}${q.answers ? '\n\n' + esc(q.answers.join('\n')) : ''}</div>`
        exchanges.append(card)
      }
    }
    answer(section.querySelector('.agent-answer'), t)
    const failure = section.querySelector(':scope > p')
    failure.hidden = !t.error
    failure.textContent = t.error || ''
    renderUsage(section.querySelector('.agent-usage'), t.usageTotals, {
      label: 'Turn usage',
      external: thread?.provider === 'external',
      model: t.usage?.models?.join(', ') || t.usage?.model || section.dataset.model
    })
  }
  function renderTurns(turns, reset) {
    if (!turns.length) feed.innerHTML = intro()
    else {
      const agent = providers.find((x) => x.id === thread?.provider)?.name
      // A queued transition returns the most recent window. Preserve earlier
      // messages the creator has already loaded above the first matching turn.
      let offset = reset ? -1 : [...feed.children].findIndex((x) => x.dataset.turn === turns[0].id)
      if (offset < 0) {
        feed.replaceChildren()
        offset = 0
      }
      for (const [index, t] of turns.entries()) {
        let section = feed.children[offset + index]
        if (!section) {
          section = message(t, agent)
          feed.append(section)
        }
        reply(section, t)
      }
    }
  }
  function draw(result, reset = false) {
    const pinned = reset || feed.scrollHeight - feed.clientHeight - feed.scrollTop < 65
    toolPermissions = result.toolPermissions ?? toolPermissions
    settings.setPermissions(toolPermissions)
    if (result.providers) providers = result.providers
    threads = result.threads
    const wasRunning = live
    live = result.live
    if (!live || live.id !== wasRunning?.id) {
      stopButton.disabled = false
      started = live?.started || Date.now()
    }
    thread = threads.find((t) => t.id === result.current)
    const usage = $('.agent-chat-usage')
    usage.hidden = !thread
    if (reset) usage.open = false
    if (result.usageTotals)
      renderUsage(usage, result.usageTotals, {
        label: 'Chat usage',
        external: thread?.provider === 'external',
        chat: true,
        acceptedCut: result.acceptedCut,
        busy: !!live
      })
    cursor = result.key
    if (reset) configure(result)
    if (result.delta && feed.lastElementChild?.dataset.turn === result.delta.id) {
      reply(feed.lastElementChild, result.delta)
    }
    if (result.turns || !thread) {
      const first = feed.firstElementChild
      renderTurns(result.turns || [], reset)
      if (
        !thread ||
        reset ||
        first !== feed.firstElementChild ||
        result.turns?.[0]?.id === first?.dataset.turn
      )
        $('.agent-older').hidden = !result.older
    }
    const ask = live?.approval
    activityBar()
    question(live)
    renderQueue(result, reset)
    publishListener?.()
    const waiting = live?.question || live?.approval
    const previouslyWaiting = wasRunning?.question || wasRunning?.approval
    if (queued.length && !reset && !!waiting !== !!previouslyWaiting) foldQueue(!!waiting)
    if (ask?.id !== permission.dataset.request) {
      permission.replaceChildren()
      if (ask) {
        permission.dataset.request = ask.id
        permission.innerHTML = `<strong>${esc(ask.title)}</strong><pre>${esc(ask.detail)}</pre><div class="actions"><button class="btn" data-chat="deny">Deny</button><button class="btn primary" data-chat="allow">Allow once</button></div>`
      } else delete permission.dataset.request
    }
    permission.hidden = !ask
    if (notice.dataset.project === project.id && (expanded || !(ask || live?.question)))
      notice.hidden = true
    controls()
    if (pinned) feed.scrollTop = feed.scrollHeight
    if (wasRunning && wasRunning.id !== live?.id) {
      // The response can already contain the next queued turn. Use only
      // the proposal produced by the turn that just finished.
      const completed =
        result.delta?.id === wasRunning.id
          ? result.delta
          : result.turns?.find((turn) => turn.id === wasRunning.id)
      const worker = completed?.workers?.find((job) => job.arcRound || job.info?.arcRound)
      refresh(
        project.id,
        completed?.arcRound ?? wasRunning.arcRound ?? worker?.arcRound ?? worker?.info?.arcRound
      )
    }
    clearTimeout(poll)
    if (live) poll = setTimeout(() => read(live.chat, false), 400)
    context()
  }
  async function read(id, reset = true, fresh = false) {
    const token = ++epoch
    clearTimeout(poll)
    if (reset) {
      remember()
      field.disabled = true
      showError()
      history.hidden = true
      settings.close()
    }
    try {
      const data = await send('read', { id, since: reset ? undefined : cursor })
      if (token !== epoch) return
      if (data.live && id !== undefined && id !== data.live.chat) return read(data.live.chat)
      if (fresh) {
        const source = drafts.get(draftKey())
        const target = drafts.get(draftKey(null))
        if (source && !target) {
          drafts.set(draftKey(null), source)
          drafts.delete(draftKey())
        } else if (target) {
          target.pending = { override: settings.override() }
          if (source) source.pending = undefined
        }
      }
      showError()
      draw(data, reset)
      return true
    } catch (e) {
      if (token !== epoch) return
      showError(e.message)
      if (live) poll = setTimeout(() => read(live.chat, false), 1500)
    }
  }
  function open(id = thread?.id ?? (field.value || attachments.length || pending ? null : undefined)) {
    expanded = true
    document.body.classList.add('with-agent')
    panel.hidden = false
    context()
    if (!submitting) return read(id)
  }
  function hide() {
    expanded = false
    panel.hidden = true
    document.body.classList.remove('with-agent')
    context()
  }
  function bind(p, tab, root, selection, getReview) {
    const switched = p?.id !== project?.id || root !== library
    if (switched) {
      remember()
      epoch++
      clearTimeout(poll)
      settings.cancel()
      thread = live = cursor = pending = undefined
      question(null)
      queued = []
      publishingQueue = []
      launching = undefined
      answering = false
      queue.hidden = true
      items.replaceChildren()
      submitting = false
      feed.replaceChildren()
      $('.agent-chat-usage').hidden = true
      $('.agent-older').hidden = true
      field.value = ''
      attachments = []
      storySurface = undefined
      history.hidden = permission.hidden = progress.hidden = true
      showError()
      uploadStatus.hidden = true
      upload = null
      if (!p || admin(page) || admin(p.mode)) hide()
    }
    project = p
    page = admin(p?.mode) ? p.mode : tab
    library = root
    picked = selection
    review = getReview
    beat =
      !switched && page === 'story'
        ? (p.storyFormat === 'short' ? p.shortBeats : p.beats)?.find((b) => b.id === beat?.id)
        : null
    if (!project) return
    panel.setAttribute('aria-label', (names[page] && admin(page) ? names[page] : 'Production') + ' chat')
    const copy = $('[data-chat=copy]')
    copy.title = page === 'library' ? 'Copy library context' : 'Copy project context'
    copy.setAttribute('aria-label', copy.title)
    $('.agent-top strong').textContent = project.name
    if (switched) restoreDraft()
    if (jump === project.id) {
      jump = null
      open()
      return
    }
    if (!expanded) {
      context()
      return
    }
    if (switched) read(field.value || attachments.length || pending ? null : undefined)
    else if (!thread && !live) feed.innerHTML = intro()
    context()
  }
  async function mutate(action, body, success) {
    if (submitting) return
    // An overlapping poll must never overwrite a fresh queue or consume the
    // sequence number while an acknowledgement is in flight.
    clearTimeout(poll)
    const token = ++epoch
    submitting = true
    showError()
    controls()
    try {
      if (action === 'send' || action === 'resume-queue') {
        await settings.ready()
        if (token !== epoch) return
        if (!settings.selection() || settings.checking())
          throw Error('Check the provider and model in Chat settings before sending.')
        body.expected = settings.selection()
        body.override = settings.override()
      }
      let result
      try {
        result = await send(action, body)
      } catch (error) {
        if (error.status !== 429 || !['send', 'resume-queue'].includes(action)) throw error
        if (token !== epoch || !(await confirmQuota(error.message)) || token !== epoch) return
        result = await send(action, { ...body, allowOverQuota: true })
      }
      if (token !== epoch) return
      if (action === 'set-permissions') {
        toolPermissions = result.toolPermissions
        if (!thread && !live) feed.innerHTML = intro()
        return
      }
      if (action === 'send' || action === 'resume-queue') pending = undefined
      success?.()
      draw(result)
    } catch (e) {
      if (token === epoch) {
        showError(e.message)
        if (e.status === 409 && !live && ['send', 'resume-queue'].includes(action)) {
          // A second tab may have sent a turn or edited the active preset.
          // Re-read both before retrying and keep this tab's draft.
          submitting = false
          const ok = await read(thread?.id ?? null)
          if (ok) showError(e.message)
          return
        }
        if (live) poll = setTimeout(() => read(live.chat, false), 1500)
      }
    } finally {
      if (token === epoch) {
        if (action === 'set-permissions') settings.setPermissions(toolPermissions)
        submitting = false
        controls()
      }
    }
  }
  function chooseFiles(folder) {
    if (upload || field.disabled || submitting || noInbox()) return
    const key = draftKey()
    const picker = document.createElement('input')
    picker.type = 'file'
    picker.multiple = true
    if (folder) picker.webkitdirectory = true
    picker.onchange = () => {
      if (key === draftKey()) void attach([...picker.files])
    }
    picker.click()
  }

  async function attach(files) {
    if (!files.length || upload || field.disabled || submitting || noInbox()) return
    if (files.length + attachments.length > 100) return showError('Choose up to 100 files at a time.')
    const additions = files.map((file) => ({
      name: file.webkitRelativePath || file.name,
      id: '0'.repeat(36)
    }))
    if (packMessage(field.value, [...attachments, ...additions]).length > field.maxLength)
      return showError('The file list would fill your message. Choose fewer files or shorten your text.')
    const batch = { key: draftKey(), id: project.id }
    const rejected = []
    upload = batch
    showError()
    uploadStatus.hidden = false
    controls()
    try {
      for (const [i, file] of files.entries()) {
        uploadStatus.textContent = 'Adding ' + (i + 1) + ' of ' + files.length + ' to the inbox…'
        let item
        try {
          item = await api('inbox/' + batch.id + '?name=' + encodeURIComponent(file.name), file)
        } catch (e) {
          if (upload !== batch || batch.key !== draftKey()) return
          if (e.status !== 400) throw e
          rejected.push(file.name + ' · ' + e.message)
          continue
        }
        if (upload !== batch || batch.key !== draftKey()) return
        attachments.push({ name: additions[i].name, id: item.id })
        remember()
      }
      if (rejected.length) showError('Skipped ' + rejected.length + ' · ' + rejected.join(' · '))
      if (expanded) field.focus()
    } catch (e) {
      if (upload === batch) showError(e.message)
    } finally {
      if (upload === batch) {
        upload = null
        uploadStatus.hidden = true
        renderFiles(fileList, attachments)
        controls()
      }
    }
  }

  async function submit(e, later) {
    e.preventDefault()
    const control = later ? queueButton : submitButton
    if (!field.value.trim() || submitting || field.disabled || control.disabled) return
    await sendMessage(field.value, snapshot(), later)
  }
  async function sendMessage(text, surface, later) {
    const steer = !!live?.steerable && !surface.publishing && !later
    const stack = stacking() || (surface.publishing && queued.length)
    const message = surface.publishing ? text : packMessage(text, attachments)
    if (message.length > field.maxLength)
      return showError('The message and attachments are too long. Shorten it or remove a few files.')
    const body = { id: thread?.id, text: message, surface }
    if (steer) body.turn = live.id
    else if (!stack) body.last = feed.lastElementChild?.dataset.turn
    await mutate(steer ? 'steer' : stack ? 'queue' : 'send', body, () => {
      if (!stack) settings.close()
      if (!surface.publishing) {
        drafts.delete(draftKey())
        attachments = []
        renderFiles(fileList, attachments)
        if (field.value === text) {
          field.value = ''
          storySurface = undefined
        }
      }
    })
  }
  $('.agent-composer').onsubmit = (e) => submit(e)
  panel.ondrop = (e) => {
    e.stopPropagation()
    if (!e.dataTransfer.types.includes('Files')) return
    e.preventDefault()
    if ([...e.dataTransfer.items].some((item) => item.webkitGetAsEntry?.()?.isDirectory))
      return showError('Use Attach folder to select a folder.')
    void attach([...e.dataTransfer.files])
  }
  field.oninput = () => {
    if (field.value && page === 'story' && !beat) storySurface ??= review?.()
    if (!field.value && storySurface) {
      storySurface = undefined
      context()
    }
    controls()
  }
  field.onkeydown = (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return
    submit(e, (e.ctrlKey || e.metaKey) && !queueButton.hidden)
  }
  panel.onkeydown = (e) => {
    e.stopPropagation()
    if (e.key === 'Escape') hide()
  }
  panel.onclick = async (e) => {
    const el = e.target.closest('[data-chat]')
    if (!el) return
    const action = el.dataset.chat
    try {
      if (action === 'attach' || action === 'folder') return chooseFiles(action === 'folder')
      if (action === 'detach' || action === 'detach-all') {
        if (submitting || upload) return
        showError()
        if (action === 'detach-all') attachments = []
        else attachments.splice(Number(el.dataset.index), 1)
        renderFiles(fileList, attachments)
        remember()
        controls()
        field.focus()
        return
      }
      if (action === 'mark-cut' || action === 'clear-cut') {
        const id = thread.id
        await send(action, { id, last: feed.lastElementChild?.dataset.turn })
        if (thread?.id === id) await read(id, false)
        return
      }
      if (action === 'usage-report') {
        const report = await send(action)
        const link = document.createElement('a')
        link.href = URL.createObjectURL(
          new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' })
        )
        link.download = 'storybench-usage-' + report.project + '.json'
        link.click()
        setTimeout(() => URL.revokeObjectURL(link.href), 30000)
        return
      }
      if (action === 'older') {
        el.disabled = true
        const first = feed.firstElementChild
        try {
          const result = await send('older', { id: thread.id, before: first.dataset.turn })
          if (feed.firstElementChild === first) {
            const height = feed.scrollHeight
            const agent = providers.find((p) => p.id === thread.provider)?.name
            feed.prepend(...result.turns.map((t) => message(t, agent)))
            feed.scrollTop += feed.scrollHeight - height
            el.hidden = !result.older
          }
        } finally {
          el.disabled = false
        }
      }
      if (action === 'queue') return submit(e, true)
      if (action === 'fold') foldQueue(!items.hidden)
      if (action === 'dequeue')
        return mutate('dequeue', { id: thread.id, queueId: el.closest('li').dataset.id })
      if (action === 'resume-queue')
        return mutate('resume-queue', {
          id: thread.id,
          last: feed.lastElementChild?.dataset.turn
        })
      if (action === 'hide') hide()
      if (action === 'clear') {
        beat = null
        context()
      }
      if (action === 'suggest') {
        if (upload) return
        const suggestion = el.textContent.trim()
        if (!field.value.includes(suggestion)) {
          const text = field.value ? suggestion + '\n\n' + field.value : suggestion
          if (text.length > field.maxLength) return showError('The message draft is full.')
          field.value = text
        }
        storySurface = undefined
        context()
        field.focus()
        controls()
      }
      if (action === 'new' || action === 'fresh') {
        beat = null
        await read(null, true, action === 'fresh')
      }
      if (action === 'history') {
        history.hidden = !history.hidden
        history.innerHTML =
          threads
            .map(
              (t) =>
                `<div><button data-chat="resume" data-id="${t.id}" ${live || submitting ? 'disabled' : ''}><b>${displayTitle(t.title)}</b><small>${esc(t.provider)} · ${when(t.updated)}</small></button>${live || submitting ? '' : button('delete', 'Delete chat', 'trash-2')}</div>`
            )
            .join('') || '<p>No previous chats here.</p>'
      }
      if (action === 'resume') await read(el.dataset.id)
      if (
        action === 'delete' &&
        confirm('Delete this Storybench chat? Your files and the CLI’s own history will stay.')
      ) {
        const id = el.previousElementSibling.dataset.id
        const token = epoch
        await send('delete', { id })
        if (token === epoch) {
          drafts.delete(draftKey(id))
          await read()
        }
      }
      if (action === 'copy') {
        const request = send('brief', { surface: snapshot() })
        await navigator.clipboard.write([
          new ClipboardItem({
            'text/plain': request.then(({ brief }) => new Blob([brief], { type: 'text/plain' }))
          })
        ])
        toast(page === 'library' ? 'Library context copied' : 'Project context copied')
      }
      if (action === 'keep-waiting' || action === 'cancel-worker') {
        const workerId = el.closest('.agent-worker')?.dataset.worker
        if (!live || !workerId) return
        if (action === 'keep-waiting') {
          if (el.getAttribute('aria-disabled') === 'true') return
          el.setAttribute('aria-disabled', 'true')
          try {
            await send(action, { turn: live.id, workerId })
          } catch (error) {
            // A worker can finish while this acknowledgment is in flight.
            if (![404, 409].includes(error.status)) throw error
          } finally {
            el.removeAttribute('aria-disabled')
          }
          return
        }
        el.disabled = true
        await send(action, { turn: live.id, workerId })
      }
      if (['stop', 'allow', 'deny'].includes(action)) {
        el.disabled = true
        await send(action === 'stop' ? 'stop' : 'approve', {
          turn: live.id,
          request: permission.dataset.request,
          allow: action === 'allow'
        })
      }
    } catch (e) {
      el.disabled = false
      showError(e.message)
    }
  }
  const divider = $('.agent-drag')
  function resize(px) {
    const width = Math.max(326, Math.min(px, 620))
    document.body.style.setProperty('--chat-width', width + 'px')
    localStorage.setItem('storybench.chat.width', String(width))
  }
  resize(Number(localStorage.getItem('storybench.chat.width')) || 388)
  divider.onpointerdown = (e) => divider.setPointerCapture(e.pointerId)
  divider.onpointermove = (e) => {
    if (divider.hasPointerCapture(e.pointerId)) resize(innerWidth - e.clientX)
  }
  divider.onkeydown = (e) => {
    if (['ArrowLeft', 'ArrowRight'].includes(e.key))
      resize(panel.offsetWidth + (e.key === 'ArrowLeft' ? 20 : -20))
  }
  return {
    bind,
    context,
    async compose(text, surface = {}) {
      const current = project?.id
      const tab = page
      if (!current) return
      if (!expanded) await open()
      if (project?.id !== current || page !== tab) return
      const draft = field.value
      if (!draft.endsWith(text)) {
        const next = draft ? draft + '\n\n' + text : text
        if (next.length > field.maxLength) return toast('The message draft is full.')
        field.value = next
      }
      if (page === 'story') {
        beat = null
        // Make draft always follows the editor, even with a pitch still in view.
        storySurface = surface
        context()
      }
      remember()
      controls()
      field.focus()
      field.setSelectionRange(field.value.length, field.value.length)
    },
    watchPublishing(id, changed) {
      let previous
      publishListener = () => {
        const status = publishingStatus(id) || (launching?.includes(id) ? 'starting' : '')
        if (previous !== status) changed(status)
        previous = status
      }
      publishListener()
      return () => {
        publishListener = undefined
      }
    },
    async publish(files, { newChat = false } = {}) {
      const current = project.id
      if (launching) return
      if (submitting) return toast('Wait for your last message to send, then launch the agent again.')
      if (newChat && upload) return toast('Finish attaching files before starting a new chat.')
      launching = files
      publishListener?.()
      try {
        if (newChat) {
          if (!(await open(null))) return
          // A live run takes precedence over a new chat. Never queue this on the cut.
          if (thread || live)
            return showError(
              'Wait for the agent to finish, then start a new chat and choose Generate Publish Info.'
            )
        } else if (!expanded && !(await open())) return
        if (current !== project?.id || page !== 'release') return
        if (files.some(publishingStatus)) return toast('Publish info is already in progress.')
        if (field.disabled || thread?.provider === 'external')
          return showError(
            'Connect a local agent or start a new chat, then launch again. Your release is saved.'
          )
        const text =
          'Complete the titles, description and thumbnails for ' +
          (files.length === 1 ? 'this release.' : 'these releases.') +
          ' Use Canva when connected unless I explicitly asked to skip it. With Canva, save images and the edit link. Keep my edits. Build editable pages in Canva without Canva AI or document imports.'
        await sendMessage(text, { mode: 'video', page: 'release', files, publishing: true })
      } finally {
        if (launching === files) {
          launching = undefined
          publishListener?.()
        }
      }
    },
    syncPreset(state) {
      if (
        project &&
        expanded &&
        !live &&
        !submitting &&
        !settings.checking() &&
        state &&
        (state.revision !== settings.revision() || settings.retryQuota())
      ) {
        showError()
        settings.preview(state)
      }
    },
    activity(ids, projects, questions = []) {
      const match = projects.find(
        (p) =>
          (ids.includes(p.id) || questions.includes(p.id)) &&
          !(project?.id === p.id && expanded && (live?.approval || live?.question))
      )
      notice.hidden = !match
      if (!match) return
      notice.dataset.project = match.id
      notice.textContent =
        (questions.includes(match.id) ? 'Answer question · ' : 'Review permission · ') + match.name
      notice.onclick = () => {
        notice.hidden = true
        if (project?.id === match.id) {
          remember()
          thread = undefined
          pending = undefined
          field.value = ''
          attachments = []
          open()
        } else {
          jump = match.id
          location.hash = match.id === 'library' ? 'home' : 'p/' + match.id
        }
      }
    },
    toggle() {
      if (expanded) hide()
      else open()
    },
    beat(item) {
      storySurface = undefined
      beat = item
      if (!expanded) open()
      context()
      field.focus()
    }
  }
}
