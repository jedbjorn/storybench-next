import { art, esc, icon, when } from './ui.js'

export const referenceBytes = (data) =>
  data.detached.bytes + data.references.reduce((sum, ref) => sum + (ref.size || 0), 0)
export const libraryBytes = (data) =>
  referenceBytes(data) + data.projects.reduce((sum, p) => sum + p.stats.bytes, 0)

const sections = {
  story: 'Story',
  assets: 'Assets',
  options: 'Compare',
  review: 'Review',
  release: 'Release',
  direction: 'Style',
  history: 'History'
}

export function productionTabs(item, page) {
  return Object.entries(sections).filter(
    ([id]) => id !== 'options' || page === id || item.options?.length || item.stats.options
  )
}

// Keep destinations local to this library. Remember tabs, never transient
// selections, searches, open review dialogs or agent actions.
export function projectGroups(data, current, page, detail) {
  const key = 'storybench.recent:' + data.root
  let visits = []
  try {
    visits = JSON.parse(localStorage.getItem(key) || '[]')
    if (!Array.isArray(visits)) visits = []
  } catch {
    // Invalid browser state should not prevent opening a library.
  }
  if (current && !current.archived) {
    const sub = page === 'direction' && ['decisions', 'references'].includes(detail) ? detail : ''
    visits = [{ id: current.id, page, sub }, ...visits.filter((v) => v?.id !== current.id)].slice(0, 100)
    localStorage.setItem(key, JSON.stringify(visits))
  }
  const recent = new Map(visits.map((visit, index) => [visit?.id, { ...visit, index }]))
  const byId = new Map(data.projects.map((row) => [row.id, row]))
  const groups = new Map()
  // The catalog contains compact summaries and only the selected item's full data.
  for (const row of data.projects) {
    const owner = byId.get(row.production?.id) || row
    if (!groups.has(owner.id)) {
      groups.set(owner.id, {
        owner,
        name: owner.production?.name ?? owner.name,
        updatedAt: row.updatedAt,
        active: [],
        archived: []
      })
    }
    const group = groups.get(owner.id)
    if (row.projectOnly) continue
    const visit = recent.get(row.id)
    const tab = productionTabs(row, visit?.page).find(([tab]) => tab === visit?.page)?.[0]
    const sub = tab === 'direction' && ['decisions', 'references'].includes(visit.sub) ? visit.sub : ''
    const href = ['#p', row.id, tab, sub].filter(Boolean).join('/')
    const item = { ...row, href, section: sections[tab || 'story'], rank: visit?.index ?? Infinity }
    if (row.archived) group.archived.push(item)
    else group.active.push(item)
  }
  for (const group of groups.values()) {
    // Keep sidebar order stable while moving between productions.
    group.last = group.active.reduce(
      (prev, item) => (!prev || item.rank < prev.rank ? item : prev),
      null
    )
    group.href = group.last?.href || '#p/' + group.owner.id
    group.rank = Math.min(group.last?.rank ?? Infinity, recent.get(group.owner.id)?.index ?? Infinity)
  }
  return [...groups.values()].sort((a, b) => a.rank - b.rank)
}

const pageSize = 24
const places = {
  review: ['Review', 'message-square'],
  release: ['Release', 'package'],
  assets: ['Assets', 'files']
}

const count = (n, label) => n + ' ' + label + (n === 1 ? '' : 's')
export const modeIcon = (item) => (item.mode === 'video' ? 'clapperboard' : 'presentation')
export const modeName = (item) => (item.mode === 'video' ? 'Video' : 'Slide deck')

function progress(items) {
  const totals = (key) => items.reduce((sum, item) => sum + item.stats[key], 0)
  const active = totals('active'),
    open = totals('open'),
    staged = totals('staged'),
    consumed = totals('consumed')
  return (
    [
      active && count(active, 'review'),
      open && count(open, 'open note'),
      staged && staged + ' staged',
      consumed && consumed + ' consumed'
    ]
      .filter(Boolean)
      .join(' · ') || count(totals('beats'), 'beat') + ' · ' + count(totals('files'), 'file')
  )
}

function artwork(item) {
  const { cover } = item.stats
  const fallback = item.projectOnly
    ? 'blank'
    : item.template !== 'blank'
      ? item.template
      : item.mode === 'video'
        ? 'youtube'
        : 'presentation'
  if (!cover) return art(fallback)
  const endpoint = /\.(mp4|mov|m4v|webm|ogv|pdf|html)$/i.test(cover.name) ? 'poster' : 'media'
  const src = `/${endpoint}/${esc(item.id)}/${esc(cover.id)}?v=${item.revision}`
  return `<img fetchpriority="low" data-art="${esc(fallback)}" ${endpoint === 'poster' ? 'data-poster' : 'loading="lazy" src'}="${src}" alt="">`
}

// Keep connections free for navigation and chat even in a long series of live decks.
const visible = new Set()
let loading = 0
function loadPosters() {
  for (const img of visible) {
    if (loading >= 2) break
    visible.delete(img)
    if (!img.isConnected) continue
    observer.unobserve(img)
    loading++
    img.onload = img.onerror = () => {
      loading--
      loadPosters()
    }
    img.src = img.dataset.poster
    delete img.dataset.poster
  }
}
const observer = new IntersectionObserver((entries) => {
  for (const { target, isIntersecting } of entries) {
    if (isIntersecting && target.dataset.poster) visible.add(target)
    else visible.delete(target)
  }
  loadPosters()
})
export function observePosters() {
  observer.disconnect()
  visible.clear()
  for (const img of document.querySelectorAll('img[data-poster]')) observer.observe(img)
}

export function mountProductionPicker(nav, group, current) {
  // Browsing a Story shouldn't reorder it or overwrite another production's last tab.
  const rows = [...group.active]
  if (current.archived) rows.push(current)
  rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  nav.innerHTML = `<div class="bar">
      <h3>Productions <small>${rows.length}</small></h3>
      <button class="icon-btn" data-do="add-production" title="Add production" aria-label="Add production to project">${icon('plus', 16)}</button>
      <a class="textlink" href="#p/${esc(group.owner.id)}">See all</a>
      <div class="tools" hidden>
        <button class="icon-btn" aria-label="Scroll productions left">${icon('chevron-left')}</button>
        <button class="icon-btn" aria-label="Scroll productions right">${icon('chevron-right')}</button>
      </div>
    </div>
    <div class="story-tiles">${rows
      .map((row) => {
        const label = modeName(row) + ' · ' + row.name + (row.archived ? ' · Archived' : '')
        return `<a href="#p/${esc(row.id)}/story" ${row.id === current.id ? 'aria-current="page"' : ''}
        aria-label="${esc(label)}" title="${esc(label)} · ${when(row.updatedAt)}">
        <div class="cover">${artwork(row)}<span>${icon(modeIcon(row), 13)} ${modeName(row)}</span></div>
        <b>${esc(row.name)}</b><small>${row.archived ? 'Archived · ' : ''}${when(row.updatedAt)}</small></a>`
      })
      .join('')}</div>`
  const track = nav.querySelector('.story-tiles')
  const controls = nav.querySelector('.tools')
  const tiles = [...track.children]
  function reveal(tile) {
    const left = tile.offsetLeft
    const right = left + tile.offsetWidth - track.clientWidth
    if (left < track.scrollLeft) track.scrollLeft = left
    else if (right > track.scrollLeft) track.scrollLeft = right
  }
  let initial = true
  const resize = new ResizeObserver(() => {
    controls.hidden = tiles.length < 2 || track.scrollWidth <= track.clientWidth
    if (initial) reveal(track.querySelector('[aria-current]'))
    initial = false
  })
  resize.observe(track)
  function scroll(direction) {
    const end = track.scrollWidth - track.clientWidth
    const x = track.scrollLeft
    const step = tiles[1].offsetLeft - tiles[0].offsetLeft
    const left = direction > 0 && x >= end - 1 ? 0 : direction < 0 && x <= 1 ? end : x + direction * step
    track.scrollTo({ left })
  }
  controls.firstElementChild.onclick = () => scroll(-1)
  controls.lastElementChild.onclick = () => scroll(1)
  track.onkeydown = (event) => {
    if (
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      !tiles.includes(event.target)
    )
      return
    const direction = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
    if (!direction) return
    event.preventDefault()
    const next = tiles[(tiles.indexOf(event.target) + direction + tiles.length) % tiles.length]
    next.focus({ preventScroll: true })
    reveal(next)
  }
  return () => resize.disconnect()
}

function card({ group, item }) {
  const { owner, name, active, archived, updatedAt } = group
  const videos = active.filter((row) => row.mode === 'video').length
  const decks = active.length - videos
  const badge = [videos && count(videos, 'video'), decks && count(decks, 'deck')]
    .filter(Boolean)
    .join(' · ')
  return `<a href="${esc(item?.href ?? group.href)}" class="card production">
    <div class="cover">${artwork(item || owner)}
    <span>${icon('layers', 15)} ${badge || (archived.length ? archived.length + ' archived' : 'Empty project')}</span></div>
    <div><h3>${esc(name)}</h3>
    ${
      item
        ? `<p class="library-output">${icon(modeIcon(item), 14)} ${esc(item.name)} ${icon('arrow-right', 14)}</p>
      <p>${progress(active)}</p>`
        : '<p>Open project overview</p>'
    }
    <small>${when(updatedAt)}</small></div></a>`
}

function continueWorking({ name, last }) {
  return `<a class="resume panel" href="${last.href}">
    <div class="cover">${artwork(last)}</div>
    <div><div class="eyebrow">Continue working</div>
      <h2>${esc(last.name)}</h2>
      <p>${icon('folder', 15)} ${esc(name)} <span>·</span> ${icon(modeIcon(last), 15)} ${modeName(last)}</p>
    </div>
    <span class="btn">Resume ${last.section} ${icon('arrow-right', 16)}</span>
  </a>`
}

function productionRow(item) {
  const { href, name, archived, id } = item
  return `<div class="production-row">
    <a href="${href}">
      <div class="cover">${artwork(item)}</div>
      <div><h3 title="${esc(name)}">${esc(name)}</h3><small>${modeName(item)} · ${progress([item])}</small></div>
      <small>${when(item.updatedAt)}</small>${icon('arrow-right', 16)}
    </a>
    ${archived ? `<button class="btn" data-do="restore" data-id="${id}">${icon('archive-restore', 15)} Restore</button>` : ''}
  </div>`
}

export function overview({ owner, name, active, archived }, agentButton) {
  const base = '#p/' + owner.id
  return `<header class="heading project-heading"><div><div class="eyebrow">Project overview</div>
    <div class="title"><h1 title="${esc(name)}">${esc(name)}</h1>
    <button class="icon-btn" data-do="rename" aria-label="Rename project" title="Rename project">${icon('pencil', 16)}</button>
    <button class="icon-btn" data-do="folder" aria-label="Open folder" title="Open folder">${icon('folder-open', 16)}</button></div>
    </div><div class="actions">${agentButton}<button class="btn primary" data-do="add-production">${icon('plus', 17)} Add production</button></div></header>
    <div class="project-links">
      <a class="panel" href="${base}/brief">${icon('notebook-pen', 21)}<h3>Project brief</h3><p>Set the goals and audience for every production.</p></a>
      <a class="panel" href="${base}/direction">${icon('swatch-book', 21)}<h3>Style &amp; memory</h3><p>Manage preferences, decisions and references.</p></a>
      <a class="panel" href="${base}/assets">${icon('files', 21)}<h3>Shared assets</h3><p>Reuse ${owner.stats.files ? count(owner.stats.files, 'file') : 'files'} across videos and slide decks.</p></a>
    </div>
    <div class="bar"><h2>Productions <small>${active.length}</small></h2></div>
    ${
      active.length
        ? `<div class="panel production-list">${active.map(productionRow).join('')}</div>`
        : `<div class="empty">
      <h3>No active productions</h3><p>Each production has its own story, assets, drafts and chat.</p>
      <div class="actions"><button class="btn" data-do="add-production" data-id="video">${icon('clapperboard', 16)} Add video</button>
      <button class="btn" data-do="add-production" data-id="slides">${icon('presentation', 16)} Add slide deck</button></div>
    </div>`
    }
    ${
      archived.length
        ? `<details class="project-archive"><summary>Archived productions (${archived.length})</summary>
      <div class="panel production-list">${archived.map(productionRow).join('')}</div></details>`
        : ''
    }`
}

function fileMatch(item, production) {
  const { projectId, projectName, path, title, name, view, targetId } = item
  const [place, glyph] = places[view]
  const release = view === 'release'
  const location = [production !== projectName && production, projectName, path]
    .filter(Boolean)
    .join(' · ')
  const state = release
    ? item.consumed
      ? 'Consumed'
      : 'Staged'
    : item.retired
      ? 'Retired'
      : item.open
        ? item.open + ' open'
        : ''
  return `<a class="library-match" data-view="${view}" href="#p/${esc(projectId)}/${view}/${esc(targetId)}">
    <span class="library-icon">${icon(glyph, 17)}</span>
    <span class="library-label"><strong>${esc(title || name)}</strong>
      <small title="${esc(location)}">${esc(location)}</small></span>
    ${state ? `<small>${esc(state)}</small>` : ''}
    <span class="library-place">${place} ${icon('arrow-right', 14)}</span></a>`
}

export function mountLibrary(el, projects, groups, api) {
  const recent = groups.find((group) => group.last)
  el.innerHTML = `${recent ? continueWorking(recent) : ''}<div class="bar"><h2></h2>
    <label class="search">${icon('search', 16)}
    <input type="search" maxlength="512" aria-label="Search projects" placeholder="Search projects, productions and files"></label></div>
    <div class="library-sections">
      <section class="library-projects"><h3 hidden></h3>
        <div class="cards library"></div>
        <button class="btn library-more" hidden></button></section>
      <section class="library-results" aria-live="polite" hidden></section>
    </div><p id="none" hidden>No matching projects, productions or files.</p>`
  const $ = (sel) => el.querySelector(sel)
  const input = $('input')
  const grid = $('.library')
  const more = $('.library-more')
  const results = $('.library-results')
  const panel = $('.library-projects')
  const byId = new Map(projects.map((p) => [p.id, p]))
  let timer, controller, matches, shown
  function appendCards(count = pageSize) {
    const next = matches.slice(shown, shown + count)
    grid.insertAdjacentHTML('beforeend', next.map(card).join(''))
    observePosters()
    shown += next.length
    const left = matches.length - shown
    more.hidden = !left
    more.textContent = 'Show ' + Math.min(pageSize, left) + ' more · ' + left + ' remaining'
  }
  more.onclick = () => appendCards()

  async function search(query, signal) {
    try {
      const { items, total } = await api('search?q=' + encodeURIComponent(query), undefined, signal)
      if (signal.aborted) return
      const count = total > items.length ? items.length + ' of ' + total : total
      results.hidden = !items.length
      results.innerHTML = `<h3>Files across projects <small>${esc(count)}</small></h3>
        <div class="panel">${items.map((item) => fileMatch(item, byId.get(item.projectId)?.production?.name)).join('')}</div>
        ${total > items.length ? '<p>Refine your search to see other matches.</p>' : ''}`
      $('#none').hidden = !!matches.length || !!items.length
      panel.querySelector('h3').hidden = !items.length
    } catch (error) {
      if (!signal.aborted)
        results.innerHTML = `<p class="warning">File search unavailable. ${esc(error.message)}</p>`
    }
  }

  function cancel() {
    clearTimeout(timer)
    controller?.abort()
  }
  function filter(count) {
    cancel()
    const query = input.value.toLowerCase().trim()
    matches = []
    for (const group of groups) {
      const match = query && group.active.find((item) => item.name.toLowerCase().includes(query))
      if (group.name.toLowerCase().includes(query) || match)
        matches.push({ group, item: match || group.last })
    }
    if (recent) $('.resume').hidden = !!query
    shown = 0
    grid.replaceChildren()
    appendCards(count)
    $('.bar h2').innerHTML = query
      ? 'Search results'
      : `Recent projects <small>${matches.length}</small>`
    panel.hidden = !matches.length
    panel.querySelector('h3').hidden = !query
    panel.querySelector('h3').innerHTML = `Projects <small>${matches.length}</small>`
    $('#none').hidden = true
    results.hidden = !query
    if (!query) {
      results.replaceChildren()
      return
    }
    results.innerHTML = '<p>Searching files…</p>'
    controller = new AbortController()
    timer = setTimeout(() => search(query, controller.signal), 160)
  }
  // Restore the search and visible cards on Back without putting feedback
  // or other private text into the browser's location bar.
  el.onclick = (event) => {
    if (event.target.closest('a'))
      history.replaceState({ libraryQuery: input.value, libraryShown: shown }, '')
  }
  input.value = history.state?.libraryQuery || ''
  input.oninput = () => filter()
  filter(Math.max(pageSize, history.state?.libraryShown || 0))
  return cancel
}
