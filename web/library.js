import { art, esc, icon, when } from './ui.js'

export const referenceBytes = (data) =>
  data.detached.bytes + data.references.reduce((sum, ref) => sum + (ref.size || 0), 0)
export const libraryBytes = (data) =>
  referenceBytes(data) + data.projects.reduce((sum, p) => sum + p.stats.bytes, 0)

const pageSize = 24
const places = {
  review: ['Review', 'message-square'],
  release: ['Release', 'package'],
  assets: ['Assets', 'files']
}

function card(project) {
  const { id, template, name, mode, updatedAt, stats } = project
  const { active, open, staged, consumed, beats, files, cover } = stats
  const progress = [
    active && active + (active === 1 ? ' review' : ' reviews'),
    open && open + (open === 1 ? ' open note' : ' open notes'),
    staged && staged + ' staged',
    consumed && consumed + ' consumed'
  ]
    .filter(Boolean)
    .join(' · ')
  const counts =
    beats + (beats === 1 ? ' beat' : ' beats') + ' · ' + files + (files === 1 ? ' file' : ' files')
  const src =
    cover &&
    '/' +
      (/\.(mp4|mov|m4v|webm|pdf)$/i.test(cover.name) ? 'poster' : 'media') +
      '/' +
      id +
      '/' +
      cover.id
  const video = mode === 'video'
  return `<a href="#p/${id}" class="card production">
    <div class="cover">${src ? `<img loading="lazy" src="${esc(src)}" alt="">` : art(template)}
    <span>${icon(video ? 'video' : 'presentation', 15)} ${video ? 'Video' : 'Slides'}</span></div>
    <div><h3>${esc(name)}</h3><p>${progress || counts}</p><small>${when(updatedAt)}</small></div></a>`
}

function fileMatch(item) {
  const { projectId, projectName, path, title, name, view, targetId } = item
  const [place, glyph] = places[view]
  const release = view === 'release'
  const state = release
    ? item.consumed
      ? 'Consumed'
      : 'Staged'
    : item.retired
      ? 'Retired'
      : item.open
        ? item.open + ' open'
        : ''
  return `<a class="library-match" data-view="${view}" href="#p/${esc(projectId)}/${view}/${esc(targetId)}"
    ${release ? 'target="_blank" rel="noopener"' : ''}>
    <span class="library-icon">${icon(glyph, 17)}</span>
    <span class="library-label"><strong>${esc(title || name)}</strong>
      <small title="${esc(projectName + ' · ' + path)}">${esc(projectName)} · ${esc(path)}</small></span>
    ${state ? `<small>${esc(state)}</small>` : ''}
    <span class="library-place">${place} ${icon(release ? 'arrow-up-right' : 'arrow-right', 14)}</span></a>`
}

export function mountLibrary(el, projects, api) {
  el.innerHTML = `<div class="bar"><h2></h2>
    <label class="search">${icon('search', 16)}
    <input type="search" maxlength="512" aria-label="Search productions" placeholder="Search productions, files and feedback"></label></div>
    <div class="library-sections">
      <section class="library-projects"><h3 hidden></h3>
        <div class="cards library"></div>
        <button class="btn library-more" hidden></button></section>
      <section class="library-results" aria-live="polite" hidden></section>
    </div><p id="none" hidden>No matching productions or files.</p>`
  const $ = (sel) => el.querySelector(sel)
  const input = $('input')
  const grid = $('.library')
  const more = $('.library-more')
  const results = $('.library-results')
  const panel = $('.library-projects')
  let timer, controller, matches, shown
  function appendCards(count = pageSize) {
    const next = matches.slice(shown, shown + count)
    grid.insertAdjacentHTML('beforeend', next.map(card).join(''))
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
      results.innerHTML = `<h3>Files across productions <small>${esc(count)}</small></h3>
        <div class="panel">${items.map(fileMatch).join('')}</div>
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
    matches = query ? projects.filter((p) => p.name.toLowerCase().includes(query)) : projects
    shown = 0
    grid.replaceChildren()
    appendCards(count)
    $('h2').innerHTML = query ? 'Search results' : `All productions <small>${projects.length}</small>`
    panel.hidden = !matches.length
    panel.querySelector('h3').hidden = !query
    panel.querySelector('h3').innerHTML = `Productions <small>${matches.length}</small>`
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
