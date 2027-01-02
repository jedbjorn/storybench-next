import { paint } from './changes.js'
import { esc, icon } from './ui.js'
import { deckActions, draftName, isDeck, mountDeck, reviewFiles } from './deck.js'
import {
  isVideo,
  isImage,
  isPdf,
  tool,
  stamp,
  headerTime,
  fitViewport,
  mountVideo,
  mountSlides
} from './review-media.js'

// Only transient player positions and unfinished notes stay in this tab.
const sessions = new Map()

function drawBox(plane, box) {
  const shape = document.createElement('span')
  shape.className = 'rv-box'
  for (const [key, css] of Object.entries({ x: 'left', y: 'top', w: 'width', h: 'height' })) {
    shape.style[css] = box[key] * 100 + '%'
  }
  plane.append(shape)
}

function rectangle(a, b) {
  const x = Math.min(a.x, b.x),
    y = Math.min(a.y, b.y)
  return { x, y, w: Math.max(a.x, b.x) - x, h: Math.max(a.y, b.y) - y }
}

export function mountReview(el, ctx) {
  const { mode } = ctx
  let { project } = ctx
  let file = project.files.find((f) => f.id === ctx.fileId)
  const retired = !!file.retired
  let files = reviewFiles(project, mode, retired)
  const supported = (f) => isDeck(f) || isVideo(f) || isImage(f) || isPdf(f)
  const slides = mode === 'slides'
  const $ = (sel) => el.querySelector(sel)
  const control = (key) => $(`[data-rv="${key}"]`)
  const formatHint = slides
    ? 'Upload a PDF or numbered slide images, or ask your agent to build a live presentation.'
    : 'Use a local MP4 or WebM preview.'
  const deck = isDeck(file)
  function toolbar() {
    const previous = project.files.find((f) => f.id === file.previousId && !f.missing)
    const successor = project.files.find((f) => f.previousId === file.id && !f.missing)
    const related = (other, label, glyph) =>
      other
        ? `<a class="icon-btn" href="#p/${project.id}/review/${esc(other.id)}" aria-label="${label}" title="${label} · ${esc(draftName(other))}">${icon(glyph, 17)}</a>`
        : ''
    const pending = new Map()
    for (const n of project.notes)
      if (!n.resolved && !retired) pending.set(n.fileId, (pending.get(n.fileId) || 0) + 1)
    return `<div class="rv-toolbar${deck ? ' rv-deck-toolbar' : ''}">
    <div class="rv-versions">${icon('history', 17)}
        <select aria-label="Draft version">
          ${files.map((f, i) => `<option value="${esc(f.id)}" ${f.id === file.id ? 'selected' : ''}>${esc(draftName(f))}${isDeck(f) ? ' · Live deck' : ''}${!retired && i === 0 && files.length > 1 ? ' · Latest' : ''}${pending.has(f.id) ? ' · ' + pending.get(f.id) + ' open' : ''}</option>`).join('')}
        </select>
    </div>
      ${related(previous, 'Previous version', 'circle-arrow-left')}
      ${related(successor, 'Next version', 'circle-arrow-right')}
    <button class="btn" data-state-file="${esc(file.id)}">${icon(retired ? 'rotate-ccw' : 'archive', 15)} ${retired ? 'Restore' : 'Retire'}</button>
    <button class="btn" data-do="edit-file" data-id="${esc(file.id)}">${icon('pencil', 15)} Edit details</button>
      ${
        deck
          ? deckActions(file)
          : `<button ${retired ? 'hidden' : ''} class="btn primary" data-do="release" data-id="${esc(file.id)}" aria-label="Copy to Release" title="Copy to Release">${icon('package-plus', 16)} Copy to Release</button>
    <a class="btn" aria-label="Download draft" title="Download draft" href="${esc(ctx.media(file))}" download="${esc(file.name)}">${icon('download', 16)}</a>`
      }
    </div>`
  }
  const video = isVideo(file)
  const session = (!retired && sessions.get(file.id)) || {
    time: 0,
    slide: 1,
    draft: '',
    resolved: false
  }
  if (!retired) sessions.set(file.id, session)
  let notes = project.notes.filter((n) => n.fileId === file.id)
  let anchored = notes.filter((n) => !n.fromFileId)
  el.innerHTML =
    toolbar() +
    `<section class="rv-layout${deck ? ' rv-live' : ''}">
    <div class="rv-left">
      ${anchored.some((n) => n.createdAt < file.changedAt) ? '<p class="rv-warning">This file changed on disk. Check earlier notes against the new content.</p>' : ''}
      <div class="rv-player" tabindex="0" aria-label="Draft player">
        <div class="rv-stage">
          <div class="rv-frame">
            <div class="review-overlay" aria-hidden="true"></div>
          </div>
          <div class="rv-status" role="status">Opening draft…</div>
        </div>
        <div class="rv-player-bar"><div class="rv-transport"></div>${tool('expand', 'Full screen', 'maximize')}</div>
      </div>
      <div class="rv-markup" ${retired ? 'hidden' : ''}>
        <button class="btn" data-rv="box" aria-pressed="false" disabled>${icon('square-dashed', 16)} Draw box</button>
        ${video ? `<button class="btn" data-rv="range" aria-pressed="false" disabled>${icon('between-horizontal-start', 16)} Mark start</button>` : ''}
        <span class="rv-tips"></span>
      </div>
    </div>
    <aside class="rv-notes">
      ${retired ? '<p class="ga-retired">This draft is retired. Restore it to update feedback.</p>' : ''}
      <div class="rv-compose" ${retired ? 'hidden' : ''}>
        <h3>Feedback</h3>
        <div class="rv-anchor"><span></span>${tool('clear', 'Clear mark', 'x')}</div>
        <textarea rows="3" maxlength="4000" aria-label="Feedback" placeholder="Leave a note for your agent…"></textarea>
        <div class="rv-submit"><span>${/^Mac/i.test(navigator.userAgentData?.platform || navigator.platform) ? '⌘' : 'Ctrl'} + Enter</span>
          <button data-rv="send" class="btn primary" disabled>${icon('plus', 15)} Add note</button>
        </div>
      </div>
      <div class="rv-filters"></div>
      <div class="rv-list"></div>
    </aside>
  </section>`
  $('.rv-versions select').onchange = (e) => ctx.select(e.target.value)
  const stage = $('.rv-stage'),
    frame = $('.rv-frame'),
    plane = $('.review-overlay')
  const tips = $('.rv-tips'),
    status = $('.rv-status')
  const input = $('.rv-compose textarea'),
    send = control('send')
  const mark = control('box'),
    range = control('range')
  const viewport = fitViewport(stage, frame)
  let player,
    ready = false,
    drawing = false,
    busy = false
  let drag = null,
    preview = null
  input.value = session.draft

  function clearMark() {
    session.box = session.range = session.anchor = null
    if (session.draft) session.anchor = position()
    setDrawing(false)
  }
  function position() {
    if (deck)
      return {
        slide: session.slide,
        slideKey: session.slideKey,
        stage: session.stage,
        ...(session.time != null ? { time: session.time } : {}),
        ...(session.stageLabel ? { stageLabel: session.stageLabel } : {})
      }
    return video ? { time: session.time } : { slide: session.slide }
  }
  function anchor() {
    if (session.range == null) return session.anchor || position()
    return { time: session.range, end: session.time }
  }
  function here(note) {
    if (deck)
      return (
        (note.slideKey ? note.slideKey === session.slideKey : note.slide === session.slide) &&
        (!note.stage || note.stage === session.stage) &&
        (note.time == null || Math.abs(note.time - session.time) <= 0.11)
      )
    if (!video) return !isPdf(file) || note.slide === session.slide
    return note.time <= session.time + 0.02 && session.time <= (note.end ?? note.time + 0.12)
  }
  ctx.bindReview(() => {
    if (!ready || retired) return {}
    const selected =
      !session.box &&
      session.range == null &&
      notes.find(
        (n) => n.id === session.selected && n.resolved === session.resolved && (n.fromFileId || here(n))
      )
    const review = { fileId: file.id, changedAt: file.changedAt ?? file.createdAt }
    if (selected?.fromFileId) return { review, noteId: selected.id }
    const target = session.box || session.range != null ? anchor() : position()
    if (selected?.end != null) Object.assign(target, { time: selected.time, end: selected.end })
    const box = session.box || selected?.box
    return {
      review: { ...review, ...target, ...(box ? { box } : {}) },
      ...(selected ? { noteId: selected.id } : {})
    }
  })
  function clock() {
    ctx.changed()
    const target = anchor()
    const invalid = target.end != null && target.end <= target.time
    const hasMark = session.box || session.range != null || drawing
    const hint = invalid ? stamp(target.time) + ' → seek forward' : headerTime(target)
    $('.rv-anchor span').textContent = (session.box ? 'Box · ' : '') + hint
    control('clear').hidden = !hasMark && !session.anchor
    // Wait until the bridge has identified the current slide and stage
    // before allowing typing to pin the first keystroke.
    if (deck) input.disabled = busy || !ready
    send.disabled = busy || !ready || invalid || !input.value.trim()
    mark.disabled = !ready
    if (range) range.disabled = !ready
    plane.replaceChildren()
    if (preview) drawBox(plane, preview)
    else if (session.box && here(target)) drawBox(plane, session.box)
    else if (!drawing) {
      const current = anchored.filter((n) => n.box && n.resolved === session.resolved && here(n))
      const selected = current.find((n) => n.id === session.selected)
      for (const n of selected ? [selected] : current) drawBox(plane, n.box)
    }
    tips.textContent = drawing
      ? 'Drag over the area to highlight.'
      : session.range != null
        ? 'Seek to the end of the range.'
        : !here(target)
          ? 'Your note is still pinned to ' + headerTime(target) + '.'
          : video
            ? 'Space to play · ← → skip 5s'
            : deck
              ? '↑ ↓ slides · ← → stages'
              : '← → navigate slides'
  }
  function setDrawing(value) {
    drawing = value
    drag = preview = null
    mark.setAttribute('aria-pressed', String(value))
    plane.classList.toggle('is-drawing', value)
    if (range) {
      range.setAttribute('aria-pressed', String(session.range != null))
      range.innerHTML =
        session.range != null
          ? icon('x', 16) + ' Clear range'
          : icon('between-horizontal-start', 16) + ' Mark start'
    }
    clock()
  }
  mark.onclick = () => {
    player.pause?.()
    setDrawing(!drawing)
  }
  control('clear').onclick = clearMark
  if (range)
    range.onclick = () => {
      player.pause()
      if (session.range != null) return clearMark()
      session.range = session.time
      session.anchor = session.box = null
      setDrawing(false)
    }
  const point = (e) => {
    const bounds = plane.getBoundingClientRect()
    const clamp = (n) => Math.round(Math.max(0, Math.min(1, n)) * 10000) / 10000
    return {
      x: clamp((e.clientX - bounds.left) / bounds.width),
      y: clamp((e.clientY - bounds.top) / bounds.height)
    }
  }
  plane.onpointerdown = (e) => {
    if (!drawing || !e.isPrimary || e.button !== 0) return
    player.pause?.()
    plane.setPointerCapture(e.pointerId)
    drag = point(e)
  }
  plane.onpointermove = (e) => {
    if (!drag || !e.isPrimary) return
    preview = rectangle(drag, point(e))
    clock()
  }
  plane.onpointercancel = () => setDrawing(false)
  plane.onpointerup = (e) => {
    if (!drag || !e.isPrimary) return
    preview = rectangle(drag, point(e))
    if (preview.w < 0.005 || preview.h < 0.005) {
      drag = preview = null
      clock()
      return
    }
    session.box = preview
    session.anchor = position()
    setDrawing(false)
    input.focus({ preventScroll: true })
  }

  function jump(note) {
    if (!session.draft) clearMark()
    session.selected = note.id
    if (note.resolved !== session.resolved) {
      session.resolved = note.resolved
      list()
    }
    if (!note.fromFileId) player.goto(note)
    setDrawing(false)
    for (const card of el.querySelectorAll('.rv-note')) {
      const active = card.dataset.id === note.id
      card.classList.toggle('is-active', active)
      if (active) card.scrollIntoView({ block: 'nearest' })
    }
  }
  function list() {
    const tab = (
      state,
      label
    ) => `<button aria-label="${label}" aria-pressed="${session.resolved === state}" data-state="${state}">${label}
      <span>${notes.filter((n) => n.resolved === state).length}</span></button>`
    $('.rv-filters').innerHTML = tab(false, 'Open') + tab(true, 'Resolved')
    for (const button of el.querySelectorAll('.rv-filters button'))
      button.onclick = () => {
        session.resolved = button.dataset.state === 'true'
        session.selected = null
        list()
        clock()
      }
    const container = $('.rv-list')
    container.replaceChildren()
    const visible = notes
      .filter((n) => n.resolved === session.resolved)
      .sort(
        (a, b) =>
          (a.slide ?? 0) - (b.slide ?? 0) ||
          (a.stage ?? 0) - (b.stage ?? 0) ||
          (a.time ?? 0) - (b.time ?? 0)
      )
    if (!visible.length)
      container.innerHTML = `<p>${session.resolved ? 'No resolved notes yet.' : 'No open notes on this draft.'}</p>`
    for (const n of visible) {
      const row = document.createElement('article')
      row.className = 'rv-note' + (session.selected === n.id ? ' is-active' : '')
      row.dataset.id = n.id
      const action = n.resolved ? 'Reopen' : 'Resolve'
      const origin = n.fromFileId && project.files.find((f) => f.id === n.fromFileId)
      const tag = n.fromFileId
        ? `<em class="rv-from">From ${origin ? esc(draftName(origin)) : 'earlier draft'}</em>`
        : ''
      row.innerHTML = `<button class="rv-jump"><span>${icon(n.box ? 'square-dashed' : video ? 'clock' : 'presentation', 14)}
          ${esc(headerTime(n))}${n.addressed ? '<em>Addressed</em>' : ''}${tag}</span>${esc(n.text)}</button>
        ${
          retired
            ? ''
            : `<div>${tool('resolve', action, n.resolved ? 'rotate-ccw' : 'check')}
        ${n.resolved ? '' : tool('address', n.addressed ? 'Request changes again' : 'Mark addressed', n.addressed ? 'message-square-reply' : 'check-check')}</div>`
        }`
      row.querySelector('.rv-jump').onclick = () => jump(n)
      if (!retired) {
        const update = (patch) => {
          session.selected = null
          save(project.notes.map((item) => (item.id === n.id ? { ...n, ...patch } : item)))
        }
        row.querySelector('[data-rv=resolve]').onclick = () =>
          update(n.resolved ? { resolved: false, addressed: false } : { resolved: true })
        if (!n.resolved)
          row.querySelector('[data-rv=address]').onclick = () => update({ addressed: !n.addressed })
      }
      container.append(row)
    }
  }
  async function save(next, adding = false) {
    if (busy) return
    busy = true
    $('.rv-compose').ariaBusy = 'true'
    input.disabled = send.disabled = true
    const rollback = { ...session }
    if (adding)
      Object.assign(session, {
        draft: '',
        anchor: null,
        box: null,
        range: null,
        resolved: false,
        selected: next.at(-1).id
      })
    try {
      if ((await ctx.save({ notes: next })) === false) Object.assign(session, rollback)
    } catch (error) {
      Object.assign(session, rollback)
      ctx.toast(error.message)
    } finally {
      $('.rv-compose').ariaBusy = 'false'
      input.disabled = busy = false
      if (input.isConnected) clock()
    }
  }
  send.onclick = () => {
    player.pause?.()
    const note = {
      id: crypto.randomUUID(),
      fileId: file.id,
      text: input.value.trim(),
      createdAt: new Date().toISOString(),
      resolved: false,
      ...anchor(),
      ...(session.box ? { box: session.box } : {})
    }
    save([...project.notes, note], true)
  }
  input.onfocus = () => player.pause?.()
  input.oninput = () => {
    session.draft = input.value
    if (input.value) session.anchor ??= position()
    else if (!session.box) session.anchor = null
    clock()
  }
  input.onkeydown = (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault()
      send.click()
    }
  }
  const fullscreen = control('expand')
  fullscreen.onclick = () => {
    const request = document.fullscreenElement
      ? document.exitFullscreen()
      : $('.rv-layout').requestFullscreen()
    request.catch(() => ctx.toast('Full screen is unavailable.'))
  }
  fullscreen.hidden = !document.fullscreenEnabled
  function keys(e) {
    if (
      !ready ||
      e.defaultPrevented ||
      e.ctrlKey ||
      e.metaKey ||
      e.altKey ||
      document.querySelector('dialog[open]')
    )
      return
    if (e.target.closest('input,textarea,select,[contenteditable=true]')) return
    if (deck && (e.key === 'ArrowUp' || e.key === 'ArrowDown'))
      player.step(e.key === 'ArrowDown' ? 1 : -1)
    else if (deck && (e.key === 'ArrowLeft' || e.key === 'ArrowRight'))
      player.stepStage(e.key === 'ArrowRight' ? 1 : -1)
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight')
      player.step(e.key === 'ArrowRight' ? 1 : -1)
    else if (video && e.key === ' ' && !e.target.closest('button,a')) player.toggle()
    else if (e.key === 'Escape' && drawing) setDrawing(false)
    else return
    e.preventDefault()
  }
  document.addEventListener('keydown', keys)
  function message(text) {
    ready = false
    status.textContent = text
    status.hidden = false
    frame.style.visibility = 'hidden'
    clock()
  }
  list()
  setDrawing(false)
  if (supported(file)) {
    const mount = deck ? mountDeck : video ? mountVideo : mountSlides
    player = mount({
      frame,
      file,
      files,
      toolbar: $('.rv-toolbar'),
      ctx,
      notes: anchored,
      session,
      clock,
      jump,
      controls: $('.rv-transport'),
      loading: () => message('Opening slide…'),
      fail: message,
      ready(w, h) {
        ready = true
        viewport.update(w, h)
        status.hidden = true
        frame.style.visibility = 'visible'
        clock()
      }
    })
  } else {
    message('No preview for this format. ' + formatHint)
    player = {}
  }
  function update(next, current) {
    ctx.project = project = next
    file = current
    files = reviewFiles(project, mode, retired)
    notes = project.notes.filter((n) => n.fileId === file.id)
    anchored = notes.filter((n) => !n.fromFileId)
    paint(
      el,
      toolbar() + '<section class="rv-layout"></section>',
      '.rv-layout, [data-rv=rehearse], [data-rv=deck-zip]'
    )
    $('.rv-versions select').value = file.id
    const scroll = $('.rv-list').scrollTop
    list()
    $('.rv-list').scrollTop = scroll
    player.update?.(files, anchored)
    clock()
  }
  return {
    update,
    close() {
      document.removeEventListener('keydown', keys)
      viewport.close()
      player.close?.()
    }
  }
}
