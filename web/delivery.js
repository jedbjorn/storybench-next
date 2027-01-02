import { paint } from './changes.js'
import { esc, icon, size } from './ui.js'
import { draftName, reviewFiles } from './deck.js'
import { isImage, isPdf, isVideo, mountSlides } from './review-media.js'
import { canvaLinks, designUrls, videoImages, manageThumbnails } from './thumbnails.js'

export const packageIds = (f) =>
  [f.id, f.titlesId, f.descriptionId, ...(f.thumbnailIds || []), f.captionId].filter(Boolean)
export const videoPackage = (f) => f.mode === 'video' && /\.(mp4|mov|webm|mkv|m4v)$/i.test(f.name)
export const needsPublishing = (file) =>
  file.titles?.length !== 3 || !file.description?.trim() || file.thumbnailIds?.length !== 3

// Show what the agent will add. A design link alone isn't a downloadable thumbnail.
export async function publishHint(el, api, file, hasDesign = !!file?.canvaUrl) {
  const titles = 3 - (file?.titles?.length || 0)
  const images = 3 - (file?.thumbnailIds?.length || 0)
  function describe(connected) {
    const items = []
    if (titles) items.push(titles + (titles === 1 ? ' title option' : ' title options'))
    if (!file?.description?.trim()) items.push('a description')
    if (images) {
      const provider = connected ? 'Canva ' : connected === false ? 'native ' : ''
      const noun = images === 1 ? 'thumbnail' : 'thumbnails'
      items.push(`${images} ${provider}${noun}` + (connected ? ' with an edit link' : ''))
    } else if (connected && !hasDesign) {
      if (!items.length) {
        el.textContent = 'Create an editable Canva design. Your saved images stay in place.'
        return true
      }
      items.push('a Canva edit link')
    }
    if (!items.length) {
      el.textContent = 'Publish info is ready to review.'
      return false
    }
    const list = new Intl.ListFormat('en').format(items)
    el.textContent = file
      ? 'Your agent will add ' + list + '.'
      : 'Your agent will fill in missing details for each video, up to ' + list + '.'
    return true
  }
  if (!images && hasDesign) return describe()
  if (!file || needsPublishing(file)) describe()
  else el.textContent = 'Checking Canva…'
  try {
    return describe((await api('canva', { action: 'status' })).connected)
  } catch {
    // The agent checks again at launch. Keep the provider-neutral hint.
    return describe()
  }
}
const option = (f, id) =>
  `<option value="${esc(f.id)}" ${id === f.id ? 'selected' : ''}>${esc(draftName(f))}</option>`

export function editDetails(file, ctx, copy) {
  const { project, post, promptForm, render, toast } = ctx
  const publishing = file.kind === 'release' && videoPackage(file)
  const captions = publishing
    ? project.files.filter(
        (f) =>
          !f.missing &&
          /\.(srt|vtt)$/i.test(f.name) &&
          ((f.kind === 'asset' && f.path.startsWith('Assets/')) || f.id === file.captionId)
      )
    : []
  const currentUrl = publishing ? designUrls(file, project)[0] || '' : ''
  const prior =
    file.kind === 'draft' && !copy && !file.previousId && !file.retired
      ? reviewFiles(project, file.mode).filter((f) => f.id !== file.id && f.createdAt <= file.createdAt)
      : []
  const fields = `<div>
    <p>${esc(file.name)} · ${size(file.size)}</p>
    <label>Title<input name="title" maxlength="300" value="${esc(file.title)}" placeholder="${esc(file.name)}"></label>
    ${
      file.mode === 'video'
        ? `<label>Format<select name="format">
      ${!file.format ? '<option value="">Unclassified</option>' : ''}
      <option value="long" ${file.format === 'long' ? 'selected' : ''}>Long Form</option>
      <option value="short" ${file.format === 'short' ? 'selected' : ''}>Short Form</option>
    </select></label>`
        : ''
    }
    <label>Tags <small>Separate with commas</small><input name="tags" placeholder="Tutorial, launch" value="${esc(file.tags?.join(', '))}"></label>
    ${
      prior.length
        ? `<label>Replaces<select name="previousId"><option value="">Independent draft</option>${prior.map((f) => option(f)).join('')}</select>
      <small>Linking a previous draft retires it and moves its open notes here.</small></label>`
        : ''
    }
    ${copy ? '<p>Keep a separate copy for delivery. The original draft and its feedback stay in Review.</p>' : ''}
    ${publishing ? `<label>Canva edit link<input type="url" name="canvaUrl" maxlength="2048" placeholder="https://www.canva.com/design/…/edit" value="${esc(currentUrl)}"></label>` : ''}
    ${captions.length ? `<label>Captions<select name="captionId"><option value="">None</option>${captions.map((f) => option(f, file.captionId)).join('')}</select></label>` : ''}
  </div>`
  promptForm(
    copy ? 'Copy draft to Release?' : 'Edit details',
    fields,
    copy ? 'Copy to Release' : 'Save changes',
    async (v) => {
      const patch = {
        title: v.get('title').trim(),
        tags: v
          .get('tags')
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
      }
      if (publishing && patch.title === (file.title || '')) delete patch.title
      if (v.get('format')) patch.format = v.get('format')
      if (v.get('previousId')) patch.previousId = v.get('previousId')
      if (publishing && v.get('canvaUrl').trim() !== currentUrl)
        patch.canvaUrl = v.get('canvaUrl').trim()
      if (captions.length) patch.captionId = v.get('captionId') || null
      await post(copy ? 'release' : 'deliverable', {
        fileId: file.id,
        patch,
        revision: project.revision
      })
      await render()
      toast(copy ? 'Added to Release' : 'Changes saved')
    }
  )
}

export function cleanupDeadline(file) {
  const due = file.assetCleanup.dueAt
  const label = new Date(due).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit'
  })
  return `<time datetime="${esc(due)}">${esc(label)}</time>`
}

function cleanupFields(file, project, plan) {
  const scheduled = file.assetCleanup
  if (!scheduled && !plan) return ''
  if (plan?.blocked) return `<p class="ga-blocked">${esc(plan.blocked)}</p>`
  const sources = scheduled && new Map(project.files.map((f) => [f.id, f]))
  const files = scheduled
    ? scheduled.items.map((item) => sources.get(item.id)).filter(Boolean)
    : plan.items
  if (!scheduled && !files.length) return '<p class="ga-blocked">No unused files to remove.</p>'
  const total = plan?.bytes ?? files.reduce((sum, f) => sum + f.size, 0)
  return `<section class="ga-cleanup">
    <label class="check"><input type="checkbox" name="cleanup" checked aria-describedby="cleanup-warning">
      ${scheduled ? 'Keep scheduled cleanup' : 'Remove these unused files after 3 days'}</label>
    <p id="cleanup-warning"><span>${
      scheduled
        ? `Permanent deletion is scheduled for ${cleanupDeadline(file)}. Uncheck and save to cancel.`
        : 'Storybench will permanently delete these files 72 hours after you mark this video consumed. Cancel before then in Edit usage or move the release back to Staged.'
    }</span><span>${scheduled ? 'Save changes to cancel this cleanup.' : 'No cleanup will be scheduled for this video.'}</span></p>
    <b>${files.length} ${files.length === 1 ? 'file' : 'files'} · ${size(total)}</b>
    <ul tabindex="0" aria-label="Unused files">${files
      .map((f) => `<li><span>${esc(f.path)}</span><small>${size(f.size)}</small></li>`)
      .join('')}</ul>
  </section>`
}

export async function recordUse(file, ctx, button) {
  const { project, post, promptForm, render, toast } = ctx
  let plan
  let revision = project.revision
  if (!file.consumed && videoPackage(file)) {
    button.disabled = true
    try {
      plan = await ctx.api('consumption/' + project.id + '?fileId=' + encodeURIComponent(file.id))
      if (plan.revision !== revision) {
        const state = await ctx.api('state?project=' + project.id)
        const fresh = state.projects.find((item) => item.id === project.id)
        const current = fresh?.files.find((item) => item.id === file.id)
        if (
          fresh?.revision !== plan.revision ||
          fresh.retired ||
          JSON.stringify(current) !== JSON.stringify(file)
        )
          return toast('This release changed. Review it again before marking it consumed.')
        revision = plan.revision
      }
    } finally {
      button.disabled = !!document.querySelector('#view [data-dirty]')
    }
    if (!button.isConnected || button.disabled || document.querySelector('dialog[open]')) return
  }
  const today = new Date()
  const local = new Date(today.getTime() - today.getTimezoneOffset() * 60000).toISOString()
  promptForm(
    file.consumed ? 'Edit usage' : 'Mark consumed',
    `<p class="ga-usage-name">${esc(draftName(file))}</p>
     <div class="ga-usage-fields"><label>Date used<input type="date" name="consumedAt" required value="${esc((file.consumedAt || local).slice(0, 10))}"></label>
     <label>Published URL <small>Optional</small><input type="url" name="url" placeholder="https://" maxlength="2048" value="${esc(file.url)}"></label></div>
     ${cleanupFields(file, project, plan)}`,
    file.consumed ? 'Save changes' : 'Mark consumed',
    async (values) => {
      const patch = {
        consumed: true,
        consumedAt: values.get('consumedAt'),
        url: values.get('url').trim()
      }
      if (plan?.digest && values.has('cleanup')) patch.cleanupDigest = plan.digest
      if (file.assetCleanup && !values.has('cleanup')) patch.cleanupDigest = ''
      await post('deliverable', { fileId: file.id, revision, patch })
      await render()
      toast(file.consumed ? 'Usage updated' : 'Marked consumed')
    }
  )
}

function preview(el, file, ctx) {
  const src = ctx.media(file)
  if (isPdf(file)) {
    el.innerHTML =
      '<div class="rv-stage"><div class="rv-frame"></div></div><div class="rv-transport"></div>'
    const player = mountSlides({
      file,
      files: [file],
      ctx,
      frame: el.querySelector('.rv-frame'),
      controls: el.querySelector('.rv-transport'),
      session: { slide: 1 },
      ready() {},
      loading() {},
      fail: (message) => ctx.toast(message)
    })
    return () => player.close()
  }
  if (isVideo(file)) el.innerHTML = `<video controls playsinline src="${src}"></video>`
  else if (isImage(file)) el.innerHTML = `<img alt="${esc(file.name)}" src="${src}">`
  else if (/\.(mp3|wav|ogg|m4a)$/i.test(file.name))
    el.innerHTML = `<audio controls src="${src}"></audio>`
  else if (/\.(txt|md|vtt|srt)$/i.test(file.name) && file.size <= 2 * 1024 ** 2) {
    const pre = document.createElement('pre')
    el.append(pre)
    fetch(src)
      .then((r) => (r.ok ? r.text() : 'File unavailable'))
      .then((text) => {
        pre.textContent = text
      })
  } else el.textContent = 'Open the file from its folder to view it.'
}

const copy = (key, label) =>
  `<button type="button" class="icon-btn" aria-label="Copy ${label}" title="Copy ${label}" data-copy="${key}">${icon('copy', 16)}</button>`

function publishingCopy(file) {
  const title = draftName(file)
  return `<form class="panel ga-copy">
    ${
      !file.retired && !file.consumed
        ? `<div class="ga-assist">
      <button type="button" class="btn" data-launch-publishing aria-describedby="publish-hint">${icon('sparkles', 16)} <span>Generate Publish Info</span></button>
      <small id="publish-hint" role="status"><span data-publish-hint></span><span data-other-chat hidden>Open Chat history in Agent to resume or remove this request.</span></small>
    </div>`
        : ''
    }
    <div class="ga-row"><h3>Title options</h3><small>Choose a title for this release</small></div>
    ${[0, 1, 2]
      .map((i) => {
        const text = file.titles?.[i] || ''
        const selected = text === title
        return `<div class="ga-option">
        <button type="button" class="icon-btn" ${selected ? '' : 'data-title="' + i + '"'} aria-pressed="${selected}" aria-label="Use title ${i + 1}" title="Use this title">${icon(selected ? 'circle-check' : 'circle', 18)}</button>
        <input name="titles" aria-label="Title ${i + 1}" maxlength="300" placeholder="Title ${i + 1}" value="${esc(text)}">
        ${copy(i, 'title option ' + (i + 1))}
      </div>`
      })
      .join('')}
    <div class="ga-row"><h3>Description</h3>${copy('description', 'description')}</div>
    <textarea aria-label="Description" name="description" rows="6" maxlength="16000" placeholder="Add a description…">${esc(file.description)}</textarea>
    <div class="ga-row ga-save" hidden>
      <small>Unsaved changes</small>
      <button type="reset" class="btn">Discard</button>
      <button class="btn primary">Save changes</button>
    </div>
  </form>`
}

function thumbnailSection(file, project, media) {
  const images = videoImages(file, project)
  return `<section class="panel ga-thumbs">
    <div class="ga-row">
      <h3>Thumbnails <small>${images.length} of 3</small></h3>
      ${canvaLinks(file, project)}
      <button class="btn" data-manage-thumbs>${icon('images', 16)} Manage thumbnails</button>
    </div>
    ${
      images.length
        ? `<div class="ga-images">${images
            .map(
              (f) => `<div>
      <button data-thumb="${esc(f.id)}" aria-pressed="${file.thumbnailId === f.id}" title="Use ${esc(f.name)}"><img alt="${esc(f.name)}" src="${media(f)}"></button>
      <div class="ga-row"><small title="${esc(f.name)}">${esc(f.name)}</small><a class="icon-btn" download href="${media(f, true)}" aria-label="Download ${esc(f.name)}">${icon('download', 16)}</a></div>
    </div>`
            )
            .join('')}</div>`
        : '<p>Choose up to three images from Assets or your computer.</p>'
    }
  </section>`
}

function bindCopy(el, file, ctx, change) {
  const form = el.querySelector('.ga-copy')
  const titles = [...form.querySelectorAll('[name=titles]')]
  const description = form.elements.description
  const chosen = titles.find((input) => input.value === draftName(file))
  const save = form.querySelector('.ga-save')
  const launch = form.querySelector('[data-launch-publishing]')
  let available = needsPublishing(file)
  let busy = ''
  // Only block actions that would replace the form. Chat, playback and copying
  // remain available while the creator edits an option or description.
  const mutations = el.querySelectorAll(
    '[data-thumb],[data-manage-thumbs],[data-state-file],[data-do=edit-file],[data-do=pin],[data-usage]'
  )
  function sync() {
    const dirty = [...titles, description].some((input) => input.value !== input.defaultValue)
    form.toggleAttribute('data-dirty', dirty)
    save.hidden = !dirty
    for (const button of mutations) button.disabled = dirty
    if (launch) launch.disabled = dirty || !available || !!busy
    for (const button of form.querySelectorAll('[data-title]'))
      button.disabled = dirty || !titles[button.dataset.title].value.trim()
  }
  form.oninput = sync
  form.onreset = () => setTimeout(sync, 0)
  form.onsubmit = async (e) => {
    e.preventDefault()
    if (save.hidden || form.ariaBusy === 'true') return
    const patch = {}
    if (titles.some((input) => input.value !== input.defaultValue))
      patch.titles = titles.map((input) => input.value.trim()).filter(Boolean)
    if (description.value !== description.defaultValue) patch.description = description.value
    if (chosen && chosen.value !== chosen.defaultValue) patch.title = chosen.value.trim()
    form.ariaBusy = 'true'
    try {
      await change(patch)
    } catch (error) {
      ctx.toast(error.message)
    } finally {
      form.ariaBusy = 'false'
    }
  }
  for (const b of form.querySelectorAll('[data-title]'))
    b.onclick = () => change({ title: titles[b.dataset.title].value.trim() })
  for (const b of el.querySelectorAll('[data-thumb]'))
    b.onclick = () => change({ thumbnailId: b.dataset.thumb })
  el.querySelector('[data-manage-thumbs]').onclick = () => manageThumbnails(file, ctx)
  let unwatch
  if (launch) {
    const hint = form.querySelector('[data-publish-hint]')
    publishHint(hint, ctx.api, file, designUrls(file, ctx.project).length > 0).then((canGenerate) => {
      available = canGenerate
      launch.disabled = form.hasAttribute('data-dirty') || !available || !!busy
    })
    launch.onclick = () => ctx.launchPublishing([file.id])
    unwatch = ctx.watchPublishing(file.id, (status) => {
      busy = status
      launch.setAttribute('aria-busy', String(!!status))
      launch.querySelector('span').textContent = {
        starting: 'Starting agent…',
        running: 'Generating publish info…',
        queued: 'Publish info queued',
        elsewhere: 'Publish info queued',
        '': 'Generate Publish Info'
      }[status]
      hint.hidden = status === 'elsewhere'
      form.querySelector('[data-other-chat]').hidden = !hint.hidden
      sync()
    })
  }
  sync()
  const beforeUnload = (e) => {
    if (form.hasAttribute('data-dirty')) {
      e.preventDefault()
      e.returnValue = true
    }
  }
  window.addEventListener('beforeunload', beforeUnload)
  el.querySelector('[data-back]').onclick = (e) => {
    if (form.hasAttribute('data-dirty') && !confirm('Discard unsaved release changes?'))
      e.preventDefault()
  }
  return () => {
    unwatch?.()
    window.removeEventListener('beforeunload', beforeUnload)
  }
}

export function mountRelease(el, ctx, file, previous) {
  const { project, media, toast, render } = ctx
  const id = esc(file.id)
  const title = draftName(file)
  const publishing = videoPackage(file)
  const consumed = 'Consumed ' + esc(file.consumedAt?.slice(0, 10))
  const usage = file.assetCleanup
    ? `<small>${consumed}</small>`
    : `<button class="textlink" data-usage="${id}" title="Edit usage">${consumed} ${icon('pencil', 14)}</button>`
  const archive = /\.zip$/i.test(file.name)
  const zip = new URLSearchParams(packageIds(file).map((id) => ['id', id]))
  const action = (op, label, symbol) =>
    `<button class="icon-btn" title="${label}" aria-label="${label}" data-do="${op}" data-id="${id}">${icon(symbol, 16)}</button>`
  previous?.dispose?.()
  const buttons = [document.querySelector('.usage-toggle'), document.querySelector('.agent-toggle')]
  paint(
    el,
    `<div class="ga-workspace">
    <header class="ga-head">
      <a class="btn" data-back href="#p/${project.id}/release${file.retired ? '/retired' : file.consumed ? '/consumed' : ''}">${icon('arrow-left', 16)} Back to Release</a>
      <b>${esc(project.name)}</b>
    </header>
    <div class="ga-body">
      <div class="rv-toolbar">
        <h2 title="${esc(title)}">${esc(title)}</h2>
        ${copy('title', 'title')}
        ${
          file.consumed
            ? `${usage}
          ${file.url ? `<a class="textlink" href="${esc(file.url)}" target="_blank" rel="noopener noreferrer">Published link ${icon('external-link', 13)}</a>` : ''}`
            : file.retired
              ? '<span class="ga-staged">Retired</span>'
              : '<span class="ga-staged">Staged</span>'
        }
        <button class="btn" data-do="edit-file" data-id="${id}">${icon('pencil', 15)} Edit details</button>
        ${!file.retired && !file.consumed ? `<button class="btn" data-state-file="${id}" data-retire>${icon('archive', 16)} Retire release</button>` : ''}
        <button class="btn primary" data-state-file="${id}">${icon(file.retired || file.consumed ? 'rotate-ccw' : 'check-check', 16)} ${file.retired ? 'Restore to staged' : file.consumed ? 'Move to staged' : 'Mark consumed'}</button>
      </div>
      ${file.assetCleanup ? `<div class="ga-pending">${icon('clock', 16)} <span>Unused files scheduled for deletion on ${cleanupDeadline(file)}</span><button class="textlink" data-usage="${id}">Edit usage</button></div>` : ''}
      <div class="ga-release">
        <div>
          <div class="ga-preview"></div>
          <div class="ga-file">
            <small title="${esc(file.path)}">${esc(file.name)} · ${size(file.size)}</small>
            ${action('pin', file.pinned ? 'Unpin' : 'Pin to keep', file.pinned ? 'pin-off' : 'pin')}
            ${action('folder', 'Show folder', 'folder-open')}${action('path', 'Copy file path', 'link')}
            ${/\.(txt|md|vtt|srt)$/i.test(file.name) ? action('copytext', 'Copy text', 'copy') : ''}
            <a class="btn" download href="${media(file, true)}">${icon('download', 16)} Download${archive ? ' ZIP' : ''}</a>
            ${archive ? '' : `<a class="btn" download href="/api/zip/${project.id}?${esc(zip)}">${icon('package', 16)} Download ZIP</a>`}
          </div>
        </div>
        ${publishing ? publishingCopy(file) : ''}
      </div>
      ${publishing ? thumbnailSection(file, project, media) : ''}
    </div>
  </div>`,
    '.ga-preview'
  )
  el.querySelector('.ga-head').append(...buttons)
  async function change(patch) {
    if (!el.querySelector('[data-dirty]')) {
      await ctx.post('deliverable', { fileId: file.id, patch, revision: project.revision })
      return render()
    }
    const save = (revision) => ctx.api('deliverable/' + project.id, { fileId: file.id, patch, revision })
    try {
      await save(project.revision)
    } catch (error) {
      // Chat may have filled in another field while this form was open.
      // Retry only independent edits against the freshly checked revision.
      if (error.status !== 409 || !el.querySelector('[data-dirty]')) throw error
      const fresh = (await ctx.api('state?project=' + project.id)).projects.find(
        (p) => p.id === project.id
      )
      const current = fresh?.files.find((f) => f.id === file.id)
      if (!current || fresh.revision === project.revision) throw error
      const fields = ['path', 'changedAt', 'consumed', ...Object.keys(patch)]
      if (fields.some((key) => JSON.stringify(file[key]) !== JSON.stringify(current[key])))
        throw Error(
          'This release changed while you were editing. Copy your edits before discarding them to see the latest version.'
        )
      await save(fresh.revision)
    }
    await render()
  }
  const dispose = publishing ? bindCopy(el, file, ctx, change) : undefined
  for (const b of el.querySelectorAll('[data-copy]'))
    b.onclick = async () => {
      const key = b.dataset.copy
      const text =
        key === 'title'
          ? title
          : key === 'description'
            ? el.querySelector('[name=description]').value
            : el.querySelectorAll('[name=titles]')[key].value
      if (!text.trim()) return toast('Add text to copy first.')
      await navigator.clipboard.writeText(text)
      toast('Copied')
    }
  const close = previous ? previous.close : preview(el.querySelector('.ga-preview'), file, ctx)
  return { dispose, close }
}
