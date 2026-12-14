import { esc, icon, size } from './ui.js'
import { draftName, reviewFiles } from './deck.js'
import { isImage, isPdf, isVideo, mountSlides } from './review-media.js'

export const packageIds = (f) =>
  [f.id, f.titlesId, f.descriptionId, ...(f.thumbnailIds || []), f.captionId].filter(Boolean)
const videoPackage = (f) => f.mode === 'video' && /\.(mp4|mov|webm|mkv|m4v)$/i.test(f.name)
const option = (f, id) =>
  `<option value="${esc(f.id)}" ${id === f.id ? 'selected' : ''}>${esc(draftName(f))}</option>`

function publishingFields(file, attachments, media) {
  const images = attachments.filter(isImage)
  const captions = attachments.filter((f) => /\.(srt|vtt)$/i.test(f.name))
  return `<div class="ga-publishing">
    <h3>Title options</h3>
    ${[0, 1, 2]
      .map(
        (
          i
        ) => `<div class="ga-option"><input name="titles" aria-label="Title ${i + 1}" maxlength="300" placeholder="Title ${i + 1}" value="${esc(file.titles?.[i])}">
    <button type="button" class="icon-btn" title="Use title ${i + 1}" aria-label="Use title ${i + 1}" data-use>${icon('arrow-up-left', 16)}</button></div>`
      )
      .join('')}
    <label>Description<textarea name="description" rows="4" maxlength="16000" placeholder="Add a description…">${esc(file.description)}</textarea></label>
    <h3>Thumbnails <small>Choose up to three</small></h3>
    ${
      images.length
        ? `<div class="ga-images">${images.map((f) => `<label title="${esc(f.name)}"><img alt="" loading="lazy" src="${media(f)}"><input type="checkbox" name="thumbnailIds" aria-label="${esc(f.name)}" value="${esc(f.id)}" ${file.thumbnailIds?.includes(f.id) ? 'checked' : ''}></label>`).join('')}</div>
    <label>Selected thumbnail<select name="thumbnailId"></select></label>`
        : '<p>Add images in Assets to choose thumbnails.</p>'
    }
    ${captions.length ? `<label>Captions<select name="captionId"><option value="">None</option>${captions.map((f) => option(f, file.captionId)).join('')}</select></label>` : ''}
  </div>`
}

function bindChoices(form, attachments, file) {
  for (const button of form.querySelectorAll('[data-use]'))
    button.onclick = () => {
      const input = button.previousElementSibling
      if (input.value.trim()) form.elements.title.value = input.value
      else input.focus()
    }
  const selected = form.elements.thumbnailId
  if (!selected) return
  const boxes = [...form.querySelectorAll('[name=thumbnailIds]')]
  function refresh(id) {
    const checked = boxes.filter((b) => b.checked).map((b) => b.value)
    for (const b of boxes) b.disabled = !b.checked && checked.length >= 3
    selected.innerHTML =
      '<option value="">Auto preview</option>' +
      attachments
        .filter((f) => checked.includes(f.id))
        .map((f) => option(f, id))
        .join('')
    selected.disabled = !checked.length
  }
  for (const b of boxes) b.onchange = () => refresh(selected.value || b.value)
  refresh(file.thumbnailId)
}

export function editDetails(file, ctx, copy) {
  const { project, post, promptForm, render, toast, media } = ctx
  const video = videoPackage(file)
  const ids = packageIds(file).slice(1)
  const attachments = project.files
    .filter(
      (f) => !f.missing && ((f.kind === 'asset' && f.path.startsWith('Assets/')) || ids.includes(f.id))
    )
    .sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id))
  const prior =
    file.kind === 'draft' && !copy && !file.previousId && !file.retired
      ? reviewFiles(project, file.mode).filter((f) => f.id !== file.id && f.createdAt <= file.createdAt)
      : []
  const fields = `<div class="${video ? 'ga-editor' : ''}"><div>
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
      <small>Linking a previous draft retires it and keeps its notes.</small></label>`
        : ''
    }
    ${copy ? '<p>Keep a separate copy for delivery. The original draft and its feedback stay in Review.</p>' : ''}
  </div>${video ? publishingFields(file, attachments, media) : ''}</div>`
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
      if (v.get('format')) patch.format = v.get('format')
      if (v.get('previousId')) patch.previousId = v.get('previousId')
      if (video)
        Object.assign(patch, {
          titles: v
            .getAll('titles')
            .map((t) => t.trim())
            .filter(Boolean),
          description: v.get('description'),
          thumbnailIds: v.getAll('thumbnailIds'),
          thumbnailId: v.get('thumbnailId') || null,
          captionId: v.get('captionId') || null
        })
      await post(copy ? 'release' : 'deliverable', {
        fileId: file.id,
        patch,
        revision: project.revision
      })
      await render()
      toast(copy ? 'Added to Release' : 'Changes saved')
    },
    video
  )
  if (video) bindChoices(document.querySelector('#action'), attachments, file)
}

export function recordUse(file, ctx) {
  const { project, post, promptForm, render, toast } = ctx
  const today = new Date()
  const local = new Date(today.getTime() - today.getTimezoneOffset() * 60000).toISOString()
  promptForm(
    file.consumed ? 'Edit usage' : 'Mark consumed',
    `<p>${esc(draftName(file))}</p><label>Date used<input type="date" name="consumedAt" required value="${esc((file.consumedAt || local).slice(0, 10))}"></label>
     <label>Published URL <small>Optional</small><input type="url" name="url" placeholder="https://" maxlength="2048" value="${esc(file.url)}"></label>`,
    file.consumed ? 'Save changes' : 'Mark consumed',
    async (values) => {
      await post('deliverable', {
        fileId: file.id,
        revision: project.revision,
        patch: { consumed: true, ...Object.fromEntries(values) }
      })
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

export function mountRelease(el, ctx, file) {
  const { project, media, post, toast, render } = ctx
  const id = esc(file.id)
  const title = draftName(file)
  const choices = [title, ...(file.titles || []).filter((t) => t !== title)]
  const images = (file.thumbnailIds || [])
    .map((id) => project.files.find((f) => f.id === id))
    .filter(Boolean)
  const zip = new URLSearchParams(packageIds(file).map((id) => ['id', id]))
  const action = (op, label, symbol) =>
    `<button class="icon-btn" title="${label}" aria-label="${label}" data-do="${op}" data-id="${id}">${icon(symbol, 16)}</button>`
  const copy = (key, label) =>
    `<button class="icon-btn" aria-label="Copy ${label}" title="Copy ${label}" data-copy="${key}">${icon('copy', 16)}</button>`
  el.innerHTML = `<div class="rv-toolbar">
      <h2>${esc(title)}</h2>
      <button class="btn" data-do="edit-file" data-id="${id}">${icon('pencil', 15)} Edit details</button>
      <button class="btn primary" data-state-file="${id}">${icon(file.consumed ? 'rotate-ccw' : 'check-check', 16)} ${file.consumed ? 'Move to staged' : 'Mark consumed'}</button>
    </div>
    <div class="ga-release">
      <div>
        <div class="ga-preview"></div>
        <div class="ga-file">
          <small title="${esc(file.path)}">${esc(file.name)} · ${size(file.size)}</small>
          ${action('pin', file.pinned ? 'Unpin' : 'Pin to keep', file.pinned ? 'pin-off' : 'pin')}
          ${action('folder', 'Show folder', 'folder-open')}${action('path', 'Copy file path', 'link')}
          ${/\.(txt|md|vtt|srt)$/i.test(file.name) ? action('copytext', 'Copy text', 'copy') : ''}
          <a class="btn" download href="${media(file)}?download">${icon('download', 16)} Download</a>
          <a class="btn" download href="/api/zip/${project.id}?${esc(zip)}">${icon('package', 16)} Download ZIP</a>
        </div>
      </div>
      <aside class="panel ga-copy">
        ${
          file.consumed
            ? `<section><button class="textlink" data-usage>Consumed ${esc(file.consumedAt?.slice(0, 10))} ${icon('pencil', 14)}</button>
          ${file.url ? `<a href="${esc(file.url)}" target="_blank" rel="noopener noreferrer">${esc(file.url)} ${icon('external-link', 13)}</a>` : ''}</section>`
            : ''
        }
        <section><h4>Titles</h4>${choices.map((t, i) => `<div class="ga-option"><span>${esc(t)}</span>${i ? `<button class="icon-btn" data-title="${i}" title="Use this title" aria-label="Use this title">${icon('check', 16)}</button>` : ''}${copy(i, i ? 'title option ' + i : 'title')}</div>`).join('')}</section>
        ${
          videoPackage(file)
            ? `<section><div class="ga-option"><h4>Description</h4>${file.description ? copy('description', 'description') : ''}</div>
          <p>${esc(file.description || 'Add a description in Edit details.')}</p></section>
        <section><h4>Thumbnails</h4>
        ${images.length ? `<div class="ga-images">${images.map((f) => `<div><button data-thumb="${esc(f.id)}" aria-pressed="${f.id === file.thumbnailId}" title="${esc(f.name)}"><img alt="${esc(f.name)}" src="${media(f)}"></button><a download href="${media(f)}?download" aria-label="Download ${esc(f.name)}">${icon('download', 15)}</a></div>`).join('')}</div>` : '<p>Choose up to three images in Edit details.</p>'}
        </section>`
            : ''
        }
      </aside>
    </div>`
  async function change(patch) {
    await post('deliverable', { fileId: file.id, patch, revision: project.revision })
    await render()
  }
  for (const b of el.querySelectorAll('[data-copy]'))
    b.onclick = async () => {
      await navigator.clipboard.writeText(
        b.dataset.copy === 'description' ? file.description : choices[b.dataset.copy]
      )
      toast('Copied')
    }
  for (const b of el.querySelectorAll('[data-title]'))
    b.onclick = () => change({ title: choices[b.dataset.title] })
  for (const b of el.querySelectorAll('[data-thumb]'))
    b.onclick = () => change({ thumbnailId: b.dataset.thumb })
  if (file.consumed) el.querySelector('[data-usage]').onclick = () => recordUse(file, ctx)
  return preview(el.querySelector('.ga-preview'), file, ctx)
}
