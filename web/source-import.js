import { assetDefaults } from './assets.js'
import { esc, size } from './ui.js'

// The native dialog runs on this computer. Storybench then moves the chosen
// files, so the creator confirms that the originals leave their folders.
export async function importFromDisk(project, { api, promptForm, render, toast, assetState }) {
  toast('Choose files in the dialog on your desktop.')
  const { token, files, skipped = [] } = await api('pick-source/' + project.id, {})
  if (!token || !files.length) return
  const total = files.reduce((sum, file) => sum + file.size, 0)
  promptForm(
    'Import from disk',
    `<p>Move ${files.length === 1 ? 'this file' : 'these ' + files.length + ' files'} (${size(total)}) into Source. <strong>The originals are moved out of their current location.</strong> Storybench keeps one copy.</p>
     <div class="filelist">${files.map((file) => `<div title="${esc(file.from)}">${esc(file.name)} · ${size(file.size)}</div>`).join('')}</div>
     ${skipped.length ? `<small>${skipped.length} skipped: ${skipped.map((row) => esc(row.from) + ' (' + esc(row.reason) + ')').join(', ')}</small>` : ''}
     <label>Folder in Source <small>(optional)</small><input name="folder" placeholder="recordings" maxlength="200"></label>
     <output></output>`,
    'Move into Source',
    async (values, form) => {
      const progress = form.querySelector('output')
      progress.textContent = 'Moving ' + files.length + (files.length === 1 ? ' file' : ' files') + '…'
      try {
        const folder = values
          .get('folder')
          .trim()
          .replace(/^\/+|\/+$/g, '')
        const result = await api('import-source/' + project.id, { token, ...(folder && { folder }) })
        if (!form.isConnected) return
        Object.assign(assetState, assetDefaults(), { kind: 'source' })
        await render()
        const kept = result.files.filter((file) => !file.originalRemoved)
        toast(
          'Moved ' +
            result.files.length +
            (result.files.length === 1 ? ' file' : ' files') +
            ' into Source' +
            (kept.length
              ? ' · ' +
                kept.length +
                ' original' +
                (kept.length === 1 ? '' : 's') +
                ' could not be removed'
              : '')
        )
      } finally {
        progress.textContent = ''
      }
    }
  )
}

// Agents can only ask to import. The creator sees each request where files
// live and decides there.
export async function importRequests(view, project, { api, render, toast }) {
  const bar = view.querySelector('.bar')
  let requests
  try {
    requests = await api('import-requests/' + project.id)
  } catch {
    return
  }
  // A later render replaced this view while the list loaded.
  if (!requests.length || !bar?.isConnected) return
  const panel = document.createElement('section')
  panel.className = 'panel import-requests'
  panel.innerHTML = requests
    .map(
      (request) => `<article data-request="${esc(request.id)}">
      <header><h3>An agent asks to import ${request.files.length === 1 ? '1 file' : request.files.length + ' files'} · ${size(request.bytes)}</h3>
      <p class="import-paths">From ${request.paths.map((item) => '<code>' + esc(item) + '</code>').join(', ')}</p></header>
      <p>Approving moves ${request.files.length === 1 ? 'it' : 'them'} into Source${request.folder ? '/' + esc(request.folder) : ''}. <strong>The originals are moved out of their current location.</strong></p>
      <details><summary>Files</summary><div class="filelist">${request.files.map((file) => `<div title="${esc(file.from)}">${esc(file.from)} · ${size(file.size)}</div>`).join('')}</div>${request.skipped.length ? `<small>${request.skipped.length} skipped: ${request.skipped.map((row) => esc(row.from) + ' (' + esc(row.reason) + ')').join(', ')}</small>` : ''}</details>
      <div class="actions"><button class="btn" data-dismiss>Dismiss</button><button class="btn primary" data-approve>Approve and move</button></div>
    </article>`
    )
    .join('')
  bar.after(panel)
  panel.onclick = async (event) => {
    const button = event.target.closest('[data-approve], [data-dismiss]')
    if (!button) return
    const approve = button.hasAttribute('data-approve')
    const requestId = button.closest('[data-request]').dataset.request
    for (const other of panel.querySelectorAll('button')) other.disabled = true
    try {
      const result = await api('import-request/' + project.id, { requestId, approve })
      await render()
      toast(
        approve
          ? 'Moved ' +
              result.files.length +
              (result.files.length === 1 ? ' file' : ' files') +
              ' into Source'
          : 'Import request dismissed'
      )
    } catch (error) {
      toast(error.message)
      await render()
    }
  }
}
