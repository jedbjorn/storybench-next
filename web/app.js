import { fileVersion, paint, watchChanges } from './changes.js'
import { quotaDialog } from './quota.js'
import { projectStorage } from './project-storage.js'
import { assetDefaults, isHtmlAsset } from './assets.js'
import { addHtmlFolder } from './html-folder.js'
import { importFromDisk } from './source-import.js'
import { updatesDialog } from './updates.js'
import { agentSettings, mountSettings } from './delegation.js'
import { mountCost } from './cost.js'
import { createChat } from './chat.js'
import { mountArcs, optionsUrl, storyRoute } from './arcs.js'
import { mountProfile } from './style-profile.js'
import { mountStyle } from './references.js'
import { optionEditor, optionsView } from './options.js'
import { icon, esc, when, size, art } from './ui.js'
import { mountGallery, openNotes, releaseFiles } from './gallery.js'
import { editDetails, packageIds, videoPackage, needsPublishing, publishHint } from './delivery.js'
import { isDeck, publishDeckDialog } from './deck.js'
import {
  mountLibrary,
  mountProductionPicker,
  observePosters,
  libraryBytes,
  projectGroups,
  modeIcon,
  productionTabs,
  overview
} from './library.js'
import { mountBrief, mountProject } from './project.js'
import { templates } from './templates.js'
import {
  mountAssets,
  previewHtml,
  preview,
  uploadDialog,
  productionHeading,
  productionType,
  story,
  editBeat,
  episodeLabel,
  stylePage,
  storagePage
} from './views.js'
const $ = (q) => document.querySelector(q),
  app = $('#app'),
  modal = $('#modal')
let data,
  groups,
  group,
  p,
  page,
  pid,
  teardown,
  syncEditor,
  referenceDrop,
  storyOptions,
  closePicker,
  viewer,
  viewContext,
  timer,
  plan,
  assetState = assetDefaults(),
  picked = new Set(),
  renderId = 0
function toast(message) {
  if (modal.open && $('.dialog-error')) {
    const note = $('.dialog-error')
    note.hidden = false
    note.textContent = message
  }
  const el = $('.toast')
  el.hidden = false
  el.textContent = message
  clearTimeout(timer)
  timer = setTimeout(() => (el.hidden = true), 4500)
}
async function api(url, body, signal) {
  const res = await fetch(
    '/api/' + url,
    body == null
      ? { signal }
      : {
          method: 'POST',
          signal,
          headers: { 'X-Storybench': '1' },
          body: body instanceof File || body instanceof FormData ? body : JSON.stringify(body)
        }
  )
  const value = await res.json()
  if (!res.ok)
    throw Object.assign(Error(value.error || 'Could not complete the request'), { status: res.status })
  return value
}
// A missing desktop renderer shouldn't leave broken images on project cards.
app.addEventListener(
  'error',
  (event) => {
    const img = event.target
    if (img.matches('img[data-art]')) img.outerHTML = art(img.dataset.art)
  },
  true
)
window.addEventListener('unhandledrejection', (e) => {
  toast(e.reason.message)
  if (!data) app.textContent = e.reason.message
})
const libraryScope = { id: 'library', mode: 'library', name: 'Library' }
const changes = watchChanges({
  api,
  current: () => ({
    page,
    project: p,
    decisions: $('#view [data-posture-revision]'),
    roster: !viewer && group?.owner.projectOnly && group.owner.id
  }),
  activity(next) {
    chat.syncPreset(next.presetState)
    syncEditor?.(next.presetState)
    chat.activity(next.approvals || [], [libraryScope, ...data.projects], next.questions || [])
    showActivity(next)
  },
  canSync,
  refreshRoster,
  refresh: (background, signal) => render({ background, signal })
})
const chat = createChat({
  api,
  toast,
  refresh(id, round) {
    // The cursor may already have delivered this turn's round while the
    // creator was viewing its parent. Use the same reader in either order.
    if (id === pid && storyOptions?.afterChat(round)) changes.invalidate()
    else changes.wake()
  }
})
// A disk scan or an agent can advance the revision while a form is open.
// Retry once only when the edit still applies to the same unchanged content.
function independentEdit(op, body, base, fresh) {
  if (!fresh || fresh.revision <= base.revision || fresh.retired || fresh.mode !== base.mode)
    return false
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const file = (project, id) => project.files.find((item) => item.id === id)
  if (op === 'retire-production' || (op === 'update' && Object.hasOwn(body.patch, 'archived'))) {
    if (
      !['folder', 'productionId', 'name', 'archived', 'fixedMode'].every(
        (key) => base[key] === fresh[key]
      )
    )
      return false
    if (op === 'update') return Object.keys(body.patch).length === 1
    // Retirement also schedules the files for deletion. Never carry the
    // confirmation over to a different file inventory.
    return (
      body.retired &&
      base.files.length === fresh.files.length &&
      base.files.every((item, index) => same(item, fresh.files[index]))
    )
  }
  if (op === 'deliverable' || op === 'release') {
    const target = file(base, body.fileId)
    if (
      !target ||
      base.folder !== fresh.folder ||
      base.productionId !== fresh.productionId ||
      !same(target, file(fresh, body.fileId))
    )
      return false
    // Publishing can copy captions and thumbnails from separate assets.
    const inputs = { ...target, ...body.patch }
    if (inputs.thumbnailIds?.length && !inputs.canvaUrl) {
      // The package also inherits the design link from the matching option.
      const designs = (project) =>
        project.options.filter((option) => inputs.thumbnailIds.includes(option.fileId))
      if (!same(designs(base), designs(fresh))) return false
    }
    const replaced = body.patch?.thumbnailIds ? target.thumbnailIds || [] : []
    return [...packageIds(inputs), ...replaced, body.patch?.previousId].every(
      (id) => !id || (file(base, id) && same(file(base, id), file(fresh, id)))
    )
  }
  const fields = Object.keys(body.patch)
  if (
    !fields.every(
      (key) =>
        ['name', 'brief', 'beats', 'shortBeats', 'style', 'notes'].includes(key) &&
        same(base[key], fresh[key])
    )
  )
    return false
  if (body.patch.notes) {
    const targets = new Set(
      body.patch.notes.filter((note, i) => !same(note, base.notes[i])).map((note) => note.fileId)
    )
    for (const id of targets) if (!file(base, id) || !same(file(base, id), file(fresh, id))) return false
  }
  return true
}

async function post(op, body = {}, uploads = []) {
  const base = p
  const hash = location.hash
  const url = op + (base ? '/' + base.id : '')
  const expected = base?.revision + uploads.length
  // Each completed upload accounts for one revision. A gap means another
  // writer intervened, so verify the package before applying the selection.
  let conflict
  if (uploads.length && body.revision !== expected) {
    conflict = Error(
      'This release changed. Your uploaded images are in Assets. Reopen Manage thumbnails to review them.'
    )
  } else {
    try {
      return await api(url, body)
    } catch (error) {
      if (
        error.status !== 409 ||
        !(
          op === 'release' ||
          op === 'retire-production' ||
          (['update', 'deliverable'].includes(op) && body.patch)
        ) ||
        body.revision !== expected
      )
        throw error
      conflict = error
    }
  }
  const state = await api('state?project=' + base.id)
  const fresh = state.projects.find((item) => item.id === base.id)
  if (p !== base || hash !== location.hash) throw conflict
  // A legacy mixed-mode gallery can override the mode for display only.
  const original = data.projects.find((item) => item.id === base.id)
  const inputs = uploads.length
    ? { ...original, revision: expected, files: [...original.files, ...uploads] }
    : original
  if (!independentEdit(op, body, inputs, fresh)) {
    // A linked asset may have changed without invalidating the gallery.
    // Keep open edits intact and install its new snapshot when safe.
    if (fresh?.revision !== original.revision) changes.invalidate()
    throw conflict
  }
  return api(url, { ...body, revision: fresh.revision })
}
const media = (f, download = false) =>
  '/media/' + p.id + '/' + f.id + (download ? '?download' : fileVersion(f))
const poster = (f) => '/poster/' + p.id + '/' + f.id + fileVersion(f)
const nav = (to, label, n, active = page === to) =>
  `<a href="#${esc(to)}" aria-label="${esc(label)}" title="${esc(label)}" class="nav ${active ? 'active' : ''}" ${active ? 'aria-current="page"' : ''}>${icon(n, 17)}<span>${esc(label)}</span></a>`

function projectNav({ owner, name, active } = group) {
  const base = 'p/' + owner.id
  function productionList(mode, title) {
    const rows = active.filter((row) => row.mode === mode)
    const closed = localStorage.getItem('storybench.group:' + owner.id + mode) === 'closed'
    return `<details data-mode="${mode}" ${!closed || rows.some(({ id }) => id === pid) ? 'open' : ''}>
      <summary>${icon('chevron-right', 14)}${title}<small>${rows.length}</small></summary>
      ${
        rows
          .map((row) => {
            const { open, staged } = row.stats
            const status = open
              ? open + (open === 1 ? ' open note' : ' open notes')
              : staged
                ? staged + ' staged'
                : ''
            return `<a href="${row.href}" data-key="${esc(row.id)}" class="nav ${row.id === pid ? 'active' : ''}" title="${esc(row.name)}${status && ' · ' + status}" ${row.id === pid ? 'aria-current="page"' : ''}>
          ${icon(modeIcon(row), 16)}<span>${esc(row.name)}</span>
          <small class="agent-activity" data-production="${row.id}" role="img" hidden></small>
          ${status ? `<small class="indicator ${open ? 'open-notes' : ''}" title="${status}" aria-label="${status}">${icon(open ? 'message-square' : 'package', 12)} ${open || staged}</small>` : ''}
        </a>`
          })
          .join('') ||
        `<button class="nav first-production" data-do="add-production" data-id="${mode}">${icon('plus', 15)} ${mode === 'video' ? 'New video' : 'New slide deck'}</button>`
      }
    </details>`
  }
  return `<nav aria-label="Project">
    ${nav('home', 'All projects', 'arrow-left')}
    <div class="project-name">${nav(base, name, 'folder', page === 'overview')}</div>
    ${nav(base + '/brief', 'Project brief', 'notebook-pen', p.projectOnly && page === 'brief')}
    ${nav(base + '/direction', 'Style & memory', 'swatch-book', p.projectOnly && page === 'direction')}
    ${nav(base + '/assets', 'Shared assets', 'files', p.projectOnly && page === 'assets')}
    <button class="nav add-production" data-do="add-production">${icon('plus', 16)} Add production</button>
    ${active.length ? `<label class="search">${icon('search', 15)}<input type="search" aria-label="Find production" placeholder="Find production"></label>` : ''}
    ${productionList('video', 'Videos')}${productionList('slides', 'Decks')}
    <p hidden>No matching productions.</p>
  </nav>`
}

const compact = window.matchMedia('(max-width: 900px)')
function sidebar() {
  const settings = `<nav aria-label="Settings">${nav('style', 'Global style', 'swatch-book')}${nav('agents', 'Connect agents', 'unplug')}${nav('cost', 'Cost', 'circle-dollar-sign')}${nav('storage', 'Storage', 'hard-drive')}<button class="nav" data-do="updates" aria-label="Updates" title="Check for updates">${icon('arrow-down-circle', 17)}<span>Updates</span></button></nav>`
  const libraryNav = `<nav>${nav('home', 'Projects', 'layout-grid')}</nav>
    <div class="recent"><h4>Recent projects</h4>${
      groups
        .filter((g) => !g.owner.retired)
        .slice(0, 6)
        .map((g) => nav(g.href.slice(1), g.name, 'folder', false))
        .join('') || '<p>Your projects will appear here.</p>'
    }</div><h4>Settings</h4>${settings}`
  return `<button class="rail-shade" data-do="collapse" aria-hidden="true" tabindex="-1"></button>
  <aside class="rail" id="sidebar" aria-label="Sidebar">
    <div class="rail-head">
      <a href="#home" class="brand"><img src="/mark.svg" width="28" alt="">Storybench</a>
      <button class="icon-btn" data-do="collapse" aria-label="Collapse sidebar" title="Collapse sidebar">${icon('panel-left-close', 17)}</button>
    </div>
    <div class="rail-scroll">${p && group.owner.projectOnly ? projectNav() : libraryNav}</div>
    ${p && group.owner.projectOnly ? `<details class="rail-settings"><summary class="nav">${icon('settings', 17)} Settings ${icon('chevron-down', 14)}</summary>${settings}</details>` : ''}
    <button class="root" data-do="root" title="${esc(data.root)}">${icon('folder-open', 19)}<span><b>${esc(data.root.split(/[\\/]/).filter(Boolean).pop() || 'Library')}</b><small>${size(libraryBytes(data))} in library</small></span>${icon('arrow-up-right', 15)}</button>
  </aside>`
}

function setRail(open, focus = false) {
  app.classList.toggle('rail-hidden', !open)
  $('main').inert = open && compact.matches
  if (focus) $(open ? '.rail-head button' : '[data-do=expand]').focus({ preventScroll: true })
}
function resetRail() {
  setRail(!compact.matches && localStorage.getItem('storybench.rail') !== 'closed')
}
compact.addEventListener('change', () => {
  if ($('main')) resetRail()
})
function showActivity({ running = [], questions = [], approvals = [] }) {
  const active = new Map()
  for (const id of running) active.set(id, ['Agent running', 'loader-circle'])
  for (const id of approvals) active.set(id, ['Awaiting approval', 'shield-check'])
  for (const id of questions) active.set(id, ['Pending question', 'message-circle-question'])
  for (const badge of document.querySelectorAll('.rail .agent-activity')) {
    const activity = active.get(badge.dataset.production)
    badge.hidden = !activity
    if (!activity || badge.title === activity[0]) continue
    const [label, glyph] = activity
    badge.title = label
    badge.setAttribute('aria-label', label)
    badge.classList.toggle('running', glyph === 'loader-circle')
    badge.innerHTML = icon(glyph, 15)
  }
}
function setupRail(background, activity = data) {
  if (!background) resetRail()
  const search = $('.rail input')
  if (!search) return
  showActivity(activity)
  const lists = document.querySelectorAll('.rail [data-mode]')
  const key = (list) => 'storybench.group:' + group.owner.id + list.dataset.mode
  const previous = new Map()
  if (search.value)
    for (const list of lists) previous.set(list, localStorage.getItem(key(list)) !== 'closed')
  for (const list of lists)
    list.ontoggle = () => {
      if (!search.value.trim() && list.isConnected)
        localStorage.setItem(key(list), list.open ? 'open' : 'closed')
    }
  search.oninput = () => {
    const term = search.value.toLowerCase().trim()
    let found = false
    for (const list of lists) {
      if (!previous.has(list)) previous.set(list, list.open)
      for (const a of list.querySelectorAll('a'))
        a.hidden = !a.querySelector('span').textContent.toLowerCase().includes(term)
      list.hidden = !!term && !list.querySelector('a:not([hidden])')
      list.open = term ? !list.hidden : previous.get(list)
      found ||= !list.hidden
    }
    if (!term) previous.clear()
    $('.rail nav p').hidden = found
  }
  if (search.value) search.oninput()
}

const templateCards = () =>
  Object.entries(templates)
    .map(
      ([k, t]) =>
        `<button data-do="new" data-id="${k}" class="card template">${art(k)}<div><b>${t.name}</b>${icon('arrow-up-right', 17)}<p>${t.description}</p></div></button>`
    )
    .join('')
const modes = { video: 'Video', slides: 'Slide deck' }
function sampleButton() {
  return '<button class="btn" data-do="sample">' + icon('train-front', 16) + ' Try sample deck</button>'
}
const usageButton = `<button class="dg-entry usage-toggle" data-do="quota" aria-label="Provider usage" title="Provider usage">${icon('gauge', 16)} <span>Usage</span></button>`
const agentButton = (scope) =>
  usageButton +
  `<button class="btn agent-toggle" data-do="chat" aria-controls="agent-pane" title="Open ${scope} chat">${icon('messages-square', 16)} Agent</button>`
function home(retired) {
  const onboarding =
    retired || localStorage.getItem('agents-setup:' + data.root)
      ? ''
      : `<aside class="dg-welcome">${icon('workflow', 22)}
    <div><h3>Bring your agents</h3><p>Install video and slide plugins or customize your delegation preset.</p></div>
    <a class="btn" href="#agents">Set up agents ${icon('arrow-right', 15)}</a>
    <button class="icon-btn" data-do="skip-setup" aria-label="Dismiss setup">${icon('x', 16)}</button></aside>`
  return `<header class="heading library-heading"><div><div class="eyebrow">Library</div><h1>Projects</h1></div><div class="actions">${agentButton('library')}${sampleButton()}<button class="btn primary" data-do="new">${icon('plus')} New project</button></div></header>
 ${
   !data.projects.length
     ? `<section class="start"><h2>Start with a template</h2><p>Choose a starting point for your first production. You can add videos and slide decks to the same project.</p><div class="cards templates">${templateCards()}</div></section>
 <div class="setup"><div>${icon('swatch-book', 26)}<h3>Make it yours</h3><p>Set a default voice and visual style for this library.</p><a href="#style">Set global style ${icon('arrow-right', 15)}</a></div>
 <div>${icon('unplug', 26)}<h3>Bring your agents</h3><p>Install video and slide plugins or customize your delegation preset.</p><a href="#agents">Set up agents ${icon('arrow-right', 15)}</a></div></div>`
     : `${onboarding}<section id="library"></section>`
 }
 `
}
const expandSidebar = () =>
  `<button class="btn expand-sidebar" data-do="expand" aria-controls="sidebar" aria-label="Open sidebar" title="Open sidebar">${icon('panel-left-open', 17)}<span>Menu</span></button>`
function project() {
  const isProject = p.projectOnly
  const parent = group.owner.projectOnly ? group.owner : null
  const up = parent
    ? `<a href="#p/${parent.id}" class="back" title="Project overview">${icon('folder', 16)}<span>${esc(group.name)}</span></a>`
    : `<a href="#home" class="back">${icon('arrow-left', 15)} All projects</a>`
  if (isProject)
    return page === 'overview'
      ? overview(group, agentButton('project'))
      : `<div class="agent-bar">${expandSidebar()}${up}${agentButton('project')}</div><div id="view"></div>`
  const open = openNotes(p, p.mode).length
  return `<div class="agent-bar">${expandSidebar()}${up}<a href="#agents/delegation" class="dg-entry" aria-label="Delegation presets" title="Delegation presets">${icon('workflow', 16)} <span>Delegation</span></a>${agentButton('production')}</div>
 ${productionHeading(p, modes)}
 <nav class="tabs" aria-label="Production">${productionTabs(p, page)
   .map(
     ([k, v]) =>
       `<a href="#p/${pid}/${k}" ${k === page ? 'aria-current="page" class="active"' : ''}>${v}${k === 'review' && open ? ' <em>' + open + '</em>' : ''}</a>`
   )
   .join('')}</nav>
 <div id="view"></div>`
}
function show(html, wide = false) {
  modal.className = wide ? 'wide' : ''
  modal.innerHTML =
    '<div class="dialog-error" role="alert" hidden></div><button data-do="close" class="icon-btn close" aria-label="Close dialog">' +
    icon('x') +
    '</button>' +
    html
  if (!modal.open) modal.showModal()
}
modal.addEventListener('close', () => {
  if (!modal.open) modal.innerHTML = ''
})
async function openPreview(file) {
  if (isHtmlAsset(file)) return previewHtml(p.id, file, { api, show, modal })
  show(preview(file, media), true)
  const text = modal.querySelector('.preview pre')
  if (text) {
    try {
      const response = await fetch(media(file))
      text.textContent = response.ok ? await response.text() : 'File unavailable'
    } catch {
      text.textContent = 'File unavailable'
    }
  }
}

// The dialog lives outside the page being patched. Only replace its contents
// when the displayed file or one of its bundled HTML resources changed.
function syncPreview(selected) {
  const id = modal.open && modal.querySelector('[data-preview-file]')?.dataset.previewFile
  if (!id) return true
  const current = p.files.find((f) => f.id === id)
  const next = selected?.files.find((f) => f.id === id && !f.missing)
  if (next && !selected.retired) {
    const folder =
      isHtmlAsset(next) && /^(Assets|Source)\/[^/]+\//.test(next.path)
        ? next.path.slice(0, next.path.lastIndexOf('/') + 1)
        : null
    const members = (project) =>
      project.files
        .filter((f) => !f.missing && f.path.startsWith(folder))
        .map((f) => [f.id, f.path, f.size, f.changedAt])
    if (
      current?.path === next.path &&
      current.changedAt === next.changedAt &&
      current.size === next.size &&
      (!folder || JSON.stringify(members(p)) === JSON.stringify(members(selected)))
    )
      return true
  }
  const player = modal.querySelector('audio, video')
  if (player && !player.paused) {
    player.dataset.replacing = ''
    return false
  }
  if (next && !selected.retired) void openPreview(next)
  else {
    modal.close()
    toast('That file is no longer available.')
  }
  return true
}
function promptForm(title, inside, submit, handler, wide = false) {
  show(
    `<form id="action"><h2>${esc(title)}</h2>${inside}<footer><button type="button" class="btn" data-do="close">Cancel</button><button class="btn primary">${esc(submit)}</button></footer></form>`,
    wide
  )
  $('#action').onsubmit = async (e) => {
    e.preventDefault()
    const form = e.target
    if (form.ariaBusy === 'true') return
    form.ariaBusy = 'true'
    try {
      await handler(new FormData(form), form)
      // A completed staging form may have been replaced with a separate offer.
      if (form.isConnected) modal.close()
    } catch (error) {
      if (form.isConnected) toast(error.message)
    } finally {
      form.ariaBusy = 'false'
    }
  }
}
function create(template, initialMode) {
  const parent = group?.owner
  const newProject = !parent
  const selected = initialMode || templates[template]?.mode || 'video'
  const formats = newProject ? { ...modes, empty: 'Empty project' } : modes
  const options = Object.entries(formats)
    .map(
      ([id, name]) =>
        `<label><input type="radio" name="mode" value="${id}" ${id === selected ? 'checked' : ''}>
      ${icon(id === 'video' ? 'clapperboard' : id === 'slides' ? 'presentation' : 'folder', 22)}${name}</label>`
    )
    .join('')
  promptForm(
    newProject ? 'New project' : 'Add production',
    `${newProject ? '' : `<p>In <strong>${esc(group.name)}</strong> · Shares the project brief, style and memory.</p>`}
    <label>${newProject ? 'Project' : 'Production'} name<input name="name" maxlength="140" placeholder="${newProject ? 'Give your project a name' : 'Give your production a name'}" required autofocus></label>
    ${newProject ? '<label>Project brief <small>Optional</small><textarea name="projectBrief" maxlength="16000" rows="2" placeholder="What should every production in this project share?"></textarea></label>' : ''}
    <fieldset class="format-picker"><legend>${newProject ? 'Start with' : 'Format'}</legend><div>${options}</div></fieldset>
    <label class="template-picker">Template<select name="template">${Object.entries(templates)
      .map(
        ([id, entry]) =>
          `<option value="${id}" ${id === (template || 'blank') ? 'selected' : ''}>${esc(entry.name)}</option>`
      )
      .join('')}</select></label>
    <details class="production-options" ${template ? 'open' : ''}>
      <summary>Production details <small>Optional</small></summary>
      ${newProject ? '<label>Production name<input name="initialName" maxlength="140" placeholder="Use project name"></label>' : ''}
      <label>Production notes<textarea name="brief" rows="3" placeholder="What’s specific to this production?"></textarea></label>
    </details>`,
    newProject ? 'Create project' : 'Create production',
    async (values) => {
      const { name, mode, initialName, template, brief, projectBrief } = Object.fromEntries(values)
      const initial = { name: initialName?.trim() || name, mode, template, brief }
      const result = newProject
        ? await api('create', {
            name,
            projectOnly: true,
            brief: projectBrief,
            ...(mode !== 'empty' && { initial })
          })
        : await api('output/' + parent.id, initial)
      if (parent?.id === group?.owner.id) {
        location.hash = 'p/' + result.id
        if (!newProject) toast('Production created')
      }
    }
  )
  modal.querySelector('[name=name]').focus()
}

function copyProduction(companion) {
  const source = p
  const mode = companion ? (p.mode === 'video' ? 'slides' : 'video') : p.mode
  const suffix = companion ? ' · ' + modes[mode] : ' · Copy'
  promptForm(
    companion ? 'Create companion ' + modes[mode].toLowerCase() : 'Duplicate production',
    `<p>Copy the production notes, beats, attached assets and sources from <strong>${esc(p.name)}</strong>. Privacy requirements carry over. Each production keeps its own edits, drafts, feedback and chat.</p>
    <label>Production name<input name="name" required autofocus maxlength="140" value="${esc(p.name.slice(0, 140 - suffix.length) + suffix)}"></label>`,
    companion ? 'Create companion' : 'Duplicate',
    async (values) => {
      const result = await api('output/' + source.id, {
        mode,
        sourceId: source.id,
        name: values.get('name')
      })
      if (source.id === pid) location.hash = 'p/' + result.id
    }
  )
  modal.querySelector('[name=name]').select()
}
async function save(patch) {
  try {
    await post('update', { revision: p.revision, patch })
    await render()
  } catch (e) {
    toast(e.message)
    throw e
  }
}
function canSync() {
  // Keep the original revision behind edits so the existing conflict checks
  // still compare with what the user saw when they began typing.
  if (document.hidden || storyOptions?.busy()) return false
  if (modal.open && modal.querySelector('[data-replacing]')?.paused === false) return false
  if (viewer?.replacing) {
    // Defer replacing the actual source while it is playing or being annotated.
    if ($('.rv-compose textarea')?.value || $('.rv-anchor [data-rv=clear]:not([hidden])')) return false
    if ([...app.querySelectorAll('video, audio')].some((el) => !el.paused)) return false
  }
  if (
    modal.open &&
    !modal.querySelector('.preview, .html-preview, form:not([aria-busy=true]) select[data-shared-file]')
  )
    return false
  if ($('#view [data-dirty], #view form[aria-busy=true], #styles[inert]')) return false
  if ($('#view .source-import input:disabled, .rv-compose[aria-busy=true]')) return false
  for (const field of document.querySelectorAll('#styles textarea, #policy input'))
    if (
      field.type === 'checkbox'
        ? field.checked !== field.defaultChecked
        : field.value !== field.defaultValue
    )
      return false
  return true
}

async function render({ background = false, signal } = {}) {
  const seq = ++renderId
  if (!background) changes.pause()
  try {
    await loadPage(seq, background, signal)
  } catch (error) {
    if (seq !== renderId) return
    if (!background) changes.retry()
    throw error
  }
}

function indexProjects(state) {
  const outputs = new Map(state.projects.map((item) => [item.id, item]))
  for (const { id: primary, production, outputIds } of state.projects) {
    if (!production || primary !== production.id) continue
    for (const id of outputIds) {
      const item = outputs.get(id)
      if (item?.productionId === production.id) item.production = production
    }
  }
  state.projects.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  return outputs
}

function refreshRoster(state, navigation, picker) {
  indexProjects(state)
  const next = projectGroups(state).find((row) => row.owner.id === group.owner.id)
  if (!next) return
  if (navigation) {
    paint($('.rail-scroll'), projectNav(next))
    setupRail(true, state)
    if (p.sourceId)
      paint(
        $('.production-heading .production-type'),
        productionType({ ...p, production: next.owner.production }, modes)
      )
  }
  if (picker && closePicker) {
    closePicker()
    closePicker = mountProductionPicker($('.story-productions'), next, p)
    observePosters()
  }
}

async function loadPage(seq, background, signal) {
  const read = (path) => api(path, null, signal)
  const hash = location.hash
  const [path, query] = hash.slice(1).split('?')
  const [route, id, tab, itemId] = path.split('/')
  let detail = itemId
  const state = await read('state?project=' + encodeURIComponent(route === 'p' ? id || '' : ''))
  if (seq !== renderId || hash !== location.hash) return
  const selected = route === 'p' && state.projects.find((item) => item.id === id)
  const requested = new URLSearchParams(query).get('storyFormat')
  let initialOptions =
    selected && !selected.projectOnly && (tab === 'arcs' || !tab || tab === 'story')
      ? await read(optionsUrl(id, detail, requested)).catch((error) => ({ error }))
      : undefined
  // Read secondary data before touching the DOM. An edit or navigation can
  // start while any of these requests is in flight.
  const cleanup = route === 'storage' && (await read('cleanup'))
  const events = selected && tab === 'history' && (await read('history/' + id))
  const briefId = page === 'brief' ? selected?.id : page === 'story' && selected?.productionId
  const brief =
    background && briefId && state.projects.some((item) => item.id === briefId && item.projectOnly)
      ? await read('project-brief/' + briefId)
      : undefined
  const decisions =
    background && selected && $('.decisions')
      ? await read('postures/' + pid + ($('.decision-history[open]') ? '?history=1' : ''))
      : undefined
  if (seq !== renderId || hash !== location.hash) return
  const head = initialOptions?.rounds?.[0]
  if (background && detail && storyOptions?.follows(head)) {
    const latest = await read(optionsUrl(id, undefined, initialOptions.storyFormat))
    if (seq !== renderId || hash !== location.hash) return
    if (latest.round?.id === head.id && latest.round.parent === detail) {
      detail = undefined
      initialOptions = latest
    }
  }
  if (background && viewer) viewer.replacing = !viewer.matches(selected) || selected.retired
  if (background && !canSync()) return
  const sharedFile = modal.querySelector('select[data-shared-file]')?.dataset.sharedFile
  if (background && sharedFile) {
    const source = selected?.files.find((file) => file.id === sharedFile && !file.missing)
    if (
      !source ||
      selected.retired ||
      source.path !== p.files.find((file) => file.id === sharedFile)?.path
    ) {
      modal.close()
      toast('That shared file is no longer available at this location.')
    }
  }
  const error = initialOptions?.error
  if (background && error && (!error.status || error.status >= 500)) throw error
  if (background && !syncPreview(selected)) return
  if (detail !== itemId)
    history.replaceState(null, '', storyRoute(id, undefined, initialOptions.storyFormat))
  const previous = {
    pid,
    page,
    mode: p?.mode,
    storyFormat: p?.storyFormat,
    top: window.scrollY,
    briefHeight: $('.story-project')?.getBoundingClientRect().height,
    optionsHeight: $('#arcs')?.getBoundingClientRect().height
  }
  data = state
  const outputs = indexProjects(data)
  if (pid !== id || page !== tab) {
    picked.clear()
    assetState = assetDefaults()
  }
  p = route === 'p' ? outputs.get(id) : null
  let retired = route === 'home' && id === 'retired'
  if (p?.retired && p.productionId && p.production && !p.production.retired) {
    history.replaceState(null, '', '#p/' + p.productionId)
    return render()
  }
  if (p?.retired || p?.production?.retired) {
    // Old bookmarks, including links to a production, should lead to Restore.
    history.replaceState(null, '', '#home/retired')
    p = null
    retired = true
  }
  pid = p?.id
  // An item link can point to the other mode without changing the saved default.
  const sample =
    p && ['review', 'release'].includes(tab) && detail
      ? p.files.find(
          (f) => f.id === detail && f.kind === (tab === 'review' ? 'draft' : 'release') && f.mode
        )
      : null
  // Legacy productions can contain both videos and decks. Library links
  // may open the matching gallery without changing the saved default.
  if (p && !p.fixedMode && ['review', 'release'].includes(tab)) {
    const mode = sample?.mode || new URLSearchParams(query).get('mode')
    if (mode === 'slides' || mode === 'video') p = { ...p, mode }
  }
  if (p && tab === 'arcs') history.replaceState(null, '', location.hash.replace('/arcs', '/story'))
  if (p && tab === 'assets' && picked.size) {
    const present = new Set(p.files.filter((file) => !file.missing).map((file) => file.id))
    for (const id of picked) if (!present.has(id)) picked.delete(id)
  }
  if (p && tab === 'release') {
    // Switching release tabs should never ZIP hidden cards.
    const retired = sample ? !!sample.retired : detail === 'retired'
    const consumed = sample ? !!sample.consumed : detail === 'consumed'
    const visible = new Set(
      p.files
        .filter(
          (f) =>
            f.kind === 'release' &&
            !f.missing &&
            f.mode === p.mode &&
            !!f.retired === retired &&
            !!f.consumed === consumed
        )
        .map((f) => f.id)
    )
    for (const id of picked) if (!visible.has(id)) picked.delete(id)
  }
  page = !p
    ? ['style', 'agents', 'cost', 'storage'].includes(route)
      ? route
      : 'home'
    : p.projectOnly
      ? ['brief', 'direction', 'assets'].includes(tab)
        ? tab
        : 'overview'
      : productionTabs(p, tab).some(([key]) => key === tab)
        ? tab
        : 'story'
  if (
    page === 'story' &&
    p?.mode === 'video' &&
    (initialOptions?.storyFormat ?? requested) === 'short'
  ) {
    p = { ...p, storyFormat: 'short' }
    // A shorts-only Story may gain a long plan while the agent is working.
    // Keep the address distinct so the new Long videos link always navigates.
    if (!detail && requested !== 'short')
      history.replaceState(null, '', storyRoute(pid, undefined, 'short'))
  }
  groups = projectGroups(data, p, page, detail)
  group = p && groups.find((g) => g.owner.id === (p.production?.id ?? p.id))
  const workspace = page === 'release' && sample && releaseFiles(p).some((f) => f.id === sample.id)
  document.body.classList.toggle('release-workspace', !!workspace)
  document.title =
    (workspace ? (sample.title || sample.name) + ' • ' : '') +
    (p ? p.name + ' • ' : '') +
    (p?.production && p.production.name !== p.name ? p.production.name + ' • ' : '') +
    'Storybench'
  const live = background && previous.pid === pid && previous.page === page && previous.mode === p?.mode
  const scope = page === 'home' ? libraryScope : p?.projectOnly ? { ...p, mode: 'project' } : p
  const selection = page === 'release' && sample ? new Set([sample.id]) : picked
  const bindChat = () => {
    chat.bind(scope, page, data.root, selection, () => viewContext?.())
    chat.activity(data.approvals || [], [libraryScope, ...data.projects], data.questions || [])
  }
  if (live && viewer && !viewer.replacing) {
    viewer.update(p, sample)
    bindChat()
    changes.snapshot(state.cursor)
    return
  }
  const reuse = live && !viewer
  const savedOptions = reuse && previous.storyFormat === p?.storyFormat && storyOptions?.remember()
  teardown?.()
  teardown = syncEditor = referenceDrop = storyOptions = viewer = viewContext = null
  const shell =
    sidebar() +
    `<main><div class="inner">${!p || page === 'overview' ? expandSidebar() : ''}${data.disk.free < Math.min(20 * 1024 ** 3, data.disk.total * 0.08) ? '<p class="warning">Low disk space · ' + size(data.disk.free) + ' available. <a class="textlink" href="#storage">Review storage</a></p>' : ''}` +
    (data.warnings || []).map((w) => '<p class="warning">' + esc(w) + '</p>').join('') +
    (p
      ? project()
      : page === 'home'
        ? home(retired)
        : page === 'agents'
          ? agentSettings(data, id)
          : '<div id="view"></div>') +
    '</div></main>'
  if (reuse) paint(app, shell, '#view, #library')
  else app.innerHTML = shell
  if (!app.querySelector('.usage-toggle')) $('.inner').insertAdjacentHTML('afterbegin', usageButton)
  setupRail(reuse)
  bindChat()
  const view = $('#view')
  if (page === 'agents' && view) {
    syncEditor = mountSettings(view, { api, section: id, edit: tab === 'edit', promptForm, toast })
  }
  if (page === 'home' && data.projects.length)
    teardown = mountLibrary($('#library'), data.projects, groups, api, retired)
  if (page === 'style' || page === 'direction') {
    const section = p ? detail : id
    const base = p ? '#p/' + pid + '/direction' : '#style'
    referenceDrop = mountStyle(view, {
      data,
      project: p,
      section,
      base,
      api,
      toast,
      render,
      promptForm,
      show,
      decisions,
      profile: () => stylePage(data, p)
    })
    if ($('#styles'))
      teardown = mountProfile($('#styles'), { data, project: p, api, save, render, show, toast })
  } else if (page === 'cost') {
    teardown = mountCost(view, { api })
  } else if (page === 'storage') {
    plan = cleanup
    paint(view, storagePage(data, plan))
    $('#policy').onsubmit = async (e) => {
      e.preventDefault()
      const f = new FormData(e.target)
      await api('configure', {
        policy: {
          workDays: Number(f.get('workDays')),
          draftDays: Number(f.get('draftDays')),
          automatic: f.has('automatic')
        }
      })
      await render()
      toast('Retention settings saved')
    }
  } else if (p?.projectOnly) {
    if (page !== 'overview')
      referenceDrop = mountProject(view, {
        project: p,
        assetState,
        initialBrief: brief,
        page,
        api,
        toast,
        render,
        promptForm,
        show,
        media,
        poster,
        targetId: detail,
        to: new URLSearchParams(query).get('to')
      })
  } else if (p) {
    if (page === 'story') {
      const parent = group.owner.projectOnly ? group.owner : null
      paint(
        view,
        story({ ...p, beats: activeBeats() }, media, poster, parent),
        '#arcs, .story-project, .story-productions'
      )
      if (parent) {
        const panel = view.querySelector('.story-project')
        if (previous.pid === pid && previous.top && previous.briefHeight)
          panel.style.minHeight = previous.briefHeight + 'px'
        void mountBrief(
          panel,
          { project: parent, api, promptForm, render, toast, initialBrief: brief },
          true
        ).finally(() => {
          panel.style.minHeight = ''
        })
        closePicker = mountProductionPicker(view.querySelector('.story-productions'), group, p)
      }
      const options = view.querySelector('#arcs')
      // Retain the space above the beats while proposals reload asynchronously.
      if (previous.pid === pid && previous.optionsHeight && previous.top)
        options.style.minHeight = previous.optionsHeight + 'px'
      const arcs = mountArcs(options, {
        project: p,
        roundId: detail,
        initialOptions,
        saved: savedOptions,
        api,
        promptForm,
        toast,
        compose: chat.compose,
        updated: (format = p.storyFormat) => {
          if (!view.isConnected) return
          history.replaceState(null, '', storyRoute(pid, undefined, format))
          return render()
        },
        changed: () => {
          options.style.minHeight = ''
          chat.context()
        }
      })
      viewContext = arcs.context
      storyOptions = arcs
      chat.context()
      teardown = () => {
        closePicker?.()
        closePicker = null
        arcs.close()
      }
    } else if (['review', 'release'].includes(page)) {
      teardown = mountGallery(view, {
        page,
        api,
        launchPublishing: chat.publish,
        watchPublishing: chat.watchPublishing,
        picked,
        post,
        render,
        promptForm,
        bindViewer: (current) => {
          viewer = current
        },
        bindReview: (read) => {
          viewContext = read
        },
        changed: chat.context,
        show,
        project: p,
        mode: p.mode,
        fileId: detail,
        save,
        toast,
        media,
        poster
      })
    } else if (page === 'history') {
      paint(
        view,
        '<h2>Production history</h2><div class="panel timeline">' +
          events
            .reverse()
            .map(
              (e) =>
                `<div><small>v${e.revision} · ${when(e.at)}</small><b>${esc(e.actor)}</b><span>${esc(e.summary)}</span></div>`
            )
            .join('') +
          '</div>'
      )
    } else if (page === 'options') {
      const width = view.querySelector('.comparison')?.dataset.size
      paint(view, optionsView(p, media))
      for (const size of view.querySelectorAll('[data-width]'))
        size.onclick = () => {
          $('.comparison').dataset.size = size.dataset.width
          for (const other of view.querySelectorAll('[data-width]'))
            other.setAttribute('aria-pressed', String(other === size))
        }
      if (width) view.querySelector('[data-width="' + width + '"]')?.onclick()
    } else if (page === 'assets') {
      if (detail !== assetState.target) {
        const target = detail && p.files.find((f) => f.id === detail)
        assetState = { ...assetDefaults(), target: detail, query: target?.path || '' }
        if (detail && !target) toast('That file is no longer available.')
      }
      mountAssets(view, p, assetState, picked, media, poster)
    }
  }
  // Measuring the shell while #view is empty clamps a long document to the top.
  if (seq !== renderId) return
  observePosters()
  changes.snapshot(state.cursor)
  if (!reuse) $('.rail [aria-current]')?.scrollIntoView({ block: 'nearest' })
  const tabs = $('.production-heading + .tabs')
  if (!reuse && tabs && tabs.scrollWidth > tabs.clientWidth)
    tabs.scrollLeft = tabs.querySelector('.active').offsetLeft - tabs.offsetLeft - 16
  if (previous.pid === pid && previous.page === page && previous.top) window.scrollTo(0, previous.top)
}
window.addEventListener('hashchange', () => {
  modal.close()
  window.scrollTo(0, 0)
  render()
})
function beatKey() {
  return p.storyFormat === 'short' ? 'shortBeats' : 'beats'
}
function activeBeats() {
  return p[beatKey()] ?? []
}
function chooseEpisode() {
  const numbers = [
    ...new Set(
      activeBeats()
        .map((b) => b.episode)
        .filter(Boolean)
    )
  ]
  if (!numbers.length) return ''
  return (
    '<label>Video<select name="episode">' +
    numbers.map((n) => '<option value="' + n + '">' + episodeLabel(p, n) + '</option>').join('') +
    '</select></label>'
  )
}
async function changeBeat(index, delta) {
  const beats = [...activeBeats()]
  if (delta === 0) beats.splice(index, 1)
  else beats.splice(index + delta, 0, beats.splice(index, 1)[0])
  await save({ [beatKey()]: beats })
}
function offerPublishing(staged) {
  const videos = [staged]
    .flat()
    .filter(
      (file) =>
        file.kind === 'release' &&
        !file.retired &&
        !file.consumed &&
        videoPackage(file) &&
        needsPublishing(file)
    )
  if (!videos.length || !p || !videos.every((file) => p.files.some((f) => f.id === file.id))) return
  const projectId = pid
  const batch = videos.slice(0, 40)
  const name = batch.length === 1 ? batch[0].title || batch[0].name : batch.length + ' videos'
  show(`<h2>Launch agent for thumbnails and details?</h2>
    <p><strong>${esc(name)}</strong> ${batch.length === 1 ? 'is' : 'are'} staged in Release.</p>
    <p data-publish-hint></p>
    <p>The agent will start a new chat. Canva uploads follow your tool permissions. Nothing will be published.</p>
    ${videos.length > batch.length ? '<p>Start with these 40 videos. Open the others in Release to prepare them individually.</p>' : ''}
    <footer><button class="btn" data-do="close">Not now</button><button class="btn primary" data-prepare>${icon('messages-square', 16)} Launch agent</button></footer>`)
  publishHint(modal.querySelector('[data-publish-hint]'), api, batch.length === 1 ? batch[0] : null)
  modal.querySelector('[data-prepare]').onclick = async () => {
    modal.close()
    if (projectId !== pid) return
    const ids = batch.map((file) => file.id)
    const target = '#p/' + pid + '/release' + (ids.length === 1 ? '/' + ids[0] : '')
    if (location.hash !== target) {
      history.pushState(null, '', target)
      window.scrollTo(0, 0)
      await render()
    }
    if (pid === projectId && location.hash === target) await chat.publish(ids, { newChat: true })
  }
}

function upload(kind, files) {
  const context = p
  promptForm('Add files', uploadDialog(kind, p, files), 'Add to production', async (values, form) => {
    const selected = files || values.getAll('files')
    const target = values.get('kind')
    const releases = []
    const progress = form.querySelector('output')
    let i = 0,
      uploaded
    for (const file of selected) {
      if (!file?.name) throw Error('Choose a file')
      progress.textContent = 'Adding ' + ++i + ' of ' + selected.length + ' · ' + file.name
      const query = new URLSearchParams({ kind: target, name: file.name })
      if (['draft', 'release'].includes(target)) query.set('mode', context.mode)
      const row = await api('add/' + context.id + '?' + query, file)
      if (target === 'release') releases.push(row)
      if (target === 'draft' && (context.mode === 'video' || i === 1)) uploaded = row.id
    }
    assetState = assetDefaults()
    if (context.id === pid && page === 'review' && uploaded)
      history.replaceState(null, '', '#p/' + pid + '/review/' + uploaded)
    if (context.id === pid && page === 'release' && target === 'release')
      history.replaceState(null, '', '#p/' + pid + '/release')
    await render()
    toast('Added ' + i + (i === 1 ? ' file' : ' files'))
    if (context.id === pid && releases.length) offerPublishing(releases)
  })
}
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || modal.open) return
  const menu = $('.production-menu[open]')
  if (menu) {
    menu.open = false
    menu.querySelector('summary').focus()
  } else if (compact.matches && !app.classList.contains('rail-hidden')) setRail(false, true)
})
document.addEventListener('click', async (e) => {
  const menu = $('.production-menu[open]')
  if (menu && !e.target.closest('.production-menu summary')) menu.open = false
  if (compact.matches && e.target.closest('.rail a')) setRail(false)
  const b = e.target.closest('[data-do]')
  if (!b || b.disabled) return
  const { do: action, id } = b.dataset,
    i = Number(id)
  const file = p?.files.find((x) => x.id === id)
  switch (action) {
    case 'quota':
      return quotaDialog({ api, modal, show })
    case 'updates':
      return updatesDialog({ api, show, modal })
    case 'skip-setup':
      localStorage.setItem('agents-setup:' + data.root, 'dismissed')
      return b.closest('.dg-welcome').remove()
    case 'close':
      return modal.close()
    case 'sample':
      return promptForm(
        'The Tideglass Line',
        '<p>Watch a coastal train journey unfold across three illustrated slides. Replay the reveals, mark up a detail, or choose Rehearse and press N to open the presenter window.</p><p>This adds a sample project with an editable slide deck and speaker notes to your library.</p>',
        'Create sample',
        async () => {
          const sample = await api('sample', {})
          location.hash = 'p/' + sample.id + '/review/' + sample.files.find(isDeck).id
        }
      )
    case 'new':
      return create(id)
    case 'expand':
    case 'collapse': {
      const open = action === 'expand'
      if (!compact.matches) localStorage.setItem('storybench.rail', open ? 'open' : 'closed')
      return setRail(open, true)
    }
    case 'add-production':
      if (compact.matches) setRail(false)
      return create(undefined, id)
    case 'duplicate':
    case 'companion':
      return copyProduction(action === 'companion')
    case 'project-storage':
      return projectStorage(group.owner, { api, modal, show, promptForm, toast, render })
    case 'retire-production':
    case 'restore-production': {
      // The library restores productions with no project open.
      const owner = group?.owner.id
      const item = id ? data.projects.find((row) => row.id === id) : p
      const retired = action === 'retire-production'
      const change = async () => {
        const body = { revision: item.revision, retired }
        if (retired && item === p) await post('retire-production', body)
        else await api('retire-production/' + item.id, body)
        if (p?.id === item.id) location.hash = 'p/' + owner
        else await render()
        toast(
          retired
            ? 'Production retired · Restore within 3 days to cancel deletion'
            : item.archived
              ? 'Restored to Archived productions'
              : 'Production restored'
        )
      }
      if (!retired) return change()
      return promptForm(
        'Retire production?',
        `<p><strong>${esc(item.name)}</strong> in ${esc(group.name)} will move to Retired productions.</p>
        <p class="warning">In 3 days, Storybench will permanently delete the folder <strong>${esc(item.folder)}</strong>, including original media, releases, pinned and hidden files, and this production’s local chat and inbox.</p>
        <p>Shared project files and other productions stay in place. Restore from the project overview before the deadline to cancel deletion. To keep everything, use Archive instead.</p>`,
        'Retire production',
        change
      )
    }
    case 'retire-project': {
      const { owner, name } = id ? groups.find((g) => g.owner.id === id) : group
      return promptForm(
        'Retire project?',
        `<p><strong>${esc(name)}</strong> will move to Retired.</p>
        <p class="warning">In 3 days, Storybench will permanently delete the project and all its productions, including archived ones. This removes chats and every file in those folders, including source files, releases, pinned files, hidden files and files Storybench doesn’t track.</p>
        <p>Restore it in Projects → Retired before then to cancel deletion.</p>`,
        'Retire project',
        async (_, form) => {
          await api('update/' + owner.id, { revision: owner.revision, patch: { retired: true } })
          if (!form.isConnected || !modal.open) return
          if (p) location.hash = 'home'
          else await render()
          toast('Project retired · Restore within 3 days to cancel deletion')
        }
      )
    }
    case 'restore-project': {
      const { owner } = groups.find((g) => g.owner.id === id)
      await api('update/' + owner.id, { revision: owner.revision, patch: { retired: false } })
      if (!b.isConnected) return
      await render()
      return toast('Project restored')
    }
    case 'archive': {
      const owner = group.owner.id
      return promptForm(
        'Archive production?',
        `<p>${esc(p.name)} will leave the sidebar. Its files, story and feedback stay available in Archived productions on the project overview.</p>`,
        'Archive production',
        async () => {
          await post('update', { revision: p.revision, patch: { archived: true } })
          location.hash = 'p/' + owner
          toast('Production archived')
        }
      )
    }
    case 'restore': {
      const item = id ? group.archived.find((row) => row.id === id) : p
      const body = { revision: item.revision, patch: { archived: false } }
      if (id) await api('update/' + item.id, body)
      else await post('update', body)
      await render()
      return toast('Production restored')
    }
    case 'refresh':
      return render()
    case 'root':
      return api('open', {})
    case 'folder':
      return post('open', { fileId: id })
    case 'html-folder':
      return addHtmlFolder(p, { api, promptForm, render, toast, assetState })
    case 'import-source':
      return importFromDisk(p, b, { api, render, toast, assetState })
    case 'option': {
      const fields = optionEditor(p, id)
      if (!fields) return toast('Add a new PNG, JPEG, WebP or SVG asset first.')
      return promptForm(id ? 'Edit option' : 'Add option', fields, 'Save option', async (v) => {
        const fileId = v.get('fileId')
        const image = p.files.find((f) => f.id === fileId)
        const option = {
          fileId,
          title: v.get('title').trim() || image.name.slice(0, 140),
          source: v.get('source')
        }
        if (v.get('page')) option.page = Number(v.get('page'))
        if (v.get('editUrl')) option.editUrl = v.get('editUrl')
        const options = p.options.some((o) => o.fileId === fileId)
          ? p.options.map((o) => (o.fileId === fileId ? option : o))
          : [...p.options, option]
        await save({ options })
        location.hash = 'p/' + pid + '/options'
      })
    }
    case 'choose':
      return save({ choice: p.choice === id ? null : id })
    case 'unlist':
      return promptForm(
        'Remove from comparison?',
        '<p>The image stays in Assets. Its comparison details and any selection will be cleared.</p>',
        'Remove option',
        () => save({ options: p.options.filter((o) => o.fileId !== id) })
      )
    case 'preview':
      return openPreview(file)
    case 'rename':
      return promptForm(
        p.projectOnly ? 'Rename project' : 'Rename production',
        '<label>Name<input name="name" required maxlength="140" value="' +
          esc(p.name) +
          '"></label><p>The folder name stays the same to keep existing file references intact.</p>',
        'Rename',
        (v) => save({ name: v.get('name') })
      )
    case 'chat':
      return chat.toggle()
    case 'draft-story': {
      const episodes = chooseEpisode()
      const compose = (episode) =>
        chat.compose(
          'Make a new ' +
            (p.storyFormat === 'short' ? 'short video' : modes[p.mode].toLowerCase()) +
            ' draft from the current Story. Use my latest edits to the beats, visual ideas and speaker notes, even where they differ from the original proposal. Follow the active creative decisions and keep previous drafts.' +
            (episode
              ? ' Draft only ' + episodeLabel(p, episode) + ' from the plan.'
              : p.mode === 'video'
                ? ' Use the ' + (p.storyFormat === 'short' ? 'shorts' : 'long video') + ' plan.'
                : ''),
          { storyFormat: p.storyFormat, ...(episode && { episode: Number(episode) }) }
        )
      return episodes
        ? promptForm('Which video should we draft?', episodes, 'Prepare message', (v) =>
            compose(v.get('episode'))
          )
        : compose()
    }
    case 'ask-beat':
      return chat.beat(activeBeats()[i])
    case 'agent-brief': {
      const direction =
        p.mode === 'slides'
          ? 'Build a live deck with the presentation pipeline. Include speaker notes and register a fresh Drafts/Slides/<version>/index.html with its assets. Check the reveals and presenter view.'
          : 'Read storyFormat ' +
            (p.storyFormat ?? 'long') +
            ' in story scope. Create a video draft with the video pipeline and register a fresh cut under Drafts/Video.'
      const message =
        'Use Storybench project_context for projectId "' +
        p.id +
        '" in ' +
        p.mode +
        ' mode. Read the brief, current Story edits, active creative decisions, effective style and open feedback. Load only relevant files and pipeline_skill steps. Follow my visual ideas and speaker notes. When it helps explain a beat, illustrate that specific idea with a bespoke SVG that builds with the narration. Keep the final image readable. ' +
        direction +
        ' Keep prior drafts and original files. Ask before using external services. Leave release and publication to me.'
      return show(
        '<h2>Brief for your agent</h2><p>Paste this into your connected agent. It can read the story from this library.</p><textarea id="handoff" aria-label="Agent brief" rows="10">' +
          esc(message) +
          '</textarea><footer><button class="btn primary" data-do="copy-brief">Copy brief</button></footer>'
      )
    }
    case 'copy-brief':
      $('#handoff').select()
      await navigator.clipboard.writeText($('#handoff').value)
      modal.close()
      return toast('Brief copied')
    case 'brief':
      return promptForm(
        'Production notes',
        '<label>Only for ' +
          esc(p.name) +
          '<textarea rows="9" name="brief">' +
          esc(p.brief) +
          '</textarea></label>',
        'Save production notes',
        (v) => save({ brief: v.get('brief') })
      )
    case 'beat':
      return promptForm(
        id ? 'Edit beat' : 'New beat',
        (id ? '' : chooseEpisode()) + editBeat(p, activeBeats()[i]),
        'Save beat',
        (v) => {
          const beats = [...activeBeats()]
          const episode = Number(v.get('episode'))
          const idx = id
            ? i
            : episode
              ? beats.findLastIndex((b) => b.episode === episode) + 1
              : beats.length
          if (!id) beats.splice(idx, 0, episode ? { episode } : {})
          beats[idx] = {
            ...beats[idx],
            title: v.get('title'),
            body: v.get('body'),
            visualIdea: v.get('visualIdea'),
            speakerNotes: v.get('speakerNotes'),
            assets: v.getAll('assets')
          }
          return save({ [beatKey()]: beats })
        }
      )
    case 'up':
    case 'down':
      return changeBeat(i, action === 'up' ? -1 : 1)
    case 'remove':
      return promptForm(
        'Remove beat?',
        '<p>' + esc(activeBeats()[i].title) + ' will be removed. Its files stay in Assets.</p>',
        'Remove beat',
        () => changeBeat(i, 0)
      )
    case 'upload':
      return upload(id || 'asset')
    case 'pin':
      await post('pin', { fileId: id, pinned: !file.pinned })
      await render()
      break
    case 'publish-deck':
      if (!file || !isDeck(file) || file.retired) return toast('This live deck is unavailable.')
      return show(publishDeckDialog(p, file))
    case 'confirm-publish-deck': {
      if (!file || !isDeck(file)) return toast('This live deck is unavailable.')
      const owner = pid
      const stillOpen = () => owner === pid && modal.open && modal.contains(b)
      const content = b.innerHTML
      b.disabled = true
      b.textContent = 'Publishing…'
      try {
        const result = await post('publish-deck', {
          fileId: file.id,
          revision: Number(b.dataset.revision)
        })
        if (!stillOpen()) return
        modal.close()
        history.pushState(null, '', '#p/' + pid + '/release/' + result.id)
        await render()
        toast('Deck published to Release · Download the ZIP here')
      } catch (error) {
        if (error.status !== 409) throw error
        if (!stillOpen()) return
        await render()
        if (!stillOpen()) return
        const current = p.files.find((f) => f.id === file.id && isDeck(f) && !f.retired)
        if (!current) {
          modal.close()
          return toast('This live deck is unavailable.')
        }
        show(publishDeckDialog(p, current))
        toast('The production changed. Check the updated file list before publishing.')
      } finally {
        if (b.isConnected) {
          b.disabled = false
          b.innerHTML = content
        }
      }
      return
    }
    case 'release':
      if (videoPackage(file)) {
        const owner = pid
        const content = b.innerHTML
        b.disabled = true
        b.textContent = 'Copying…'
        try {
          const staged = await post('release', { fileId: file.id, revision: p.revision })
          if (owner !== pid || !['review', 'assets'].includes(page)) return
          history.pushState(null, '', '#p/' + pid + '/release')
          await render()
          toast('Added to Release · Review version retired')
          offerPublishing(staged)
        } finally {
          if (b.isConnected) {
            b.disabled = false
            b.innerHTML = content
          }
        }
        return
      }
    // Other file types keep the existing copy form.
    case 'edit-file':
      return editDetails(file, { project: p, post, promptForm, render, toast }, action === 'release')
    case 'copy':
      await navigator.clipboard.writeText(data.connections.find((x) => x.id === id).config)
      toast('Setup copied')
      break
    case 'path': {
      const separator = data.root.startsWith('/') ? '/' : '\\'
      const path = [data.root.replace(/[\\/]$/, ''), p.folder, ...file.path.split('/')].join(separator)
      await navigator.clipboard.writeText(path)
      if (modal.contains(b)) {
        b.innerHTML = icon('check', 16)
        setTimeout(() => (b.innerHTML = icon('link', 16)), 1800)
      } else toast('File path copied')
      break
    }
    case 'copytext': {
      if (file.size > 2 * 1024 ** 2) return toast('Open this large file in your text editor.')
      const res = await fetch(media(file))
      if (!res.ok) return toast('File unavailable')
      await navigator.clipboard.writeText(await res.text())
      toast('Text copied')
      break
    }
    case 'package': {
      const selection = p.files.filter((f) => picked.has(f.id))
      const ids = new Set(selection.flatMap(packageIds))
      const files = page === 'release' ? p.files.filter((f) => ids.has(f.id)) : selection
      if (!files.length) return
      show(
        '<h2>Package files</h2><p>Check the contents before sharing. Only these files will be included.</p><div class="filelist">' +
          files
            .map((f) => '<div>' + esc(f.path) + ' <small>' + size(f.size) + '</small></div>')
            .join('') +
          '</div><footer><a class="btn primary" download href="/api/zip/' +
          pid +
          '?' +
          files.map((f) => 'id=' + encodeURIComponent(f.id)).join('&') +
          '">' +
          icon('download') +
          ' Download ZIP · ' +
          size(files.reduce((a, f) => a + f.size, 0)) +
          '</a></footer>'
      )
      break
    }
    case 'clean': {
      const snapshot = plan
      return promptForm(
        'Permanently remove ' + size(snapshot.bytes) + '?',
        '<p>These files will be deleted from disk. This cannot be undone.</p><div class="filelist">' +
          snapshot.items.map((x) => '<div>' + esc(x.path) + ' · ' + size(x.size) + '</div>').join('') +
          '</div>',
        'Delete files',
        async () => {
          const result = await api('clean', { digest: snapshot.digest })
          await render()
          toast('Removed ' + size(result.bytes))
        }
      )
    }
  }
})
document.addEventListener('change', (e) => {
  if (e.target.name === 'assets') {
    const resources = e.target.closest('.beat-resources')
    if (resources)
      resources.querySelector('small').textContent =
        resources.querySelectorAll('input:checked').length + ' selected'
    return
  }
  if (e.target.name !== 'pick') return
  if (e.target.checked) picked.add(e.target.value)
  else picked.delete(e.target.value)
  chat.context()
  const b = $('[data-do=package]')
  b.disabled = !picked.size
  b.querySelector('span').textContent = picked.size
    ? 'ZIP selected (' + picked.size + ')'
    : 'ZIP selected'
})
document.addEventListener('paste', (e) => {
  if (!referenceDrop || modal.open || e.target.closest?.('input,textarea,[contenteditable=true]')) return
  const link = e.clipboardData?.getData('text/plain')?.trim() || ''
  const files = Array.from(e.clipboardData?.files || [])
  if (files.length || /^https?:\/\//i.test(link)) {
    e.preventDefault()
    referenceDrop(files, link)
  }
})
document.addEventListener('dragover', (e) => {
  if (referenceDrop || e.dataTransfer.types.includes('Files')) e.preventDefault()
})
document.addEventListener('drop', (e) => {
  if (referenceDrop && !modal.open) {
    e.preventDefault()
    const files = Array.from(e.dataTransfer.files)
    const link = e.dataTransfer.getData('text/uri-list') || e.dataTransfer.getData('text/plain')
    if (files.length || link) referenceDrop(files, link)
    return
  }
  if (!e.dataTransfer.types.includes('Files') || e.target.type === 'file') return
  e.preventDefault()
  if (p && !p.projectOnly && !modal.open)
    upload({ review: 'draft', release: 'release' }[page] || 'asset', Array.from(e.dataTransfer.files))
})
render()
