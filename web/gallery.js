import { paint } from './changes.js'
import { art, esc, icon, size, when } from './ui.js'
import { draftName, isDeck, reviewFiles } from './deck.js'
import { mountReview } from './review.js'
import { isImage, isPdf, isVideo } from './review-media.js'
import { mountRelease, recordUse, cleanupDeadline } from './delivery.js'
import { canvaLinks } from './thumbnails.js'

export function openNotes(project, mode) {
  const active = new Set(
    project.files
      .filter((f) => f.kind === 'draft' && !f.retired && !f.missing && (!mode || f.mode === mode))
      .map((f) => f.id)
  )
  return project.notes.filter((n) => !n.resolved && active.has(n.fileId))
}

const groups = { long: 'Long Form', short: 'Short Form', other: 'Unclassified' }

export function releaseFiles(project, mode = project.mode) {
  const files = project.files.filter(
    (f) => f.kind === 'release' && (!mode || f.mode === mode) && !f.missing
  )
  // A package can retain replaced images for safekeeping. They remain accessible in Assets.
  const folder = (f) => f.path.slice(0, f.path.lastIndexOf('/'))
  const packages = new Set(
    files
      .filter((f) => (f.sourceId || f.packaged) && f.mode === 'video' && f.path.split('/').length === 4)
      .map(folder)
  )
  return files
    .filter((f) => f.sourceId || f.packaged || !packages.has(folder(f)))
    .reverse()
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
}

function card(file, ctx, count) {
  const { project, page, media, poster, picked } = ctx
  const draft = page === 'review'
  const image =
    !draft &&
    file.thumbnailId &&
    project.files.find((f) => f.id === file.thumbnailId && !f.missing && isImage(f))
  const src = image
    ? media(image)
    : isImage(file)
      ? media(file)
      : isPdf(file) || isVideo(file)
        ? poster(file)
        : ''
  const id = esc(file.id)
  const name = esc(draftName(file))
  const tags = file.tags || []
  const label = isDeck(file)
    ? 'Live deck'
    : isVideo(file)
      ? 'Video'
      : file.name.split('.').at(-1).toUpperCase()
  const date = file.consumedAt ? 'Used ' + esc(file.consumedAt.slice(0, 10)) : when(file.createdAt)
  const feedback = count
    ? `<span class="ga-count">${icon('message-square', 13)} ${count} open</span>`
    : ''
  const status =
    draft || file.retired
      ? file.retired
        ? 'Restore'
        : 'Retire'
      : file.consumed
        ? 'Move to staged'
        : 'Mark consumed'
  return `<article class="ga-card card" data-key="${id}" data-search="${esc([file.path, file.title, ...tags].join(' ').toLowerCase())}">
    <a class="ga-open" href="#p/${project.id}/${page}/${id}" title="${name}" aria-label="${draft ? 'Review' : 'Preview'} ${name}">
      <div class="ga-cover">
        ${src ? `${icon(isVideo(file) ? 'film' : 'image', 28)}<img alt="" loading="lazy" src="${src}">` : isDeck(file) ? art('presentation') : icon('file', 32)}
        <span>${icon(isVideo(file) ? 'play' : isDeck(file) ? 'presentation' : 'file', 13)} ${esc(label)}</span>
        ${feedback}
      </div>
      <strong>${name}</strong>
      <small>${date} · ${size(file.size)}</small>
      ${tags.length ? '<div class="ga-tags">' + tags.map((t) => '<span>' + esc(t) + '</span>').join('') + '</div>' : ''}
    </a>
    ${file.assetCleanup ? `<button class="ga-pending" data-usage="${id}" title="Edit usage">${icon('clock', 13)} Cleanup ${cleanupDeadline(file)}</button>` : ''}
    ${!draft ? canvaLinks(file, project) : ''}
    ${!draft ? `<input type="checkbox" name="pick" value="${id}" aria-label="Select ${esc(file.name)}" ${picked.has(file.id) ? 'checked' : ''}>` : ''}
    <div class="ga-foot">
      <button class="textlink" data-state-file="${id}">${icon(file.retired || file.consumed ? 'rotate-ccw' : draft ? 'archive' : 'check-check', 15)} ${status}</button>
      <div class="tools">
        ${!draft && !file.retired && !file.consumed ? `<button class="icon-btn" data-state-file="${id}" data-retire title="Retire release" aria-label="Retire release">${icon('archive', 15)}</button>` : ''}
        <button class="icon-btn" data-do="edit-file" data-id="${id}" title="Edit details" aria-label="Edit details">${icon('pencil', 15)}</button>
        ${!draft ? `<a class="icon-btn" download href="${media(file, true)}" title="Download ${esc(file.name)}" aria-label="Download ${esc(file.name)}">${icon('download', 16)}</a>` : file.retired ? '' : isDeck(file) ? `<button class="icon-btn" data-do="publish-deck" data-id="${id}" title="Publish deck" aria-label="Publish deck">${icon('package-plus', 16)}</button>` : `<button class="icon-btn" data-do="release" data-id="${id}" title="Copy to Release" aria-label="Copy to Release">${icon('package-plus', 16)}</button>`}
      </div>
    </div>
  </article>`
}

// Only retain the last gallery position for the return trip from its viewer.
let lastGallery
function gallery(el, ctx, active, past, retired) {
  const { project, page, fileId, picked } = ctx
  const draft = page === 'review'
  const slides = project.mode === 'slides'
  const archive = draft ? 'retired' : 'consumed'
  const retiredTab = !draft && fileId === 'retired'
  const old = fileId === archive || retiredTab
  const files = retiredTab ? retired : old ? past : active
  const notes = new Map()
  if (draft)
    for (const n of openNotes(project, project.mode)) notes.set(n.fileId, (notes.get(n.fileId) || 0) + 1)
  const section = (name, rows) =>
    !rows.length
      ? ''
      : `<section class="ga-section" data-group="${rows[0].format || 'other'}">
      <h2>${esc(name)} <small>${rows.length}</small></h2>
      <div class="ga-grid">${rows.map((file) => card(file, ctx, notes.get(file.id))).join('')}</div>
    </section>`
  const sections = slides
    ? section('Presentations', files)
    : Object.entries(groups)
        .map(([key, label]) =>
          section(
            label,
            files.filter((f) => (f.format || 'other') === key)
          )
        )
        .join('')
  const tab = (label, current, n, suffix = '') =>
    `<a href="#p/${project.id}/${page}${suffix}" ${current ? 'aria-current="page"' : ''}>${label} <small>${n}</small></a>`
  const upload = `<button class="btn primary" data-do="upload" data-id="${draft ? 'draft' : 'release'}">${icon('upload', 16)} ${draft ? 'Upload draft' : 'Add files'}</button>`
  const emptyTitle = retiredTab
    ? 'No retired releases'
    : old
      ? draft
        ? 'No retired drafts'
        : 'No consumed releases'
      : draft
        ? 'Review a ' + (slides ? 'slide deck' : 'video cut')
        : 'Stage your first release'
  const hint = retiredTab
    ? 'Retire a staged release to keep it here. You can restore it at any time.'
    : old
      ? draft
        ? 'Retire a draft to keep a read-only copy of its feedback here.'
        : 'Mark a release consumed after you use it.'
      : draft
        ? slides
          ? 'Upload a PDF or numbered slide images, or ask your agent to build a live presentation.'
          : 'Upload an MP4 or WebM, then mark a frame and leave feedback for your agent.'
        : 'Copy a draft from Review or add a finished file here.'
  paint(
    el,
    `<div class="bar ga-bar">
    <nav class="ga-status">${tab(draft ? 'Active' : 'Staged', !old, active.length)}${tab(draft ? 'Retired' : 'Consumed', fileId === archive, past.length, '/' + archive)}${draft ? '' : tab('Retired', retiredTab, retired.length, '/retired')}</nav>
    <div class="actions">
      ${files.length || el.querySelector('input[type=search]')?.value ? `<label class="search">${icon('search', 15)}<input type="search" aria-label="Find files" placeholder="Find by title or tag"></label>` : ''}
      ${!draft && files.length ? `<button class="btn" data-do="package" ${picked.size ? '' : 'disabled'}>${icon('package', 16)} <span>ZIP selected${picked.size ? ' (' + picked.size + ')' : ''}</span></button>` : ''}
      ${files.length ? upload : ''}
    </div>
  </div>
  ${sections ? `<div class="ga-sections">${sections}</div>` : `<section class="rv-empty"><div>${icon(old ? 'archive' : draft ? (slides ? 'presentation' : 'film') : 'package', 28)}</div><h2>${emptyTitle}</h2><p>${hint}</p>${old ? '' : upload}</section>`}
  <p class="ga-none" hidden>No matching files.</p>`
  )
  for (const img of el.querySelectorAll('.ga-cover img')) img.onerror = () => img.remove()
  const search = el.querySelector('input[type=search]')
  const key = [project.id, project.mode, page, retiredTab ? 'retired' : old].join('/')
  for (const link of el.querySelectorAll('.ga-open'))
    link.onclick = (event) => {
      if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
      lastGallery = { key, query: search.value, top: window.scrollY, href: link.hash }
    }
  if (search)
    search.oninput = () => {
      let found = false
      for (const group of el.querySelectorAll('.ga-section')) {
        let count = 0
        for (const item of group.querySelectorAll('[data-search]')) {
          item.hidden = !item.dataset.search.includes(search.value.trim().toLowerCase())
          if (!item.hidden) count++
        }
        group.hidden = !count
        group.querySelector('h2 small').textContent = count
        found ||= !!count
      }
      el.querySelector('.ga-none').hidden = found
    }
  if (search?.value) search.oninput()
  if (search && lastGallery?.key === key) {
    search.value = lastGallery.query
    search.oninput()
    const prior = [...el.querySelectorAll('.ga-open')].find((link) => link.hash === lastGallery.href)
    prior?.focus({ preventScroll: true })
    window.scrollTo(0, lastGallery.top)
  }
  lastGallery = null
}

// Keep the dock outside the viewer so a marked frame can still be sent to chat.
// The native dialog remains available for edits and confirmations on top.
function viewer(el, ctx, file) {
  const { project, page } = ctx
  const base = '#p/' + project.id + '/' + page
  const returnTo = base + (file.retired ? '/retired' : '')
  el.innerHTML = `<div class="ga-backdrop"><section class="ga-viewer" role="dialog" aria-label="Review draft">
     <header class="ga-head"><button class="btn" data-back>${icon('arrow-left', 16)} Review</button>
     <b>${esc(project.name)}</b>
     <button class="icon-btn" data-back aria-label="Close ${page}" title="Close (Esc)">${icon('x', 20)}</button>
     </header>
     <div class="ga-content"></div>
  </section></div>`
  const head = el.querySelector('.ga-head')
  head.lastElementChild.before(
    document.querySelector('.usage-toggle'),
    document.querySelector('.agent-toggle')
  )
  for (const sibling of document.querySelectorAll('.rail, .inner > :not(#view)')) sibling.inert = true
  const close = () => {
    location.hash = returnTo
  }
  for (const button of el.querySelectorAll('[data-back]')) button.onclick = close
  const backdrop = el.querySelector('.ga-backdrop')
  backdrop.onclick = (e) => {
    if (e.target === backdrop) close()
  }
  const content = el.querySelector('.ga-content')
  const review = mountReview(content, {
    ...ctx,
    select: (id) => {
      location.hash = base + '/' + id
    }
  })
  const keys = (e) => {
    if (
      e.key === 'Escape' &&
      !e.defaultPrevented &&
      !document.fullscreenElement &&
      !document.querySelector('dialog[open]') &&
      !e.target.closest('#agent-pane')
    )
      close()
  }
  document.addEventListener('keydown', keys)
  const focus = content.querySelector('.rv-player') || head.querySelector('[data-back]')
  if (!document.querySelector('#agent-pane:focus-within')) focus.focus({ preventScroll: true })
  return {
    update: review.update,
    close() {
      document.removeEventListener('keydown', keys)
      review.close()
    }
  }
}

export function mountGallery(el, ctx) {
  const { page, fileId, post, render, toast } = ctx
  let { project } = ctx
  const draft = page === 'review'
  const releases = draft ? [] : releaseFiles(project)
  const active = draft
    ? reviewFiles(project, project.mode)
    : releases.filter((f) => !f.retired && !f.consumed)
  const past = draft ? reviewFiles(project, project.mode, true) : releases.filter((f) => f.consumed)
  const retired = releases.filter((f) => f.retired)
  const current = [...active, ...past, ...retired].find((f) => f.id === fileId)
  let review, release
  if (current) {
    if (draft) review = viewer(el, ctx, current)
    else release = mountRelease(el, ctx, current)
    // An edited dependency changes the live deck even if index.html is identical.
    const folder = isDeck(current) && current.path.slice(0, -'index.html'.length)
    const members = (item) =>
      item.files
        .filter((f) => !f.missing && f.path.startsWith(folder))
        .map((f) => [f.id, f.path, f.size, f.changedAt])
    ctx.bindViewer({
      matches(next) {
        const file = next?.files.find((f) => f.id === fileId)
        return (
          file &&
          !file.missing &&
          file.kind === current.kind &&
          file.path === current.path &&
          file.mode === current.mode &&
          file.changedAt === current.changedAt &&
          file.size === current.size &&
          (!draft || !!file.retired === !!current.retired) &&
          (!folder || JSON.stringify(members(project)) === JSON.stringify(members(next)))
        )
      },
      update(next, file) {
        ctx.project = project = next
        if (draft) {
          el.querySelector('.ga-head b').textContent = next.name
          review.update(next, file)
        } else release = mountRelease(el, ctx, file, release)
        bindActions()
      }
    })
  } else gallery(el, ctx, active, past, retired)
  function bindActions() {
    for (const button of el.querySelectorAll('[data-usage]'))
      button.onclick = () =>
        recordUse(
          project.files.find((f) => f.id === button.dataset.usage),
          ctx,
          button
        )
    for (const button of el.querySelectorAll('[data-state-file]'))
      button.onclick = async () => {
        const file = project.files.find((f) => f.id === button.dataset.stateFile)
        const retirement = draft || file.retired || button.hasAttribute('data-retire')
        if (!retirement && !file.consumed) return recordUse(file, ctx, button)
        const patch = retirement ? { retired: !file.retired } : { consumed: false }
        await post('deliverable', { fileId: file.id, patch, revision: project.revision })
        ctx.picked.delete(file.id)
        if (current) history.replaceState(null, '', '#p/' + project.id + '/' + page)
        await render()
        toast(
          draft
            ? file.retired
              ? 'Draft restored'
              : 'Draft retired'
            : retirement && !file.retired
              ? 'Release retired · Restore it from Retired'
              : 'Moved to staged'
        )
      }
  }
  bindActions()
  return () => {
    review?.close()
    release?.dispose?.()
    release?.close?.()
  }
}
