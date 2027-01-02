import { assetDefaults } from './assets.js'
import { size } from './ui.js'

export function addHtmlFolder(project, { api, promptForm, render, toast, assetState }) {
  promptForm(
    'Add HTML folder',
    `<p>Choose a folder with an HTML page and its local files. Keep the page at the top of the folder so it can load scripts, styles and images inside.</p>
     <label>HTML folder<input type="file" name="files" webkitdirectory multiple required></label>
     <small>Hidden files are skipped. For large folders, copy the folder into Assets on disk. It will appear automatically.</small>
     <output></output>`,
    'Add folder',
    async (values, form) => {
      // File.name loses subdirectories. Keep the picker paths intact so
      // relative imports work even when two files share the same name.
      const upload = new FormData()
      let count = 0,
        bytes = 0,
        html = false
      for (const file of values.getAll('files')) {
        const path = file.webkitRelativePath
        if (!path?.includes('/')) throw Error('Choose a folder with an HTML page.')
        if (path.split('/').some((part) => part.startsWith('.'))) continue
        if (/\.html?$/i.test(path)) html = true
        count++
        bytes += file.size
        upload.append('files', file, path)
      }
      if (!html) throw Error('Choose a folder containing an .html or .htm file.')
      if (count > 2000 || bytes >= 128 * 1024 ** 2)
        throw Error('Copy this folder into Assets on disk. It will appear automatically.')
      const progress = form.querySelector('output')
      progress.textContent = 'Adding ' + count + (count === 1 ? ' file' : ' files') + ' · ' + size(bytes)
      try {
        const { folder } = await api('html-folder/' + project.id, upload)
        if (!form.isConnected) return
        Object.assign(assetState, assetDefaults(), { type: 'HTML' })
        await render()
        toast('Added ' + folder)
      } finally {
        progress.textContent = ''
      }
    }
  )
}
