import { check } from './storage-files.js'
import { releaseInfo } from './storage-deliverables.js'

export { releaseInfo }

// Match the Release prompt. A linked Canva design can stand in for exports.
// Keep full publishing copy in project_context so large inventories stay small.
function summary(file) {
  const titleCount = file.titles?.length ?? 0
  const thumbnailCount = file.thumbnailIds?.length ?? 0
  const missing = []
  if (file.mode === 'video') {
    if (titleCount < 3) missing.push('titles')
    if (!file.description?.trim()) missing.push('description')
    if (thumbnailCount < 3 && !file.canvaUrl) missing.push('thumbnailIds')
  }
  return {
    fileId: file.id,
    path: file.path,
    mode: file.mode,
    ...releaseInfo(file),
    ...(file.title && { title: file.title }),
    tags: file.tags ?? [],
    missing,
    ...(file.mode === 'video' && {
      titleCount,
      thumbnailCount,
      hasCanva: !!file.canvaUrl,
      ...(file.thumbnailId && { thumbnailId: file.thumbnailId }),
      ...(file.captionId && { captionId: file.captionId })
    })
  }
}

export async function releaseList(store, productionId, { offset = 0, limit = 25, state = 'all' } = {}) {
  check(Number.isSafeInteger(offset) && offset >= 0, 'Choose a valid release offset')
  check(Number.isSafeInteger(limit) && limit >= 1 && limit <= 100, 'Choose a limit from 1 to 100')
  check(['staged', 'consumed', 'all'].includes(state), 'Choose a release state')
  const production = await store.get(productionId)
  check(!production.projectOnly, 'Choose a production')
  const items = []
  let total = 0
  for (const file of production.files) {
    const info = releaseInfo(file)
    if (!info || (state !== 'all' && state !== info.releaseState)) continue
    if (total++ >= offset && items.length < limit) items.push(summary(file))
  }
  const next = offset + items.length
  return {
    projectId: production.productionId ?? production.id,
    productionId: production.id,
    revision: production.revision,
    items,
    total,
    ...(next < total && { nextOffset: next })
  }
}

export async function editReleases(store, productionId, revision, items) {
  const { files, ...context } = await store.updateReleases(productionId, revision, items)
  return { ...context, updated: files.length, items: files.map(summary) }
}
