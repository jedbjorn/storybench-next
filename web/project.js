import { esc, icon } from './ui.js'
import { mountAssets } from './views.js'
import { assetDefaults, isHtmlAsset } from './assets.js'

export async function mountBrief(
  view,
  { project, api, promptForm, render, toast, initialBrief },
  inline = false
) {
  const url = 'project-brief/' + project.id
  if (!initialBrief) view.innerHTML = '<p role="status">Opening the project brief…</p>'
  const loading = view.firstChild
  try {
    const { brief } = initialBrief ?? (await api(url))
    if (!view.isConnected || loading !== view.firstChild) return
    const hasText = !!brief.trim()
    view.innerHTML = inline
      ? `<div class="bar"><h3>${icon('folder', 18)} Project brief</h3>
        <button type="button" class="icon-btn" data-brief aria-label="Edit project brief" title="Edit project brief">${icon('pencil', 16)}</button></div>
        <small>Shared by all productions in ${esc(project.name)}</small>
        ${
          hasText
            ? `<div class="prose">${esc(brief.replace(/^#{1,6} /gm, ''))}</div>
              <a class="textlink" href="#p/${project.id}/brief">Open full brief ${icon('arrow-up-right', 14)}</a>`
            : '<button type="button" class="bare" data-brief>Write project brief</button>'
        }`
      : `<header class="bar"><h1>Project brief</h1>
      <button class="btn primary" data-brief>${icon('pencil', 16)} ${hasText ? 'Edit' : 'Write'} project brief</button></header>
      <p>Your agent reads this at the start of every request across all videos and decks in this project.</p>
      <div class="columns"><article class="panel project-document">
        <h4>PROJECT.md</h4>
        ${
          hasText
            ? '<div class="prose">' +
              esc(brief).replace(/^#{1,6} (.+)$/gm, '<strong>$1</strong>') +
              '</div>'
            : '<h2>What ties this work together?</h2><p>Describe your audience, what you make and how it should feel. A few sentences are enough to get started.</p><blockquote>We teach curious developers how to run local AI models. Show the experiment first, explain the trade-offs and leave viewers with something they can try.</blockquote>'
        }
      </article>
      <div class="stack"><article class="panel"><h3>How the agent learns</h3>
        <p>You control this brief. Your agent saves preferences separately as you work. You can edit or retire them at any time.</p>
        <a class="textlink" href="#p/${project.id}/direction/decisions">Review project memory ${icon('arrow-right', 14)}</a></article>
        <article class="panel"><h3>For just one production</h3>
        <p>Use Production notes in Story for a specific video or deck. Its beats and chat stay with that production.</p></article>
      </div></div>`
    for (const button of view.querySelectorAll('[data-brief]'))
      button.onclick = () =>
        promptForm(
          'Project brief',
          `<label>Creative direction for this project<textarea name="brief" autofocus maxlength="16000" rows="14" placeholder="Who are you making this for? What should every production have in common?">${esc(brief)}</textarea></label>
       <small>Saved to PROJECT.md for all productions in ${esc(project.name)}. You can use plain text or Markdown.</small>`,
          'Save project brief',
          async (values) => {
            await api(url, { brief: values.get('brief'), previous: brief })
            await render()
            toast('Project brief saved')
          },
          true
        )
  } catch (error) {
    if (!view.isConnected || loading !== view.firstChild) return
    view.innerHTML =
      '<p class="warning">' +
      esc(error.message) +
      ' <button class="textlink" data-do="refresh">Retry</button></p>'
  }
}

export function mountProject(view, options) {
  const { project, page, api, render, toast, promptForm, media, poster, to } = options
  if (page === 'brief') {
    void mountBrief(view, options)
    return
  }
  const productions = (project.production?.outputs || []).filter(
    (p) => !p.archived && !p.retired && p.id !== project.id
  )
  const destination = productions.find((p) => p.id === to)
  const choices = () =>
    productions
      .map(
        (p) =>
          `<option value="${esc(p.id)}" ${destination === p ? 'selected' : ''}>${p.mode === 'video' ? 'Video' : 'Deck'} · ${esc(p.name)}</option>`
      )
      .join('')
  const picker = document.querySelector('#modal[open] select[data-shared-file]')
  if (picker) {
    const selected = picker.value
    // Keep an open dialog on the chosen production across renames and reordering.
    // Removing that production must never silently redirect the copy to another.
    picker.innerHTML = choices()
    picker.value = selected
    if (!productions.length) {
      picker.closest('dialog').close()
      toast('Create a production in this project first.')
    } else if (selected && !picker.value) toast('That production is no longer available.')
  }
  const state = options.assetState
  if (state.target !== options.targetId) {
    const file = options.targetId && project.files.find((f) => f.id === options.targetId)
    Object.assign(state, assetDefaults(), { target: options.targetId, query: file?.path || '' })
    if (options.targetId && !file) toast('That shared file is no longer available.')
  }
  mountAssets(view, project, state, new Set(), media, poster)
  if (destination) {
    const link = document.createElement('a')
    link.href = '#p/' + destination.id + '/assets'
    link.className = 'textlink'
    link.textContent = '← Back to ' + destination.name
    view.prepend(link)
  }
  function upload(files) {
    promptForm(
      'Add shared assets',
      `<p>Files are copied into this project. You can then use them in any of its productions.</p>
       ${files ? '<div class="filelist">' + files.map((f) => '<div>' + esc(f.name) + '</div>').join('') + '</div>' : '<label>Choose files<input type="file" name="files" multiple required></label>'}<output></output>`,
      'Add to project',
      async (values, form) => {
        const batch = files || values.getAll('files')
        let count = 0
        for (const file of batch) {
          if (!file.name) throw Error('Choose a file')
          form.querySelector('output').textContent =
            'Adding ' + ++count + ' of ' + batch.length + ' · ' + file.name
          await api(
            'add/' + project.id + '?' + new URLSearchParams({ kind: 'asset', name: file.name }),
            file
          )
        }
        Object.assign(state, assetDefaults())
        await render()
        toast('Shared assets added')
      }
    )
  }
  view.onclick = (event) => {
    if (event.target.closest('[data-shared-upload]')) return upload()
    const fileId = event.target.closest('[data-use-shared]')?.dataset.useShared
    if (!fileId) return
    if (!productions.length) return toast('Create a production in this project first.')
    const file = project.files.find((f) => f.id === fileId)
    const folder = isHtmlAsset(file) && /^(Assets|Source)\/[^/]+\//.test(file.path)
    const source = folder
      ? 'the folder <b>' + esc(file.path.slice(0, file.path.lastIndexOf('/'))) + '</b> and all its files'
      : '<b>' + esc(file.name) + '</b>'
    promptForm(
      'Use shared asset',
      `<p>Copy ${source} into Assets. Edits to the copy stay in that production.</p>
       <label>Production<select name="production" data-shared-file="${esc(file.id)}" required>${choices()}</select></label>`,
      'Copy to production',
      async (values, form) => {
        const id = values.get('production')
        await api('copy-asset/' + id, { fileId })
        if (!view.isConnected || !form.closest('dialog[open]')) return
        location.hash = 'p/' + id + '/assets'
        toast('Copied to production assets')
      }
    )
  }
  return (files) =>
    files.length ? upload(files) : toast('Drop files here or add links in Style & memory → References.')
}
