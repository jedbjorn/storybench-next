import yazl from 'yazl'

// The deck download and a published deck share one archive format: every
// registered file in the folder, stored unmodified at its relative path.
// The original index.html is used, never the review bridge injected by the host.
export function deckArchive(entries) {
  const zip = new yazl.ZipFile()
  zip.on('error', (error) => zip.outputStream.destroy(error))
  for (const { file, name } of entries) zip.addFile(file, name, { compress: false })
  zip.end()
  return zip.outputStream
}
