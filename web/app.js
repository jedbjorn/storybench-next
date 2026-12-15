import { assetDefaults } from './assets.js'
import { updatesDialog } from './updates.js'
import { agentSettings, mountSettings } from './delegation.js'
import { createChat } from './chat.js'
import { mountArcs } from './arcs.js'
import { mountStyle } from './references.js'
import { optionEditor, optionsView } from './options.js'
import { icon, esc, when, size, art } from './ui.js'
import { mountGallery, openNotes, releaseFiles } from './gallery.js'
import { editDetails, packageIds, videoPackage } from './delivery.js'
import { isDeck, publishDeckDialog } from './deck.js'
import { mountLibrary, libraryBytes, productions } from './library.js'
import { templates } from './templates.js'
import {
  mountAssets,
  preview,
  uploadDialog,
  productionHeading,
  story,
  editBeat,
  stylePage,
  storagePage
} from './views.js'
const $ = (q) => document.querySelector(q),
  app = $('#app'),
  modal = $('#modal')
let data,
  p,
  page,
  pid,
  teardown,
  syncEditor,
  referenceDrop,
  timer,
  plan,
  assetState = assetDefaults(),
  picked = new Set(),
  pending = false,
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
          headers: { 'X-Storybench': '1' },
          body: body instanceof File ? body : JSON.stringify(body)
        }
  )
  const value = await res.json()
  if (!res.ok)
    throw Object.assign(Error(value.error || 'Could not complete the request'), { status: res.status })
  return value
}
window.addEventListener('unhandledrejection', (e) => {
  toast(e.reason.message)
  if (!data) app.textContent = e.reason.message
})
const chat = createChat({
  api,
  toast,
  refresh: async (projectId) => {
    if (projectId !== pid) return
    const previous = p
    const update = (await api('changes')).projects.find((x) => x.id === projectId)
    if (previous !== p || !update || update.revision === p.revision) return
    if (
      modal.open ||
      page === 'direction' ||
      page === 'arcs' ||
      page === 'review' ||
      (page === 'release' &&
        ($('#view [data-dirty]') ||
          [...document.querySelectorAll('#view video, #view audio')].some((el) => !el.paused))) ||
      document.querySelector('.file-search input')?.value
    ) {
      $('#alert').innerHTML =
        '<button class="btn" data-do="refresh">Agent made changes · Refresh</button>'
    } else await render()
  }
})
const post = (op, body = {}) => api(op + (p ? '/' + p.id : ''), body)
const media = (f) => '/media/' + p.id + '/' + f.id
const poster = (f) => '/poster/' + p.id + '/' + f.id
const nav = (to, label, n, active = page === to) =>
  `<a href="#${to}" aria-label="${esc(label)}" title="${esc(label)}" class="nav ${active ? 'active' : ''}">${icon(n, 17)}<span>${esc(label)}</span></a>`
function sidebar() {
  const total = libraryBytes(data)
  return `<aside class="rail">
 <a href="#home" class="brand"><img src="/mark.svg" width="31">Storybench</a>
 <nav>${nav('home', 'Productions', 'layout-grid')}${nav('style', 'Global style', 'swatch-book')}${nav('agents', 'Connect agents', 'unplug')}${nav('storage', 'Storage', 'hard-drive')}<button class="nav" data-do="updates" aria-label="Updates" title="Check for updates">${icon('arrow-down-circle', 17)}<span>Updates</span></button></nav>
 <div class="recent"><h4>Recent</h4>${
   productions(data.projects)
     .slice(0, 7)
     .map((x) =>
       nav(
         'p/' + x.id,
         x.production?.name ?? x.name,
         x.production ? 'layers' : x.mode === 'video' ? 'clapperboard' : 'presentation',
         (x.production?.id ?? x.id) === (p?.production?.id ?? pid)
       )
     )
     .join('') || '<p>Your recent productions will appear here.</p>'
 }</div>
 <button class="root" data-do="root" title="${esc(data.root)}">${icon('folder-open', 19)}<span><b>${esc(data.root.split(/[\\/]/).filter(Boolean).pop() || 'Library')}</b><small>${size(total)} in library</small></span>${icon('arrow-up-right', 15)}</button></aside>`
}
const templateCards = () =>
  Object.entries(templates)
    .map(
      ([k, t]) =>
        `<button data-do="new" data-id="${k}" class="card template">${art(k)}<div><b>${t.name}</b>${icon('arrow-up-right', 17)}<p>${t.description}</p></div></button>`
    )
    .join('')
const modes = { video: 'Video', slides: 'Slides' }
function sampleButton() {
  return '<button class="btn" data-do="sample">' + icon('train-front', 16) + ' Try sample deck</button>'
}
function home() {
  const onboarding = localStorage.getItem('agents-setup:' + data.root)
    ? ''
    : `<aside class="dg-welcome">${icon('workflow', 22)}
    <div><h3>Bring your agents</h3><p>Install video and slide plugins or customize your delegation preset.</p></div>
    <a class="btn" href="#agents">Set up agents ${icon('arrow-right', 15)}</a>
    <button class="icon-btn" data-do="skip-setup" aria-label="Dismiss setup">${icon('x', 16)}</button></aside>`
  return `<header class="heading"><div><div class="eyebrow">Workspace</div><h1>Productions</h1></div><div class="actions">${data.projects.length ? '' : sampleButton()}<button class="btn primary" data-do="new">${icon('plus')} New production</button></div></header>
 ${
   !data.projects.length
     ? `<section class="start"><h2>Start with a template</h2><p>Choose a starting point. Switch between video and slides at any time.</p><div class="cards templates">${templateCards()}</div></section>
 <div class="setup"><div>${icon('swatch-book', 26)}<h3>Make it yours</h3><p>Set a default voice and visual style for this library.</p><a href="#style">Set global style ${icon('arrow-right', 15)}</a></div>
 <div>${icon('unplug', 26)}<h3>Bring your agents</h3><p>Install video and slide plugins or customize your delegation preset.</p><a href="#agents">Set up agents ${icon('arrow-right', 15)}</a></div></div>`
     : `${onboarding}<section id="library"></section>`
 }
 `
}
function project() {
  const tabs = {
    story: 'Story',
    ...(p.mode === 'video' ? { arcs: 'Arcs' } : {}),
    assets: 'Assets',
    ...(p.options.length ? { options: 'Compare' } : {}),
    review: 'Review',
    release: 'Release',
    direction: 'Style',
    history: 'History'
  }
  const open = openNotes(p, p.mode).length
  return `<div class="agent-bar"><a href="#home" class="back">${icon('arrow-left', 15)} Productions</a><a href="#agents/delegation" class="dg-entry" aria-label="Delegation presets" title="Delegation presets">${icon('workflow', 16)} <span>Delegation</span></a><button class="btn agent-toggle" data-do="chat" aria-controls="agent-pane">${icon('messages-square', 16)} Agent</button></div>
 ${productionHeading(p, modes, data.projects)}
 <nav class="tabs">${Object.entries(tabs)
   .map(
     ([k, v]) =>
       `<a href="#p/${pid}/${k}" class="${k === page ? 'active' : ''}">${v}${k === 'review' && open ? ' <em>' + open + '</em>' : ''}</a>`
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
function create(k) {
  if (!k)
    return show(
      '<h2>New production</h2><p>Choose a starting point.</p><div class="cards templates">' +
        templateCards() +
        '</div><footer>' +
        sampleButton() +
        '</footer>',
      true
    )
  const t = templates[k]
  promptForm(
    t.name,
    `<label>Production name<input name="name" maxlength="140" placeholder="Give it a name" required autofocus></label><label>Start in<select name="mode">${Object.entries(
      modes
    )
      .map(
        ([key, v]) =>
          '<option value="' + key + '" ' + (t.mode === key ? 'selected' : '') + '>' + v + '</option>'
      )
      .join(
        ''
      )}</select></label><label>Brief <small>Optional</small><textarea name="brief" rows="4" placeholder="Who is it for? What should they take away?"></textarea></label>`,
    'Create production',
    async (values) => {
      const x = await api('create', { template: k, ...Object.fromEntries(values) })
      location.hash = 'p/' + x.id
    }
  )
  modal.querySelector('[name=name]').focus()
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
async function render() {
  const seq = ++renderId
  const [route, id, tab, detail] = location.hash.slice(1).split('/')
  const state = await api('state?project=' + encodeURIComponent(route === 'p' ? id || '' : ''))
  if (seq !== renderId) return
  teardown?.()
  teardown = null
  syncEditor = null
  referenceDrop = null
  data = state
  const outputs = new Map(data.projects.map((item) => [item.id, item]))
  for (const { id: primary, production } of data.projects) {
    if (!production || primary !== production.id) continue
    for (const { id } of production.outputs) {
      const item = outputs.get(id)
      if (item?.productionId === production.id) item.production = production
    }
  }
  data.projects.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  if (pid !== id || page !== tab) {
    picked.clear()
    assetState = assetDefaults()
  }
  p = route === 'p' ? data.projects.find((x) => x.id === id) : null
  pid = p?.id
  // An item link can point to the other mode without changing the saved default.
  const sample =
    p && ['review', 'release'].includes(tab) && detail
      ? p.files.find(
          (f) => f.id === detail && f.kind === (tab === 'review' ? 'draft' : 'release') && f.mode
        )
      : null
  if (sample || (p && tab === 'arcs' && p.mode !== 'video')) {
    p = { ...p, mode: sample?.mode ?? 'video' }
  }
  if (p && tab === 'release') {
    // Switching between Staged and Consumed should never ZIP hidden cards.
    const consumed = sample ? !!sample.consumed : detail === 'consumed'
    const visible = new Set(
      p.files.filter((f) => f.mode === p.mode && !!f.consumed === consumed).map((f) => f.id)
    )
    for (const id of picked) if (!visible.has(id)) picked.delete(id)
  }
  page = p ? tab || 'story' : ['style', 'agents', 'storage'].includes(route) ? route : 'home'
  const workspace = page === 'release' && sample && releaseFiles(p).some((f) => f.id === sample.id)
  document.body.classList.toggle('release-workspace', !!workspace)
  document.title =
    (workspace ? (sample.title || sample.name) + ' • ' : '') +
    (p ? p.name + ' • ' : '') +
    (p?.production && p.production.name !== p.name ? p.production.name + ' • ' : '') +
    'Storybench'
  app.innerHTML =
    sidebar() +
    `<main><div class="inner"><div id="alert"></div>${data.disk.free < Math.min(20 * 1024 ** 3, data.disk.total * 0.08) ? '<p class="warning">Low disk space · ' + size(data.disk.free) + ' available. <a class="textlink" href="#storage">Review storage</a></p>' : ''}` +
    (data.warnings || []).map((w) => '<p class="warning">' + esc(w) + '</p>').join('') +
    (p
      ? project()
      : page === 'home'
        ? home()
        : page === 'agents'
          ? agentSettings(data, id)
          : '<div id="view"></div>') +
    '</div></main>'
  let viewContext
  const selection = page === 'release' && sample ? new Set([sample.id]) : picked
  chat.bind(p, page, data.root, selection, () => viewContext?.())
  const view = $('#view')
  if (page === 'agents' && view) {
    syncEditor = mountSettings(view, { api, section: id, edit: tab === 'edit', promptForm, toast })
  }
  if (page === 'home' && data.projects.length) teardown = mountLibrary($('#library'), data.projects, api)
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
      profile: () => stylePage(data, p)
    })
    if (!$('#styles')) return
    $('#styles').onsubmit = async (e) => {
      e.preventDefault()
      const style = Object.fromEntries([...new FormData(e.target)].filter(([, v]) => v.trim()))
      if (p) await save({ style })
      else {
        await api('configure', { style, expectedStyle: data.style })
        await render()
      }
      toast('Style saved')
    }
  } else if (page === 'storage') {
    plan = await api('cleanup')
    if (seq !== renderId) return
    view.innerHTML = storagePage(data, plan)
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
  } else if (p) {
    if (page === 'arcs') {
      const arcs = mountArcs(view, {
        project: p,
        roundId: detail,
        api,
        promptForm,
        toast,
        compose: chat.compose,
        updated: (revision) => {
          if (view.isConnected) p.revision = revision
        },
        changed: chat.context
      })
      viewContext = arcs.context
      teardown = arcs.close
    } else if (['review', 'release'].includes(page)) {
      teardown = mountGallery(view, {
        page,
        api,
        launchPublishing,
        picked,
        post,
        render,
        promptForm,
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
      const events = await api('history/' + pid)
      view.innerHTML =
        '<h2>' +
        (p.production ? 'Output' : 'Production') +
        ' history</h2><div class="panel timeline">' +
        events
          .reverse()
          .map(
            (e) =>
              `<div><small>v${e.revision} · ${when(e.at)}</small><b>${esc(e.actor)}</b><span>${esc(e.summary)}</span></div>`
          )
          .join('') +
        '</div>'
    } else if (page === 'options') {
      view.innerHTML = optionsView(p, media)
      for (const size of view.querySelectorAll('[data-width]'))
        size.onclick = () => {
          $('.comparison').dataset.size = size.dataset.width
          for (const other of view.querySelectorAll('[data-width]'))
            other.setAttribute('aria-pressed', String(other === size))
        }
    } else if (page === 'assets') {
      if (detail !== assetState.target) {
        const target = detail && p.files.find((f) => f.id === detail)
        assetState = { ...assetDefaults(), target: detail, query: target?.path || '' }
        if (detail && !target) toast('That file is no longer available.')
      }
      mountAssets(view, p, assetState, picked, media, poster)
    } else view.innerHTML = story(p, media, poster)
  }
}
window.addEventListener('hashchange', () => {
  modal.close()
  window.scrollTo(0, 0)
  render()
})
async function changeBeat(index, delta) {
  const beats = [...p.beats]
  if (delta === 0) beats.splice(index, 1)
  else beats.splice(index + delta, 0, beats.splice(index, 1)[0])
  await save({ beats })
}
function launchPublishing(file) {
  return chat.publish([file.id])
}

function offerPublishing(staged) {
  const videos = [staged]
    .flat()
    .filter(
      (file) =>
        file.kind === 'release' &&
        !file.consumed &&
        videoPackage(file) &&
        (file.titles?.length !== 3 ||
          !file.description?.trim() ||
          (!file.canvaUrl && file.thumbnailIds?.length !== 3))
    )
  if (!videos.length || !p || !videos.every((file) => p.files.some((f) => f.id === file.id))) return
  const projectId = pid
  const batch = videos.slice(0, 40)
  const name = batch.length === 1 ? batch[0].title || batch[0].name : batch.length + ' videos'
  show(`<h2>Launch agent for thumbnails and details?</h2>
    <p><strong>${esc(name)}</strong> ${batch.length === 1 ? 'is' : 'are'} staged in Release.</p>
    <p>Your agent will fill in missing details with three title options, a description and three editable Canva thumbnails per video. You can change them before publishing.</p>
    <p>It will ask before uploading files. Nothing will be published.</p>
    ${videos.length > batch.length ? '<p>Start with these 40 videos. Open the others in Release to prepare them individually.</p>' : ''}
    <footer><button class="btn" data-do="close">Not now</button><button class="btn primary" data-prepare>${icon('messages-square', 16)} Launch agent</button></footer>`)
  modal.querySelector('[data-prepare]').onclick = async () => {
    modal.close()
    if (projectId !== pid) return
    const ids = batch.map((file) => file.id)
    const target = '#p/' + pid + '/release' + (ids.length === 1 ? '/' + ids[0] : '')
    // A one-shot request belongs to this tab alone. Opening a copied link or
    // reloading the workspace can never trigger a new agent turn.
    const tab = window.open('about:blank', '_blank')
    if (tab) {
      tab.opener = null
      tab.sessionStorage.setItem('prepare-release', JSON.stringify({ target, ids }))
      tab.location.replace(location.origin + '/' + target)
    } else {
      history.pushState(null, '', target)
      await render()
      if (pid === projectId) await chat.publish(ids)
    }
  }
}

function upload(kind, files) {
  const context = p
  promptForm(
    'Add files',
    uploadDialog(kind, p, files),
    p.production ? 'Add to output' : 'Add to production',
    async (values, form) => {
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
    }
  )
}
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-do]')
  if (!b || b.disabled) return
  const { do: action, id } = b.dataset,
    i = Number(id)
  const file = p?.files.find((x) => x.id === id)
  switch (action) {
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
        '<p>Watch a coastal train journey unfold across three illustrated slides. Replay the reveals, mark up a detail, or choose Rehearse and press N to open the presenter window.</p><p>This adds a new production with editable SVG artwork and notes to your library.</p>',
        'Create sample',
        async () => {
          const sample = await api('sample', {})
          location.hash = 'p/' + sample.id + '/review/' + sample.files.find(isDeck).id
        }
      )
    case 'new':
      return create(id)
    case 'output': {
      const owner = p.id
      return promptForm(
        'New output',
        `<p>Start another story in <b>${esc(p.production?.name ?? p.name)}</b>. It shares production decisions and has its own brief, files, drafts and chat.</p>
        <p>Keep all output folders together in your library. The first output’s folder holds the shared decisions.</p>
        <label>Output name<input name="name" maxlength="140" placeholder="Episode 2 or a short trailer" required autofocus></label>`,
        'Create output',
        async (values) => {
          const output = await api('output/' + owner, { name: values.get('name') })
          if (owner === pid) location.hash = 'p/' + output.id
        }
      )
    }
    case 'mode':
      if (id !== p.mode) {
        picked.clear()
        if (page === 'arcs' && id === 'slides') {
          await post('update', { revision: p.revision, patch: { mode: id } })
          location.hash = 'p/' + pid
          break
        }
        await save({ mode: id })
      }
      break
    case 'refresh':
      return render()
    case 'root':
      return api('open', {})
    case 'folder':
      return post('open', { fileId: id })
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
    case 'preview': {
      show(preview(file, media), true)
      const el = $('.preview pre')
      if (el) {
        const res = await fetch(media(file))
        el.textContent = res.ok ? await res.text() : 'File unavailable'
      }
      break
    }
    case 'rename-production':
    case 'rename': {
      const production = action === 'rename-production'
      const previous = production ? p.production.name : p.name
      return promptForm(
        !production && p.production ? 'Rename output' : 'Rename production',
        '<label>Name<input name="name" required maxlength="140" value="' +
          esc(previous) +
          '"></label><p>The folder name stays the same to keep existing file references intact.</p>',
        'Rename',
        async (v) => {
          const name = v.get('name')
          if (!production) return save({ name })
          await post('production', { name, previous })
          await render()
        }
      )
    }
    case 'chat':
      return chat.toggle()
    case 'draft-story':
      return chat.compose(
        'Make a new video draft from the current Story. Use my latest edits to the beats, visual ideas and speaker notes, even where they differ from the original arc. Follow the active creative decisions and keep previous drafts.'
      )
    case 'ask-beat':
      return chat.beat(p.beats[i])
    case 'agent-brief': {
      const direction =
        p.mode === 'slides'
          ? 'Build a live deck with the presentation pipeline. Include speaker notes and register a fresh Drafts/Slides/<version>/index.html with its assets. Check the reveals and presenter view.'
          : 'Create a video draft with the video pipeline and register a fresh cut under Drafts/Video.'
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
        'Edit brief',
        '<label>Brief<textarea rows="9" name="brief">' + esc(p.brief) + '</textarea></label>',
        'Save brief',
        (v) => save({ brief: v.get('brief') })
      )
    case 'beat':
      return promptForm(id ? 'Edit beat' : 'New beat', editBeat(p, p.beats[i]), 'Save beat', (v) => {
        const beats = [...p.beats],
          idx = id ? i : beats.length
        beats[idx] = {
          ...beats[idx],
          title: v.get('title'),
          body: v.get('body'),
          visualIdea: v.get('visualIdea'),
          speakerNotes: v.get('speakerNotes'),
          assets: v.getAll('assets')
        }
        return save({ beats })
      })
    case 'up':
    case 'down':
      return changeBeat(i, action === 'up' ? -1 : 1)
    case 'remove':
      return promptForm(
        'Remove beat?',
        '<p>' + esc(p.beats[i].title) + ' will be removed. Its files stay in Assets.</p>',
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
          toast('Added to Release')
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
    case 'path':
      await navigator.clipboard.writeText([data.root, p.folder, file.path].join('/'))
      toast('File path copied')
      break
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
  if (e.target.name === 'output') {
    const section = ['story', 'direction', 'assets', 'review', 'release', 'history'].includes(page)
      ? page
      : 'story'
    const detail = section === 'direction' ? location.hash.split('/')[3] : ''
    location.hash = ['p', e.target.value, section, detail].filter(Boolean).join('/')
    return
  }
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
  if (p && !modal.open)
    upload({ review: 'draft', release: 'release' }[page] || 'asset', Array.from(e.dataTransfer.files))
})
// A release can be edited in a separate tab. Bring back the updated cards
// without interrupting an active search, an edit or a playing video.
window.addEventListener('focus', async () => {
  if (page !== 'release' || !$('.ga-sections') || modal.open) return
  const previous = p
  const state = await api('changes')
  if (
    p === previous &&
    !modal.open &&
    !$('.ga-bar input[type=search]')?.value &&
    state.projects.some((item) => item.id === pid && item.revision !== p.revision)
  )
    await render()
})
// Avoid repainting a playing draft or an in-progress edit when an agent writes.
setInterval(async () => {
  if (document.hidden || pending || !data) return
  pending = true
  try {
    const decisions = $('#view [data-posture-revision]')
    const next = await api(decisions ? 'changes?project=' + encodeURIComponent(pid) : 'changes')
    chat.syncPreset(next.presetState)
    syncEditor?.(next.presetState)
    chat.activity(next.approvals || [], data.projects, next.questions || [])
    const current = new Map(data.projects.map((project) => [project.id, project]))
    if (
      (decisions?.isConnected && String(next.postureRevision) !== decisions.dataset.postureRevision) ||
      next.projects.length !== data.projects.length ||
      next.projects.some(({ id, revision }) => {
        const project = current.get(id)
        return !project || revision !== project.revision
      }) ||
      JSON.stringify(next.referenceVersions) !== JSON.stringify(data.references.map((r) => r.version)) ||
      JSON.stringify(next.style) !== JSON.stringify(data.style) ||
      JSON.stringify(next.policy) !== JSON.stringify(data.policy)
    )
      $('#alert').innerHTML =
        '<button class="btn" data-do="refresh">' +
        icon('refresh-cw', 16) +
        ' Library changed · Refresh</button>'
    else if ($('#alert')) $('#alert').replaceChildren()
  } catch {
    if ($('#alert')) $('#alert').textContent = 'Storybench is offline. Reopen the app to reconnect.'
  } finally {
    pending = false
  }
}, 6000)
async function start() {
  const pendingLaunch = sessionStorage.getItem('prepare-release')
  sessionStorage.removeItem('prepare-release')
  await render()
  if (!pendingLaunch || !p) return
  const { target, ids } = JSON.parse(pendingLaunch)
  if (target === location.hash && page === 'release') await chat.publish(ids)
}
start()
