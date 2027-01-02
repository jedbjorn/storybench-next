import { esc, icon } from './ui.js'
import { fields } from './templates.js'

// Keep edits in the form until Save style. Only locally owned links are editable.
export function mountProfile(form, { data, project, api, save, render, show, toast }) {
  const local = project ?? data
  const parent =
    project?.fixedMode &&
    data.projects.find(
      (p) => p.projectOnly && p.id === project.productionId && p.outputIds.includes(project.id)
    )
  const shots = []
  const remove = []
  function collect(owner, inherited) {
    for (const ref of owner.references ?? []) {
      if (!ref.styleField) continue
      shots.push({
        ref,
        inherited,
        text: owner.style[ref.styleField],
        field: ref.styleField,
        title: ref.title,
        src:
          '/reference/' +
          (owner.id || 'global') +
          '/' +
          encodeURIComponent(ref.id) +
          '?v=' +
          encodeURIComponent(ref.version)
      })
    }
  }
  if (project) collect(data, 'Global')
  if (parent) collect(parent, 'Project')
  collect(local)

  function card({ ref, title, inherited, src, ready }, index) {
    const missing = ref?.status === 'missing'
    const status = inherited
      ? inherited + ' style'
      : ref?.status === 'analyzed'
        ? 'Analyzed'
        : ref?.status === 'ready'
          ? 'Ready for agent'
          : ''
    return `<div class="style-shot" data-shot="${index}">
      <button type="button" class="shot-preview" title="${esc(title)}" aria-label="Preview ${esc(title)}" ${missing ? 'disabled' : ''}>
        ${missing ? 'File missing' : '<img src="' + esc(src) + '" alt="' + esc(title) + '">'}
      </button>
      ${inherited ? '' : `<button type="button" class="shot-remove" aria-label="Remove ${esc(title)}" title="Remove screenshot from style">${icon('x', 15)}</button>`}
      ${
        status
          ? '<small>' + status + '</small>'
          : missing
            ? ''
            : `<label class="shot-prepare"><input type="checkbox" ${ready ? 'checked' : ''}> Prepare for agent</label>`
      }
    </div>`
  }

  for (const tile of form.querySelectorAll('.style-field')) {
    const field = tile.dataset.field
    const input = tile.querySelector('input[type=file]')
    const list = tile.querySelector('.style-shots')
    function draw() {
      list.innerHTML = shots
        .map((shot, index) => (shot?.field === field ? card(shot, index) : ''))
        .join('')
    }
    function dirty() {
      form.toggleAttribute('data-dirty', remove.length > 0 || shots.some((s) => s?.file || s?.ready))
    }
    function attach(files) {
      for (const file of files) {
        if (!/\.(png|jpe?g|webp)$/i.test(file.name) || !file.size || file.size > 16 * 1024 ** 2) {
          toast('Choose PNG, JPEG or WebP screenshots up to 16 MB each.')
          continue
        }
        shots.push({ field, file, title: file.name, src: URL.createObjectURL(file) })
      }
      dirty()
      draw()
    }
    tile.querySelector('[data-attach]').onclick = () => input.click()
    input.onchange = () => {
      attach(input.files)
      input.value = ''
    }
    tile.onpaste = (event) => {
      if (!event.clipboardData.files.length) return
      event.preventDefault()
      attach(event.clipboardData.files)
    }
    tile.ondragover = (event) => {
      if (!event.dataTransfer.types.includes('Files')) return
      event.preventDefault()
      tile.classList.add('dragging')
    }
    tile.ondragleave = (event) => {
      if (!tile.contains(event.relatedTarget)) tile.classList.remove('dragging')
    }
    tile.ondrop = (event) => {
      tile.classList.remove('dragging')
      if (!event.dataTransfer.files.length) return
      event.preventDefault()
      event.stopPropagation()
      attach(event.dataTransfer.files)
    }
    list.onchange = (event) => {
      shots[event.target.closest('[data-shot]').dataset.shot].ready = event.target.checked
      dirty()
    }
    list.onclick = (event) => {
      const button = event.target.closest('button')
      if (!button) return
      const index = button.closest('[data-shot]').dataset.shot
      const shot = shots[index]
      if (button.matches('.shot-remove')) {
        if (shot.ref) remove.push({ id: shot.ref.id, version: shot.ref.version })
        else URL.revokeObjectURL(shot.src)
        shots[index] = null
        dirty()
        draw()
        if (shot.ref) toast('Save style to remove the screenshot. The file stays on disk.')
        return
      }
      const note = shot.inherited ? shot.text : tile.querySelector('textarea').value
      show(
        `<h2>${esc(shot.title)}</h2><p>${shot.inherited ? shot.inherited + ' style · ' : ''}${esc(fields[field])}</p>
        ${note ? '<p class="prose">' + esc(note) + '</p>' : ''}
        <div class="preview"><img src="${esc(shot.src)}" alt="${esc(shot.title)}"></div>`,
        true
      )
    }
    draw()
  }

  form.onsubmit = async (event) => {
    event.preventDefault()
    if (form.inert) return
    const style = Object.fromEntries([...new FormData(form)].filter(([, v]) => v.trim()))
    const prepare = []
    const payload = new FormData()
    let bytes = 0
    for (const shot of shots) {
      if (shot?.file) {
        bytes += shot.file.size
        payload.append((shot.ready ? 'ready.' : '') + shot.field, shot.file)
      } else if (shot?.ready) prepare.push({ id: shot.ref.id, version: shot.ref.version })
    }
    if (bytes > 62 * 1024 ** 2) return toast('Save fewer screenshots at once.')
    form.inert = true
    try {
      if (bytes || prepare.length || remove.length) {
        payload.append('profile', JSON.stringify({ style, expectedStyle: local.style, remove, prepare }))
        await api('style-profile' + (project ? '/' + project.id : ''), payload)
        if (form.isConnected) await render()
      } else if (project) await save({ style })
      else {
        await api('configure', { style, expectedStyle: data.style })
        if (form.isConnected) await render()
      }
      toast('Style saved')
    } finally {
      form.inert = false
    }
  }
  return () => {
    for (const shot of shots) if (shot?.file) URL.revokeObjectURL(shot.src)
  }
}
