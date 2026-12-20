import { z } from 'zod'
import { normalizeEditUrl } from './storage-data.js'
import { releaseInfo } from './storage-deliverables.js'
import { check } from './storage-files.js'

const spec = z.strictObject({
  fileId: z.string().min(1),
  design_id: z.string().regex(/^[A-Za-z0-9_-]+$/),
  headlines: z.array(z.string().trim().min(1).max(300)).length(3)
})
const normalize = (text) => text.normalize('NFKC').toLowerCase().replace(/\s+/gu, '')

// Read the saved board outside any draft transaction. The caller cannot supply
// a URL or mix previews from different boards.
export async function attachBoard(store, { projectId, parameters }, call, signal) {
  if (!parameters)
    return {
      description:
        'Attach a saved three-page Canva board to a staged video. Give the release fileId, design_id and the three exact editable headlines in page order. Keeps existing images and selections.',
      inputSchema: z.toJSONSchema(spec)
    }
  const { fileId, design_id, headlines } = spec.parse(parameters)
  const project = await store.get(projectId)
  const file = project.files.find((item) => item.id === fileId)
  check(releaseInfo(file)?.releaseState === 'staged' && file.mode === 'video', 'Choose a staged video.')
  const result = await call(
    {
      projectId,
      operation: 'read-design',
      parameters: {
        design_id,
        filter: {
          fields: ['design_metadata', 'design_content', 'page_metadata', 'thumbnails'],
          thumbnail_pages: [1, 2, 3]
        },
        user_intent: 'Verify the saved editable thumbnail board and attach its previews to Storybench.'
      }
    },
    signal
  )
  check(!result.isError && !result.error, 'Could not read the saved Canva board.')
  let board = result.structuredContent
  if (!board?.design_metadata) {
    try {
      board = JSON.parse(result.content.find((item) => item.type === 'text').text)
    } catch {
      throw Error('Canva did not return saved design metadata.')
    }
  }
  const meta = board?.design_metadata
  check(meta?.id === design_id && meta.page_count === 3, 'Expected the saved three-page Canva design.')
  const canvaUrl = normalizeEditUrl(meta.urls?.edit_url)
  check(
    !file.canvaUrl || file.canvaUrl === canvaUrl,
    'This release already links to another Canva design.'
  )
  const text = normalize(String(board.design_content ?? ''))
  check(
    headlines.every((line) => text.includes(normalize(line))),
    'The saved board is missing editable headline text. Check that the edits were saved.'
  )
  const ids = [...(file.thumbnailIds ?? [])]
  const previews = [1, 2, 3].map((page) => board.thumbnails?.find((item) => item.page === page)?.url)
  const patch = { canvaUrl }
  // Keep the edit link even when Canva cannot supply a preview. Retry only
  // missing images on the same board, never overwrite a creator's choice.
  signal.throwIfAborted()
  if (!file.canvaUrl) await store.updateRelease(projectId, fileId, patch, project.revision)
  const start = ids.length
  for (let i = start; i < 3; i++) {
    if (!previews[i]) break
    signal.throwIfAborted()
    const asset = await call(
      {
        projectId,
        operation: 'save-page',
        parameters: { url: previews[i], name: 'Canva-' + design_id + '-' + (i + 1) }
      },
      signal
    )
    ids.push(asset.id)
  }
  const latest = await store.get(projectId)
  const current = latest.files.find((item) => item.id === fileId)
  check(
    current?.canvaUrl === canvaUrl &&
      JSON.stringify(current.thumbnailIds ?? []) === JSON.stringify(file.thumbnailIds ?? []),
    'Release changed. Review the current thumbnails before retrying.'
  )
  signal.throwIfAborted()
  if (ids.length > start)
    await store.updateRelease(projectId, fileId, { thumbnailIds: ids }, latest.revision)
  return { fileId, canvaUrl, previewCount: ids.length, missingPreviews: 3 - ids.length }
}
