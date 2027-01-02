import { assetDefaults } from './assets.js'

export async function importFromDisk(project, button, { api, render, toast, assetState }) {
  const destination = button.closest('.source-import').querySelector('input')
  const folder = destination.value.trim().replace(/^\/+|\/+$/g, '')
  const target = folder ? 'Source/' + folder : 'Source'
  button.disabled = destination.disabled = true
  toast('Choose files on the desktop to move them into ' + target + '.')
  try {
    const { files, skipped } = await api('pick-source/' + project.id, folder ? { folder } : {})
    if (!files.length) return toast('Import cancelled')
    const kept = files.filter((file) => !file.originalRemoved)
    const verb = kept.length ? 'Imported' : 'Moved'
    const report = [
      verb + ' ' + files.length + (files.length === 1 ? ' file' : ' files') + ' into ' + target
    ]
    if (kept.length) {
      const count = kept.length + (kept.length === 1 ? ' original kept' : ' originals kept')
      report.push(count + ' · ' + kept[0].name + (kept.length > 1 ? ', …' : ''))
    }
    if (skipped.length) {
      const first = skipped[0]
      const name = first.from.split(/[\\/]/).pop()
      report.push(skipped.length + ' skipped · ' + name + ' (' + first.reason + ')')
    }
    // The transfer is complete even if the next state request stalls or fails.
    const receipt = report.join(' · ')
    toast(receipt)
    if (button.isConnected) {
      Object.assign(assetState, assetDefaults(), { kind: 'source', importFolder: '' })
      await render().catch((error) => toast(receipt + ' · Could not refresh Assets · ' + error.message))
    }
  } catch (error) {
    toast(error.message)
  } finally {
    button.disabled = destination.disabled = false
  }
}
