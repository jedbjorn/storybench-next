import { esc, icon } from './ui.js'
import { isImage } from './review-media.js'

export const videoImages = (file, project) =>
  (file.thumbnailIds || [])
    .map((id) => project.files.find((f) => f.id === id && !f.missing))
    .filter(Boolean)

// Older packages copied the image without its Canva URL. Only consider
// options linked to this release or matching an image from its source draft.
export function designUrls(file, project) {
  if (file.canvaUrl !== undefined) return file.canvaUrl ? [file.canvaUrl] : []
  if (!file.thumbnailIds?.length || !project.options.length) return []
  const ids = new Set(file.thumbnailIds)
  const source = file.sourceId && project.files.find((f) => f.id === file.sourceId)
  if (source?.thumbnailIds) {
    const copies = videoImages(file, project)
    for (const asset of videoImages(source, project))
      if (copies.some((copy) => copy.name === asset.name && copy.size === asset.size)) ids.add(asset.id)
  }
  return [
    ...new Set(project.options.filter((o) => o.editUrl && ids.has(o.fileId)).map((o) => o.editUrl))
  ]
}

export function canvaLinks(file, project) {
  const links = designUrls(file, project)
  return links.length
    ? `<div class="ga-canva">${links
        .map(
          (url, i) =>
            `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">Edit in Canva${links.length > 1 ? ' ' + (i + 1) : ''} ${icon('external-link', 13)}</a>`
        )
        .join('')}</div>`
    : ''
}

export function manageThumbnails(file, ctx) {
  const { project, media, promptForm, api, render, toast } = ctx
  const assets = project.files.filter(
    (f) => !f.missing && f.kind === 'asset' && f.path.startsWith('Assets/') && isImage(f)
  )
  const images = videoImages(file, project)
  let selected = images.find((f) => f.id === file.thumbnailId)
  let replace = -1
  let revision = project.revision
  let stale = false
  const previews = []
  const fields = `<div class="ga-picker">
    <section>
      <h3>In this release <small data-count></small></h3>
      <div class="ga-slots"></div>
      <p class="ga-hint" role="status"></p>
    </section>
    <section>
      <div class="ga-sources">
        <h3>Assets</h3>
        <label class="btn">${icon('folder-open', 16)} Browse files<input type="file" aria-label="Browse files" accept=".jpg,.jpeg,.png,.webp,.svg,.avif,.gif" multiple></label>
      </div>
      ${assets.length ? `<label class="search">${icon('search', 15)}<input type="search" aria-label="Find images" placeholder="Find images"></label>` : ''}
      <div class="ga-assets">${assets.map((f) => `<button type="button" data-asset="${esc(f.id)}" title="${esc(f.path)}"><img alt="" loading="lazy" src="${media(f)}"><span>${esc(f.name)}</span></button>`).join('')}</div>
      <p class="ga-no-assets">${assets.length ? 'No matching images.' : 'No images in Assets yet. Browse files to add one.'}</p>
      <small>New files are copied to Assets when you save.</small>
    </section>
  </div>`

  promptForm(
    'Manage thumbnails',
    fields,
    'Save thumbnails',
    async () => {
      // Defer all writes until Save. Keep IDs after each upload so a retry
      // cannot add the same local image twice.
      for (const image of images) {
        if (image.id) continue
        const query = new URLSearchParams({ kind: 'asset', name: image.name })
        const uploaded = await api('add/' + project.id + '?' + query, image.local)
        image.id = uploaded.id
        if (uploaded.revision !== revision + 1) {
          stale = true
          save.disabled = true
          throw Error(
            'The production changed. Your upload is in Assets. Close this dialog and refresh before updating thumbnails.'
          )
        }
        revision = uploaded.revision
      }
      await api('deliverable/' + project.id, {
        fileId: file.id,
        revision,
        patch: { thumbnailIds: images.map((image) => image.id), thumbnailId: selected?.id || null }
      })
      await render()
      toast('Thumbnails saved')
    },
    true
  )
  const form = document.querySelector('#action')
  const slots = form.querySelector('.ga-slots')
  const hint = form.querySelector('.ga-hint')
  const local = form.querySelector('input[type=file]')
  const search = form.querySelector('input[type=search]')
  const save = form.querySelector('.primary')
  const choices = [...form.querySelectorAll('[data-asset]')]
  form.closest('dialog').addEventListener(
    'close',
    () => {
      for (const url of previews) URL.revokeObjectURL(url)
    },
    { once: true }
  )

  function paint() {
    const full = images.length === 3 && replace === -1
    form.querySelector('[data-count]').textContent = images.length + ' of 3'
    slots.innerHTML =
      images
        .map(
          (f, i) => `<div class="ga-slot ${replace === i ? 'replacing' : ''}">
      <button type="button" data-select="${i}" aria-label="Choose thumbnail ${i + 1}" aria-pressed="${selected === f}">
        <img alt="" src="${f.preview || media(f)}">
        <span>${esc(f.name)}</span><small>${selected === f ? icon('check', 14) + ' Selected' : 'Choose'}</small>
      </button>
      <button class="btn" type="button" data-replace="${i}" aria-label="Replace thumbnail ${i + 1}" aria-pressed="${replace === i}">${replace === i ? 'Cancel' : 'Replace'}</button>
      <button type="button" class="icon-btn" data-remove="${i}" aria-label="Remove thumbnail ${i + 1}" title="Remove from release">${icon('x', 16)}</button>
    </div>`
        )
        .join('') || `<div class="ga-slots-empty">${icon('images', 26)} Choose up to three images</div>`
    hint.textContent = full
      ? 'All three slots are full. Choose Replace to swap an image.'
      : replace !== -1
        ? 'Choose a new image for thumbnail ' + (replace + 1) + '.'
        : 'Choose a thumbnail to show on the Release card.'
    local.disabled = full
    for (const b of choices) {
      const used = images.some((image) => image.id === b.dataset.asset)
      b.disabled = full || used
      b.setAttribute('aria-pressed', String(used))
    }
    save.disabled = stale || replace !== -1
  }
  function add(next) {
    const index = replace === -1 ? images.length : replace
    if (!selected || selected === images[index]) selected = next
    images[index] = next
    replace = -1
  }
  slots.onclick = (e) => {
    const button = e.target.closest('button')
    if (!button) return
    const action = button.dataset
    if (action.select !== undefined) selected = images[action.select]
    if (action.replace !== undefined) replace = replace === +action.replace ? -1 : +action.replace
    if (action.remove !== undefined) {
      const [removed] = images.splice(+action.remove, 1)
      if (selected === removed) selected = undefined
      replace = -1
    }
    paint()
  }
  for (const b of choices)
    b.onclick = () => {
      add(assets.find((f) => f.id === b.dataset.asset))
      paint()
    }
  local.onchange = () => {
    const files = Array.from(local.files)
    local.value = ''
    const available = 3 - images.length + Number(replace !== -1)
    if (files.length > available)
      return toast('Choose up to ' + available + (available === 1 ? ' image.' : ' images.'))
    if (!files.every(isImage)) return toast('Choose PNG, JPEG, WebP, SVG, AVIF or GIF images.')
    for (const file of files) {
      const preview = URL.createObjectURL(file)
      previews.push(preview)
      add({ name: file.name, local: file, preview })
    }
    paint()
  }
  if (search) {
    search.oninput = () => {
      const query = search.value.trim().toLowerCase()
      for (const b of choices) b.hidden = !b.title.toLowerCase().includes(query)
      form.querySelector('.ga-no-assets').hidden = choices.some((b) => !b.hidden)
    }
    search.oninput()
  }
  paint()
}
