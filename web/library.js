import { paint } from './changes.js'
import { art, esc, icon, when } from './ui.js'
import { browse, stages, stagesOf } from './library-browse.js'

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
        archived: [],
        retired: []
      })
    }
    const group = groups.get(owner.id)
    if (row.projectOnly) continue
    const visit = recent.get(row.id)
    const tab = productionTabs(row, visit?.page).find(([tab]) => tab === visit?.page)?.[0]
    const sub = tab === 'direction' && ['decisions', 'references'].includes(visit.sub) ? visit.sub : ''
    const href = ['#p', row.id, tab, sub].filter(Boolean).join('/')
    const item = { ...row, href, section: sections[tab || 'story'], rank: visit?.index ?? Infinity }
    if (row.retired && row.productionId) group.retired.push(item)
    else if (row.archived) group.archived.push(item)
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
      staged && staged + ' published',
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
  const existing = nav.querySelector('.story-tiles')
  paint(
    nav,
    `<div class="bar">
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
        return `<a href="#p/${esc(row.id)}/story" data-key="${esc(row.id)}" ${row.id === current.id ? 'aria-current="page"' : ''}
        aria-label="${esc(label)}" title="${esc(label)} · ${when(row.updatedAt)}">
        <div class="cover">${artwork(row)}<span>${icon(modeIcon(row), 13)} ${modeName(row)}</span></div>
        <b>${esc(row.name)}</b><small>${row.archived ? 'Archived · ' : ''}${when(row.updatedAt)}</small></a>`
      })
      .join('')}</div>`
  )
  const track = nav.querySelector('.story-tiles')
  const controls = nav.querySelector('.tools')
  const tiles = [...track.children]
  function reveal(tile) {
    const left = tile.offsetLeft
    const right = left + tile.offsetWidth - track.clientWidth
    if (left < track.scrollLeft) track.scrollLeft = left
    else if (right > track.scrollLeft) track.scrollLeft = right
  }
  let initial = !existing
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

function card({ group, item, stats }, scope, query) {
  const { owner, name, active, archived, updatedAt } = group
  const { retired, retirementDueAt } = owner
  const videos = active.filter((row) => row.mode === 'video').length
  const decks = active.length - videos
  const badge = [videos && count(videos, 'video'), decks && count(decks, 'deck')]
    .filter(Boolean)
    .join(' · ')
  const project = scope === 'projects'
  const summary =
    item &&
    (project
      ? stagesOf(stats, retired)
          .map((stage) => stages[stage])
          .join(' · ') || 'No drafts yet'
      : icon(modeIcon(item), 14) + ' ' + esc(item.name) + (retired ? '' : ' ' + icon('arrow-right', 14)))
  const content = `<div class="cover">${artwork(item || owner)}
    <span>${icon('layers', 15)} ${badge || (archived.length ? archived.length + ' archived' : 'Empty project')}</span></div>
    <div><h3>${esc(name)}</h3>
    ${
      item
        ? `<p class="library-output">${summary}</p>
      <p>${progress(active)}</p>`
        : retired
          ? ''
          : '<p>Open project overview</p>'
    }
    </div>`
  const date = !retired
    ? when(updatedAt)
    : retirementDueAt
      ? `Deletes <time datetime="${esc(retirementDueAt)}">${when(retirementDueAt)}</time>`
      : 'Cleanup paused'
  const action = retired ? 'Restore' : 'Retire'
  const siblings =
    scope === 'all' && query && !retired
      ? active.filter((row) => row !== item && row.name.toLowerCase().includes(query))
      : []
  const link = project && owner.projectOnly ? '#p/' + owner.id : (item?.href ?? group.href)
  return `<article class="ga-card card" data-key="${esc(owner.id)}">
    ${retired ? `<div>${content}</div>` : `<a href="${esc(link)}" class="production">${content}</a>`}
    ${siblings
      .slice(0, 3)
      .map(
        (row) =>
          `<a class="library-sibling" href="${esc(row.href)}">${icon(modeIcon(row), 14)} ${esc(row.name)} ${icon('arrow-right', 14)}</a>`
      )
      .join('')}
    ${siblings.length > 3 ? '<button class="library-sibling textlink" data-show-productions>See all in Productions</button>' : ''}
    <div class="ga-foot">
      <small>${date}</small>
      ${
        owner.productionId
          ? ''
          : `<button class="textlink" data-do="${retired ? 'restore' : 'retire'}-project" data-id="${esc(owner.id)}" title="${action} project · ${esc(name)}">
      ${icon(retired ? 'rotate-ccw' : 'archive', 15)} ${action}</button>`
      }
    </div></article>`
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
  return `<div class="production-row" data-key="${esc(item.id)}">
    <a href="${href}">
      <div class="cover">${artwork(item)}</div>
      <div><h3 title="${esc(name)}">${esc(name)}</h3><small>${modeName(item)} · ${progress([item])}</small></div>
      <small>${when(item.updatedAt)}</small>${icon('arrow-right', 16)}
    </a>
    ${archived ? `<button class="btn" data-do="restore" data-id="${id}">${icon('archive-restore', 15)} Restore</button>` : ''}
    <button class="icon-btn" data-do="retire-production" data-id="${id}" title="Retire production" aria-label="Retire ${esc(name)}">${icon('trash-2', 16)}</button>
  </div>`
}

function retiredRow(item) {
  const due = item.retirementDueAt
  return `<div class="production-row" data-key="${esc(item.id)}">
    <div><h3>${esc(item.name)}</h3><small>${modeName(item)} · ${due ? 'Deletes ' + when(due) : 'Cleanup paused · Restore and retire again to reschedule'}</small></div>
    <button class="btn" data-do="restore-production" data-id="${item.id}">${icon('rotate-ccw', 15)} Restore</button>
  </div>`
}

export function overview({ owner, name, active, archived, retired }, agentButton) {
  const base = '#p/' + owner.id
  return `<header class="heading project-heading"><div><div class="eyebrow">Project overview</div>
    <div class="title"><h1 title="${esc(name)}">${esc(name)}</h1>
    <button class="icon-btn" data-do="rename" aria-label="Rename project" title="Rename project">${icon('pencil', 16)}</button>
    <button class="icon-btn" data-do="folder" aria-label="Open folder" title="Open folder">${icon('folder-open', 16)}</button>
    <button class="icon-btn" data-do="retire-project" aria-label="Retire project" title="Retire project">${icon('archive', 16)}</button></div>
    </div><div class="actions">${agentButton}<button class="btn primary" data-do="add-production">${icon('plus', 17)} Add production</button></div></header>
    <div class="project-links">
      <a class="panel" href="${base}/brief">${icon('notebook-pen', 21)}<h3>Project brief</h3><p>Set the goals and audience for every production.</p></a>
      <a class="panel" href="${base}/direction">${icon('swatch-book', 21)}<h3>Style &amp; memory</h3><p>Manage preferences, decisions and references.</p></a>
      <a class="panel" href="${base}/assets">${icon('files', 21)}<h3>Shared assets</h3><p>Reuse ${owner.stats.files ? count(owner.stats.files, 'file') : 'files'} across videos and slide decks.</p></a>
    </div>
    <div class="bar"><h2>Productions <small>${active.length}</small></h2>
      <button class="btn" data-do="project-storage">${icon('hard-drive', 16)} Project storage</button>
    </div>
    ${
      retired.length
        ? `<details open class="project-archive retired-productions"><summary>Retired productions (${retired.length})</summary>
      <div class="panel production-list">${retired.map(retiredRow).join('')}</div></details>`
        : ''
    }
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
  const state = item.retired
    ? 'Retired'
    : release
      ? item.consumed
        ? 'Consumed'
        : 'Published'
      : item.open
        ? item.open + ' open'
        : ''
  return `<a class="library-match" data-key="${esc(projectId)}/${esc(targetId)}" data-view="${view}" href="#p/${esc(projectId)}/${view}/${esc(targetId)}">
    <span class="library-icon">${icon(glyph, 17)}</span>
    <span class="library-label"><strong>${esc(title || name)}</strong>
      <small title="${esc(location)}">${esc(location)}</small></span>
    ${state ? `<small>${esc(state)}</small>` : ''}
    <span class="library-place">${place} ${icon('arrow-right', 14)}</span></a>`
}

const scopes = {
  all: 'All',
  projects: 'Projects',
  productions: 'Productions',
  videos: 'Videos',
  shorts: 'Shorts',
  decks: 'Decks'
}
const formats = {
  videos: ['Video', 'clapperboard'],
  shorts: ['Short', 'smartphone'],
  decks: ['Deck', 'presentation']
}
const date = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })

function browseRow({ item, group, stats, retired, formats: types }) {
  const { active, staged, consumed, open, updatedAt, pending } = stats
  const base = '#p/' + item.id
  const updated = new Date(updatedAt)
  const today = updated.toDateString() === new Date().toDateString()
  function gallery(tab, key) {
    // When multiple formats share an older production, link to the
    // gallery with work in this category rather than the default mode.
    const type = types.find((type) => item.stats.browse[type][key])
    const mode = type === 'decks' ? 'slides' : 'video'
    return base + '/' + tab + (mode === item.mode ? '' : '?mode=' + mode)
  }
  const action = (href, label) =>
    `<a class="browse-action" href="${href}">${label} ${icon('arrow-right', 14)}</a>`
  const next = []
  if (retired) {
    // A project's deadline and Restore cover all of its productions.
    const { owner } = group
    const whole = !!owner.retired
    const due = (whole ? owner : item).retirementDueAt
    next.push(
      `<button class="textlink" data-do="restore-${whole ? 'project' : 'production'}" data-id="${esc(whole ? owner.id : item.id)}">${icon('rotate-ccw', 14)} Restore${whole ? ' project' : ''}</button>`,
      `<span>${due ? 'Deletes ' + date.format(new Date(due)) : 'Cleanup paused'}</span>`
    )
  } else if (open) next.push(action(gallery('review', 'open'), count(open, 'open note')))
  if (staged && !retired)
    next.push(action(gallery('release', 'staged'), 'Open release' + (staged > 1 ? 's' : '')))
  if (!next.length && pending)
    next.push(
      active
        ? action(gallery('review', 'active'), 'Review draft' + (active > 1 ? 's' : ''))
        : action(base + '/story', 'Plan story')
    )
  const project =
    group.owner.projectOnly && !group.owner.retired
      ? `<a href="#p/${esc(group.owner.id)}" title="${esc(group.name)}">${esc(group.name)}</a>`
      : esc(group.name)
  const links = {
    review: ['review', 'review', stats.review],
    published: ['release', 'staged', staged],
    consumed: ['release/consumed', 'consumed', consumed]
  }
  const badges = stagesOf(stats, retired).map((stage) => {
    if (stage === 'retired') return `<span data-stage="retired">${stages.retired}</span>`
    const [tab, key, total] = links[stage]
    return `<a data-stage="${stage}" href="${gallery(tab, key)}">${stages[stage]}${total > 1 ? ' · ' + total : ''}</a>`
  })
  return `<article class="browse-row" data-key="${esc(item.id)}" data-production="${esc(item.id)}">
    <div class="browse-title">
      ${
        retired
          ? `<span class="browse-name" title="${esc(item.name)}">${esc(item.name)}</span>`
          : `<a class="browse-name" href="${esc(item.href)}" title="${esc(item.name)}">${esc(item.name)}</a>`
      }
      <small>${project}</small>
    </div>
    <div class="browse-format">${types
      .map((type) => {
        const [name, glyph] = formats[type]
        return `<span>${icon(glyph, 15)} ${name}</span>`
      })
      .join('')}</div>
    <div class="browse-status">${badges.join('') || '<span>No drafts yet</span>'}</div>
    <div class="browse-next">${next.join('') || '<span>None</span>'}</div>
    <time datetime="${esc(updatedAt)}" title="${when(updatedAt)}">${(today ? time : date).format(updated)}</time>
  </article>`
}

const listHeader = `<div class="browse-heading">
  <span>Production</span><span>Format</span><span>Status</span><span>Next step</span><span>Updated</span>
</div>`

export function mountLibrary(el, projects, groups, api, retired) {
  const active = groups.filter((group) => !group.owner.retired)
  const visible = retired ? groups.filter((group) => group.owner.retired) : active
  const recent = !retired && active.find((group) => group.last)
  const tabs = `<nav class="ga-status" aria-label="Project status">
      <a href="#home" ${retired ? '' : 'aria-current="page"'}>Active <small>${active.length}</small></a>
      <a href="#home/retired" ${retired ? 'aria-current="page"' : ''}>Retired <small>${groups.length - active.length}</small></a>
    </nav>`
  if (!visible.length && !el.querySelector('input[type=search]')?.value) {
    const empty = retired
      ? 'No retired projects.'
      : 'No active projects. Restore a retired project or create a new one.'
    el.innerHTML = `<div class="bar">${tabs}</div><div class="empty">${empty}</div>`
    return
  }
  const saved = history.state || {}
  const previous = el.querySelector('input[type=search]')
  const visibleCount = el.querySelectorAll('.browse-row, .ga-card').length
  let scope = !retired && Object.hasOwn(scopes, saved.libraryScope) ? saved.libraryScope : 'all'
  const counts = browse(groups, {}).counts
  paint(
    el,
    `${
      retired
        ? ''
        : `<div class="browse-scopes" role="group" aria-label="Search scope">${Object.entries(scopes)
            .map(
              ([id, label]) =>
                `<button data-scope="${id}">${label}${id === 'all' ? '' : ` <small>${counts[id]}</small>`}</button>`
            )
            .join('')}</div>`
    }
    <div class="browse-controls">
      <label class="search">${icon('search', 17)}
        <input type="search" maxlength="512" aria-label="Search projects"></label>
      ${tabs}
      <div class="browse-filters" hidden>
        <div class="browse-chips" role="group" aria-label="Filter by status">${Object.entries(stages)
          .map(([id, label]) => `<button data-stage="${id}">${label} <small></small></button>`)
          .join('')}</div>
        <select aria-label="Sort by">
          <option value="recent">Recently visited</option>
          <option value="updated">Latest updates</option>
          <option value="name">Name A–Z</option>
          <option value="unconsumed">Not consumed first</option>
          <option value="consumed">Consumed first</option>
        </select>
      </div>
    </div>
    ${recent ? continueWorking(recent) : ''}
    ${retired ? '<p>Restore a project before its deadline to cancel permanent deletion. If cleanup is paused, restore and retire it again to set a new deadline.</p>' : ''}
    <div class="library-sections">
      <section class="library-projects"><h3 hidden></h3>
        <div class="cards library" data-key="library-cards"></div>
        <button class="btn library-more" hidden></button></section>
      <section class="library-results" aria-live="polite" hidden></section>
    </div><div class="empty" id="none" hidden><h3></h3><button class="textlink">Clear filters</button></div>`,
    '.library, .browse-list, .library-results'
  )
  const $ = (sel) => el.querySelector(sel)
  const input = $('input')
  const chips = [...el.querySelectorAll('.browse-chips button')]
  const status = new Set(
    Array.isArray(saved.libraryStatus)
      ? saved.libraryStatus.filter((stage) => Object.hasOwn(stages, stage))
      : []
  )
  const title = document.querySelector('.library-heading h1')
  const sort = $('[aria-label="Sort by"]')
  const grid = $('.library, .browse-list')
  const more = $('.library-more')
  const results = $('.library-results')
  const panel = $('.library-projects')
  const byId = new Map(projects.map((p) => [p.id, p]))
  const listing = () => scope !== 'all' && scope !== 'projects'
  let timer, controller, matches, shown
  function appendCards(count = pageSize, replace = false) {
    const next = matches.slice(shown, shown + count)
    const query = input.value.toLowerCase().trim()
    const html = listing() ? next.map(browseRow) : next.map((row) => card(row, scope, query))
    if (replace) paint(grid, (listing() ? listHeader : '') + html.join(''))
    else grid.insertAdjacentHTML('beforeend', html.join(''))
    observePosters()
    shown += next.length
    const left = matches.length - shown
    more.hidden = !left
    more.textContent = 'Show ' + Math.min(pageSize, left) + ' more · ' + left + ' remaining'
  }
  more.onclick = () => appendCards()

  async function search(query, signal) {
    try {
      const params = new URLSearchParams({ q: query })
      if (listing()) {
        params.set('scope', scope)
        params.set('status', [...status].join())
      }
      const { items, total } = await api('search?' + params, undefined, signal)
      if (signal.aborted) return
      const count = total > items.length ? items.length + ' of ' + total : total
      results.hidden = !items.length
      paint(
        results,
        `<h3>${listing() ? 'Matching files' : 'Files across projects'} <small>${esc(count)}</small></h3>
        <div class="panel">${items.map((item) => fileMatch(item, byId.get(item.projectId)?.production?.name)).join('')}</div>
        ${total > items.length ? '<p>Refine your search to see other matches.</p>' : ''}`
      )
      $('#none').hidden = !!matches.length || !!items.length
      panel.querySelector('h3').hidden = !listing() && !items.length
    } catch (error) {
      if (signal.aborted) return
      // A disconnect after the snapshot can interrupt just the file search.
      // Cancel this retry too if another query or navigation supersedes it.
      if (!navigator.onLine)
        window.addEventListener('online', () => search(query, signal), { once: true, signal })
      results.innerHTML = `<p class="warning">File search unavailable. ${esc(error.message)}</p>`
    }
  }

  function cancel() {
    clearTimeout(timer)
    controller?.abort()
  }
  function filter(size) {
    cancel()
    const query = input.value.toLowerCase().trim()
    const global = scope === 'all'
    const list = listing()
    const label = scopes[scope].toLowerCase()
    title.textContent = global ? 'Projects' : scopes[scope]
    for (const button of el.querySelectorAll('[data-scope]'))
      button.setAttribute('aria-pressed', String(scope === button.dataset.scope))
    input.placeholder = retired
      ? 'Search projects and productions'
      : global
        ? 'Search projects, productions and files'
        : list
          ? 'Search ' + label + ' and their files'
          : 'Search by project name'
    input.setAttribute('aria-label', global ? input.placeholder : 'Search ' + label)
    $('.ga-status').hidden = !global
    $('.browse-filters').hidden = global
    sort.options[0].hidden = list
    if (list && sort.value === 'recent') sort.value = 'updated'
    const resuming = recent && global && !query
    if (recent) $('.resume').hidden = !resuming
    const found = browse(groups, { scope, query, status: [...status], sort: sort.value })
    for (const chip of chips) {
      const { stage } = chip.dataset
      chip.setAttribute('aria-pressed', String(status.has(stage)))
      chip.querySelector('small').textContent = found.totals[stage]
    }
    matches = retired
      ? visible
          .filter((group) =>
            [group.name, ...group.active.map((item) => item.name)].some((name) =>
              name.toLowerCase().includes(query)
            )
          )
          .map((group) => ({ group, item: group.last }))
      : found.rows
    if (resuming) matches = matches.filter((row) => row.group !== recent)
    shown = 0
    grid.className = list ? 'panel browse-list' : 'cards library'
    appendCards(size, true)
    panel.hidden = !matches.length
    panel.querySelector('h3').hidden = global && !query
    // The page heading already names the section.
    panel.querySelector('h3').innerHTML = global
      ? `Projects <small>${matches.length}</small>`
      : `<small>${count(matches.length, label.slice(0, -1))}</small>`
    const files = query && !retired && scope !== 'projects'
    $('#none').hidden = !!resuming || !!files || !!matches.length
    $('#none h3').textContent =
      query || status.size
        ? 'No matching ' +
          (global ? (retired ? 'projects or productions' : 'projects, productions or files') : label) +
          '.'
        : 'No ' + label + ' yet.'
    $('#none button').hidden = !query && !status.size
    results.hidden = !files
    if (!files) {
      results.replaceChildren()
      return
    }
    if (!size || !results.firstChild) results.innerHTML = '<p>Searching files…</p>'
    controller = new AbortController()
    timer = setTimeout(() => search(query, controller.signal), 160)
  }
  // Restore the search and visible cards on Back without putting feedback
  // or other private text into the browser's location bar.
  function remember() {
    history.replaceState(
      {
        libraryQuery: input.value,
        libraryShown: shown,
        libraryScope: scope,
        librarySort: sort.value,
        libraryStatus: [...status]
      },
      ''
    )
  }
  el.onclick = (event) => {
    const button = event.target.closest('[data-scope], [data-show-productions], .browse-chips button')
    if (button?.dataset.stage) {
      const { stage } = button.dataset
      if (!status.delete(stage)) status.add(stage)
      filter()
    } else if (button) {
      scope = button.dataset.scope || 'productions'
      if (scope === 'all') {
        status.clear()
        sort.value = 'recent'
      }
      filter()
      if (!button.isConnected) input.focus()
    }
    remember()
  }
  $('#none button').onclick = () => {
    input.value = ''
    status.clear()
    input.focus()
    filter()
  }
  if (!previous) input.value = saved.libraryQuery || ''
  sort.value = saved.librarySort || 'recent'
  if (!sort.value) sort.value = 'recent'
  el.onchange = remember
  input.oninput = sort.onchange = () => filter()
  filter(Math.max(pageSize, visibleCount, saved.libraryShown || 0))
  return cancel
}
