import { paint as updateRows } from './changes.js'
import { esc, icon } from './ui.js'

const groups = {
  Clips: ['film', /\.(mp4|mov|webm|m4v|mkv|avi|mpg|mpeg|m2ts|mts|ogv|wmv|flv|mxf|3gp)$/i],
  Thumbnails: ['panels-top-left'],
  Images: ['image', /\.(png|jpe?g|gif|webp|svg|avif|heic|heif|tiff?|bmp|ico|psd|dng|jxl)$/i],
  Audio: ['audio-lines', /\.(wav|mp3|m4a|ogg|oga|aac|flac|aiff?|opus|wma)$/i],
  HTML: ['app-window'],
  Text: ['file-text', /\.(txt|md|mdx|srt|vtt|ass|ssa|csv|tsv|log|rtf|text|markdown)$/i],
  JSON: ['braces', /\.(json|jsonl|ndjson|jsonc|json5)$/i],
  Documents: ['files', /\.(pdf|docx?|pptx?|xlsx?|key|pages|numbers|ods|odt|odp|html?)$/i],
  Other: ['file']
}

export const assetDefaults = () => ({ kind: '', type: '', query: '', limit: 40 })
export const isHtmlAsset = (file) => /\.html?$/i.test(file.name) && !/^Drafts\/Slides\//i.test(file.path)

export function assetGroups(files) {
  const thumbs = new Set()
  for (const file of files) {
    for (const id of file.thumbnailIds || []) thumbs.add(id)
    if (file.thumbnailSourceId) {
      thumbs.add(file.id)
      thumbs.add(file.thumbnailSourceId)
    }
  }
  const buckets = new Map(Object.keys(groups).map((name) => [name, []]))
  for (const file of [...files].reverse()) {
    const type = isHtmlAsset(file)
      ? 'HTML'
      : Object.keys(groups).find((key) => groups[key][1]?.test(file.name)) || 'Other'
    const thumbnail =
      type === 'Images' &&
      (thumbs.has(file.id) || /(?:^|[\/_. -])thumb(?:nail)?s?(?=\d|[\/_. -])/i.test(file.path))
    buckets.get(thumbnail ? 'Thumbnails' : type).push(file)
  }
  return buckets
}

// Keep the first view small even for projects with thousands of generated files.
// Filter the complete index, including files beyond the visible preview rows.
export function mountAssetGroups(view, files, state, card) {
  const buckets = assetGroups(files)
  const search = view.querySelector('.file-search input')
  const location = view.querySelector('[aria-label="File location"]')
  const tabs = view.querySelector('.asset-types')
  const grid = view.querySelector('.asset-groups')
  const count = view.querySelector('[data-file-count]')
  const more = 40
  search.value = state.query
  location.value = state.kind

  function paint() {
    const query = state.query.toLowerCase().trim()
    const matches = []
    let total = 0
    for (const [name, rows] of buckets) {
      const shown = rows.filter(
        (f) =>
          (!state.kind || state.kind === f.kind) &&
          (!query || [f.path, f.title, ...(f.tags || [])].join(' ').toLowerCase().includes(query))
      )
      if (shown.length) matches.push([name, shown])
      total += shown.length
    }
    const tab = (name, n) =>
      `<button data-type="${name}" aria-pressed="${state.type === name}">${name || 'All'} <small>${n}</small></button>`
    if (state.type && !matches.some(([name]) => name === state.type)) {
      if (query) matches.push([state.type, []])
      else state.type = ''
    }
    updateRows(tabs, tab('', total) + matches.map(([name, rows]) => tab(name, rows.length)).join(''))
    tabs.hidden = !total && !state.type
    const visible = matches.filter(([name]) => !state.type || name === state.type)
    count.textContent = state.type ? visible[0][1].length : total
    view.querySelector('#no-files').hidden = Number(count.textContent) > 0
    const limit = state.type ? state.limit : 4
    const html = visible
      .map(([name, rows]) => {
        if (!rows.length) return ''
        const compact = ['Audio', 'Text', 'JSON', 'Other'].includes(name)
        const remaining = rows.length - limit
        return `<section class="asset-section" data-key="${name}" data-group="${name}">
        <header><h3>${icon(groups[name][0], 18)} ${name} <small>${rows.length}</small></h3>
        ${remaining > 0 && !state.type ? `<button class="textlink" data-all="${name}">Show all ${rows.length} ${icon('arrow-right', 14)}</button>` : ''}</header>
        <div class="cards files${compact ? ' asset-list' : ''}">${rows.slice(0, limit).map(card).join('')}</div>
        ${remaining > 0 && state.type ? `<button class="btn asset-more" data-more>Show ${Math.min(more, remaining)} more · ${remaining} remaining</button>` : ''}
      </section>`
      })
      .join('')
    updateRows(grid, html)
  }
  function focusType(type) {
    state.type = type
    state.limit = more
    paint()
  }
  tabs.onclick = (event) => {
    const button = event.target.closest('[data-type]')
    if (button) focusType(button.dataset.type)
  }
  grid.onclick = (event) => {
    const button = event.target.closest('[data-all]')
    if (button) {
      focusType(button.dataset.all)
      tabs.scrollIntoView({ block: 'nearest' })
    } else if (event.target.closest('[data-more]')) {
      state.limit += more
      paint()
    }
  }
  search.oninput = () => {
    state.query = search.value
    focusType(state.type)
  }
  location.onchange = () => {
    state.kind = location.value
    focusType(state.type)
  }
  const clear = view.querySelector('[data-clear-filter]')
  if (clear)
    clear.onclick = () => {
      search.value = state.query = ''
      location.value = state.kind = ''
      focusType('')
    }
  paint()
}
