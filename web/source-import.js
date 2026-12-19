import { assetDefaults } from './assets.js'
import { esc, size } from './ui.js'

// The native dialog runs on this computer. Storybench then moves the chosen
// files, so the creator confirms that the originals leave their folders.
export async function importFromDisk(project, { api, promptForm, render, toast, assetState }) {
  toast('Choose files in the dialog on your desktop.')
  const { token, files } = await api('pick-source/' + project.id, {})
  if (!token || !files.length) return
  const total = files.reduce((sum, file) => sum + file.size, 0)
  promptForm(
    'Import from disk',
    `<p>Move ${files.length === 1 ? 'this file' : 'these ' + files.length + ' files'} (${size(total)}) into Source. <strong>The originals are moved out of their current location.</strong> Storybench keeps one copy.</p>
     <div class="filelist">${files.map((file) => `<div title="${esc(file.from)}">${esc(file.name)} · ${size(file.size)}</div>`).join('')}</div>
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
