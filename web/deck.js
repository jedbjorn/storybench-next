import { esc, icon, size } from './ui.js'
import { tool } from './review-media.js'

// A named draft folder contains one presentation and all of its dependencies.
export const isDeck = (file) =>
  file.kind === 'draft' &&
  file.mode === 'slides' &&
  /^Drafts\/Slides\/[^/]+\/index\.html$/.test(file.path)
const folder = (file) => file.path.slice(0, -'index.html'.length)
export const draftName = (file) => file.title || (isDeck(file) ? file.path.split('/')[2] : file.name)

export function reviewFiles(project, mode, retired = false) {
  const drafts = project.files.filter((f) => f.kind === 'draft' && f.mode === mode && !f.missing)
  const folders = new Set(drafts.filter(isDeck).map(folder))
  return drafts
    .filter((f) => !!f.retired === retired)
    .filter((f) => isDeck(f) || !folders.has(f.path.split('/').slice(0, 3).join('/') + '/'))
    .reverse()
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

export const deckActions = (file) => `
  ${file && !file.retired ? `<button class="btn primary" data-do="publish-deck" data-id="${esc(file.id)}" aria-label="Publish deck" title="Save a shareable ZIP of this deck in Release">${icon('package-plus', 16)} Publish deck</button>` : ''}
  <a class="btn" aria-label="Rehearse" data-rv="rehearse" target="_blank" rel="noopener noreferrer"
    title="Open the original deck. Press N there for the presenter window." hidden>${icon('presentation', 16)} Rehearse</a>
  <button class="btn" data-rv="deck-zip" aria-label="Download deck" title="Download deck" hidden>${icon('download', 16)} ZIP</button>`

function archiveDetails(project, file) {
  const members = project.files.filter((f) => f.path.startsWith(folder(file)) && !f.missing)
  const total = size(members.reduce((n, f) => n + f.size, 0))
  const list = `<p class="rv-warning">The ZIP includes speaker notes and every file in the deck folder. Check for private material before sharing.</p>
    <div class="filelist">${members.map((f) => `<div>${esc(f.path.slice(folder(file).length))} <small>${size(f.size)}</small></div>`).join('')}</div>`
  return { total, list }
}

function deckDownload(ctx, file) {
  const { total, list } = archiveDetails(ctx.project, file)
  const query = new URLSearchParams({ deck: file.id, revision: ctx.project.revision })
  const href = '/api/zip/' + encodeURIComponent(ctx.project.id) + '?' + query
  ctx.show(`<h2>Download ${esc(draftName(file))}</h2>
    ${list}
    <footer><a class="btn primary" download href="${esc(href)}">${icon('download', 16)} Download ZIP · ${total}</a></footer>`)
}

export function publishDeckDialog(project, file) {
  const { total, list } = archiveDetails(project, file)
  return `<h2>Publish ${esc(draftName(file))}</h2>
    <p>Storybench saves a ZIP of this live deck in Release/Slides on this computer. Nothing is uploaded.</p>
    ${list}
    <footer><button class="btn primary" data-do="confirm-publish-deck" data-id="${esc(file.id)}" data-revision="${project.revision}">${icon('package-plus', 16)} Publish deck · ${total}</button></footer>`
}

// Fixed dimensions preserve the plugin's desktop composition (including its
// own rail) and match the pixels used to export a marked frame for the agent.
const width = 1366,
  height = 768
const validIndex = (index, count) => Number.isInteger(index) && index >= 0 && index < count

export function mountDeck({ frame, controls, file, ctx, session, ready, clock, fail, toolbar }) {
  const abort = new AbortController()
  const iframe = document.createElement('iframe')
  iframe.title = 'Live deck'
  iframe.className = 'rv-deck-frame'
  iframe.width = width
  iframe.height = height
  iframe.sandbox = 'allow-scripts allow-same-origin allow-popups'
  iframe.allow = 'fullscreen'
  iframe.referrerPolicy = 'no-referrer'
  frame.style.visibility = 'hidden'
  frame.prepend(iframe)
  const resize = new ResizeObserver(() => {
    iframe.style.transform =
      'scale(' + frame.clientWidth / width + ',' + frame.clientHeight / height + ')'
  })
  resize.observe(frame)
  controls.classList.add('rv-deck-nav')
  controls.innerHTML = `
    <div class="rv-deck-row">
      ${tool('prev', 'Previous slide', 'chevron-left')}
      <div class="rv-counter">Slide <input aria-label="Slide number" type="number" min="1" value="1" disabled><span></span></div>
      ${tool('next', 'Next slide', 'chevron-right')}
      <select aria-label="Go to slide" disabled></select>
    </div>
    <div class="rv-deck-row rv-stages" hidden>
      ${tool('back-stage', 'Previous stage', 'chevron-left')}
      <output aria-live="polite"></output>
      ${tool('next-stage', 'Next stage', 'chevron-right')}
      <select aria-label="Go to stage"></select>
      ${tool('replay', 'Replay build', 'rotate-ccw')}
    </div>`
  const speaker = document.createElement('details')
  speaker.className = 'rv-speaker'
  speaker.hidden = true
  speaker.innerHTML =
    '<summary>Speaker notes <small>Press N in Rehearse for the presenter window</small></summary><p></p>'
  frame.closest('.rv-left').append(speaker)
  const action = (key) => controls.querySelector('[data-rv="' + key + '"]')
  const previous = action('prev'),
    next = action('next')
  const page = controls.querySelector('input'),
    total = controls.querySelector('.rv-counter span')
  const slides = controls.querySelector('select')
  const stages = controls.querySelector('.rv-stages'),
    sub = stages.querySelector('select')
  const replay = action('replay')
  const rehearse = toolbar.querySelector('[data-rv=rehearse]')
  const zip = toolbar.querySelector('[data-rv=deck-zip]')
  zip.onclick = () => deckDownload(ctx, file)
  previous.disabled = next.disabled = true
  let url,
    inventory,
    state,
    timer,
    stopped = false
  function send(command, args = {}) {
    if (!url || stopped) return
    iframe.contentWindow?.postMessage({ type: 'storybench-control', command, ...args }, url.origin)
  }
  function go(index, stage = 0, time) {
    if (validIndex(index, inventory?.length)) send('go', { index, stage, time })
  }
  function select(index) {
    if (validIndex(index, state?.sub?.count)) send('select', { index })
  }
  const step = (dir) => go(state.index + dir)
  const stepStage = (dir) => (state.sub ? select(state.sub.index + dir) : step(dir))
  previous.onclick = () => step(-1)
  next.onclick = () => step(1)
  slides.onchange = () => go(slides.selectedIndex)
  page.onchange = () => {
    const index = Number(page.value) - 1
    if (validIndex(index, inventory.length)) go(index)
    else page.value = session.slide
  }
  page.onkeydown = (e) => {
    if (e.key === 'Enter') page.blur()
  }
  action('back-stage').onclick = () => stepStage(-1)
  action('next-stage').onclick = () => stepStage(1)
  sub.onchange = () => select(sub.selectedIndex)
  replay.onclick = () => send('replay')
  function goto(note) {
    if (!inventory) return
    const index = note.slideKey ? inventory.findIndex((i) => i.id === note.slideKey) : note.slide - 1
    const stage = (note.stage ?? 1) - 1
    if (!validIndex(index, inventory.length) || !validIndex(stage, inventory[index]?.sub?.count || 1)) {
      ctx.toast('This slide or stage is no longer in the deck.')
      return
    }
    go(index, stage, note.time)
    send('hold')
  }

  function paint(current, notes) {
    const changed = !state || state.id !== current.id
    state = current
    session.slide = state.index + 1
    session.slideKey = state.id
    session.stage = (state.sub?.index ?? 0) + 1
    session.stageLabel = state.sub?.labels?.[session.stage - 1]?.slice(0, 500) || ''
    session.time =
      Number.isFinite(state.video?.time) && state.video.time >= 0 ? state.video.time : undefined
    if (document.activeElement !== page) page.value = session.slide
    slides.selectedIndex = state.index
    previous.disabled = state.index === 0
    next.disabled = state.index === inventory.length - 1
    stages.hidden = !state.sub
    if (state.sub) {
      if (changed) {
        sub.replaceChildren()
        for (let i = 0; i < state.sub.count; i++)
          sub.add(new Option(state.sub.labels[i] || 'Stage ' + (i + 1)))
      }
      sub.selectedIndex = state.sub.index
      replay.hidden = state.sub.kind !== 'stages'
      action('back-stage').disabled = state.sub.index === 0
      action('next-stage').disabled = session.stage === state.sub.count
      stages.querySelector('output').textContent = 'Stage ' + session.stage + ' of ' + state.sub.count
    }
    if (changed) {
      speaker.hidden = !notes
      speaker.querySelector('p').textContent = notes
    }
    clock()
  }
  function unavailable(reason) {
    if (stopped) return
    stopped = true
    clearTimeout(timer)
    controls.hidden = rehearse.hidden = zip.hidden = true
    fail(
      reason || 'Unable to open this live deck. Rebuild it with the presentation plugin or add a PDF.'
    )
  }
  function receive(event) {
    if (stopped || !url || event.origin !== url.origin || event.source !== iframe.contentWindow) return
    const data = event.data
    if (data?.type === 'storybench-error') return unavailable(String(data.error || ''))
    if (data?.type !== 'storybench-state') return
    const current = data.state
    const items = data.inventory
    if (
      !Array.isArray(items) ||
      !validIndex(current?.index, items.length) ||
      typeof current.id !== 'string' ||
      !/^\S{1,300}$/.test(current.id) ||
      items[current.index]?.id !== current.id ||
      (current.sub &&
        (!Number.isInteger(current.sub.count) ||
          current.sub.count > 10000 ||
          !validIndex(current.sub.index, current.sub.count) ||
          !Array.isArray(current.sub.labels) ||
          !current.sub.labels.every((x) => typeof x === 'string')))
    )
      return unavailable()
    if (!inventory) {
      if (
        !items.every(
          (row) => typeof row?.id === 'string' && (row.title == null || typeof row.title === 'string')
        )
      )
        return unavailable()
      clearTimeout(timer)
      inventory = items
      for (const row of inventory) slides.add(new Option(row.title || row.id))
      slides.disabled = page.disabled = inventory.length < 2
      page.max = inventory.length
      total.textContent = 'of ' + inventory.length
      rehearse.href = url.href
      rehearse.hidden = zip.hidden = false
      if (session.slideKey) goto(session)
      ready(width, height)
    }
    paint(current, typeof data.notes === 'string' ? data.notes : '')
  }
  window.addEventListener('message', receive, { signal: abort.signal })
  timer = setTimeout(() => unavailable(), 15000)
  fetch('/api/deck/' + encodeURIComponent(ctx.project.id) + '/' + encodeURIComponent(file.id), {
    signal: abort.signal
  })
    .then(async (response) => {
      const body = await response.json()
      if (stopped) return
      if (!response.ok) return unavailable(body.error)
      const endpoint = new URL(body.url)
      if (
        endpoint.protocol !== 'http:' ||
        endpoint.hostname !== '127.0.0.1' ||
        endpoint.origin === location.origin
      )
        return unavailable()
      url = endpoint
      iframe.src = url.href
    })
    .catch(() => unavailable())
  return {
    step,
    stepStage,
    goto,
    pause: () => send('hold'),
    close() {
      stopped = true
      abort.abort()
      clearTimeout(timer)
      resize.disconnect()
      iframe.remove()
    }
  }
}
