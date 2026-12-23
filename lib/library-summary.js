import { feedbackSummary } from './feedback.js'
import { scopeStats, matchesStages } from '../web/library-browse.js'

const kinds = ['asset', 'source', 'draft', 'release', 'work']
const reviewMedia = /\.(avif|gif|jpe?g|png|svg|webp|pdf|mp4|m4v|webm|mov|ogv)$/i
// Include clips imported from disk even when the browser cannot play them.
const videoMedia = /\.(mp4|mov|webm|m4v|mkv|avi|mpg|mpeg|m2ts|mts|ogv|wmv|flv|mxf|3gp)$/i
const deckEntry = /^Drafts\/Slides\/[^/]+\/index\.html$/
const directory = (file) => file.path.slice(0, file.path.lastIndexOf('/'))
const deckDirectory = (file) => file.path.split('/', 3).join('/')
const activeDraft = (file) => file.kind === 'draft' && !file.retired && !file.missing
const packaged = (file) => file.sourceId || file.packaged

function artifactOwners(files) {
  const decks = new Map()
  const packages = new Map()
  const shortSources = new Set()
  const shortDrafts = new Set()
  for (const file of files) {
    if (file.missing) continue
    if (file.mode === 'video' && file.format === 'short') {
      if (file.kind === 'draft') shortDrafts.add(file.id)
      if (file.kind === 'release' && !file.retired && file.sourceId) shortSources.add(file.sourceId)
    }
    if (file.kind === 'draft' && file.mode === 'slides' && deckEntry.test(file.path)) {
      decks.set(directory(file), file)
    }
    if (
      file.kind === 'release' &&
      file.mode === 'video' &&
      packaged(file) &&
      file.path.split('/').length === 4
    ) {
      packages.set(directory(file), file)
    }
  }
  // Classifying a staged release also identifies its unclassified draft.
  // A deliberate long/short distinction on two linked files still wins.
  function category(file) {
    if (file.mode === 'slides') {
      if (
        deckEntry.test(file.path) ||
        reviewMedia.test(file.name) ||
        /\.(zip|pptx?|key|odp)$/i.test(file.name)
      )
        return 'decks'
    } else if (file.mode === 'video' && videoMedia.test(file.name)) {
      const linked = shortSources.has(file.id) || shortDrafts.has(file.sourceId)
      return file.format === 'short' || (!file.format && linked) ? 'shorts' : 'videos'
    }
  }
  return { decks, packages, category }
}

// Finished work, one entry per release. Companion files are not deliverables.
// Missing files stay listed because a consumed release still counts.
export function* releaseDeliverables(p) {
  if (p.projectOnly) return
  const { packages, category } = artifactOwners(p.files)
  for (const file of p.files) {
    if (file.kind !== 'release' || (!packaged(file) && packages.has(directory(file)))) continue
    if (file.mode === 'slides' && !/\.(zip|pdf|pptx?|key|odp|html)$/i.test(file.name)) continue
    const type = { videos: 'video', shorts: 'short', decks: 'deck' }[category(file)]
    if (type) yield { file, type }
  }
}

export function summarizeLibraryProject(p) {
  const { id, name, folder, mode, template, revision, updatedAt } = p
  const { decks, packages, category } = artifactOwners(p.files)
  const browse = {}
  const drafts = new Map()
  const lastDraft = {}
  const lastConsumed = {}
  function group(key) {
    return (browse[key] ??= {
      active: 0,
      review: 0,
      staged: 0,
      consumed: 0,
      open: 0,
      updatedAt: '',
      pending: true
    })
  }
  function record(file) {
    const key = category(file)
    if (!key || p.projectOnly) return
    const item = group(key)
    const time = file.changedAt || file.createdAt
    if (time > item.updatedAt) item.updatedAt = time
    if (file.kind === 'draft') {
      item.active++
      drafts.set(file.id, item)
      if (!lastDraft[key] || time > lastDraft[key]) lastDraft[key] = time
    } else if (file.consumed) {
      item.consumed++
      const used = file.consumedAt || file.createdAt
      // Usage can be a calendar day. A draft from that day isn't newer.
      const until = used.length === 10 ? used + 'T23:59:59.999Z' : used
      if (!lastConsumed[key] || until > lastConsumed[key]) lastConsumed[key] = until
      if (used > item.updatedAt) item.updatedAt = new Date(used).toISOString()
    } else item.staged++
  }
  const byKind = Object.fromEntries(kinds.map((kind) => [kind, { bytes: 0, count: 0 }]))
  const activeIds = new Set()
  const releasedAt = new Map()
  let bytes = 0
  let active = 0
  let staged = 0
  let consumed = 0
  let latest, latestStaged
  for (const file of p.files) {
    bytes += file.size
    byKind[file.kind].bytes += file.size
    byKind[file.kind].count++
    if (activeDraft(file)) {
      activeIds.add(file.id)
      const owner = decks.get(deckDirectory(file))
      if (file.mode && (!owner || owner === file)) {
        active++
        record(file)
        // Match Review's latest draft, including the last entry on a timestamp tie.
        if (file.mode === mode && (!latest || file.createdAt.localeCompare(latest.createdAt) >= 0))
          latest = file
      }
    }
    if (
      file.kind === 'release' &&
      !file.retired &&
      !file.missing &&
      (packaged(file) || !packages.has(directory(file)))
    ) {
      record(file)
      if (file.sourceId && !(releasedAt.get(file.sourceId) > file.createdAt))
        releasedAt.set(file.sourceId, file.createdAt)
      if (file.consumed) consumed++
      else staged++
      // Staging a video retires its review draft. Keep the staged cut as cover.
      if (
        file.mode === mode &&
        packaged(file) &&
        reviewMedia.test(file.name) &&
        (!latestStaged || file.createdAt.localeCompare(latestStaged.createdAt) >= 0)
      )
        latestStaged = file
    }
  }
  // An unsupported new draft should never show the previous version's artwork.
  const shown = latest ?? latestStaged
  const cover =
    shown && (reviewMedia.test(shown.name) || deckEntry.test(shown.path))
      ? { id: shown.id, name: shown.name }
      : null
  // Home counts notes awaiting creator verification, including addressed notes.
  let open = 0
  const noted = new Set()
  for (const note of p.notes) {
    if (note.resolved || !activeIds.has(note.fileId)) continue
    open++
    const item = drafts.get(note.fileId)
    if (!item) continue
    item.open++
    noted.add(note.fileId)
    if (note.createdAt > item.updatedAt) item.updatedAt = note.createdAt
  }
  // A released deck keeps its draft active. It is back in review only after
  // a later edit or while it has open notes.
  for (const file of p.files) {
    const item = drafts.get(file.id)
    const released = releasedAt.get(file.id)
    if (item && (!released || noted.has(file.id) || (file.changedAt || file.createdAt) > released))
      item.review++
  }
  if (!p.projectOnly && !Object.keys(browse).length)
    group(mode === 'slides' ? 'decks' : 'videos').updatedAt = updatedAt
  for (const [key, item] of Object.entries(browse)) {
    item.pending = !!item.staged || !item.consumed || !!item.open || lastDraft[key] > lastConsumed[key]
    // Releases added outside Storybench have no link to their draft.
    if (!item.pending) item.review = 0
  }
  return {
    id,
    name,
    folder,
    mode,
    template,
    revision,
    updatedAt,
    ...(p.retired && { retired: true, retirementDueAt: p.retirementDueAt }),
    ...(p.projectOnly && { projectOnly: true }),
    ...(p.fixedMode && { fixedMode: true }),
    ...(p.archived !== undefined && { archived: p.archived }),
    ...(p.sourceId && { sourceId: p.sourceId }),
    ...(p.productionId && { productionId: p.productionId }),
    ...(p.outputIds && { outputIds: p.outputIds, productionName: p.productionName }),
    ...(p.proposal && { proposal: { stale: !!p.proposal.stale } }),
    stats: {
      browse,
      bytes,
      byKind,
      beats: p.beats.length + (p.shortBeats?.length ?? 0),
      files: p.files.length,
      active,
      open,
      staged,
      consumed,
      options: p.options.length,
      choice: p.choice,
      references: p.references.length,
      feedback: feedbackSummary(p),
      ...(cover && { cover })
    }
  }
}

export function matchesScope(project, scope, status) {
  if (!scope) return true
  if (project.projectOnly || project.archived) return false
  const { browse } = project.stats || summarizeLibraryProject(project).stats
  const item = scopeStats(browse, scope)
  return !!item && matchesStages(item, status)
}

export function searchCategories(scope) {
  if (!scope) return null
  return scope === 'productions' ? ['assets', 'videos', 'shorts', 'decks'] : ['assets', scope]
}

export function* indexFiles(p) {
  const { decks, packages, category } = artifactOwners(p.files)
  const notesByFile = new Map()
  for (const note of p.notes) {
    if (note.resolved || note.addressed) continue
    if (!notesByFile.has(note.fileId)) notesByFile.set(note.fileId, [])
    notesByFile.get(note.fileId).push(note.text)
  }
  for (const file of p.files) {
    const { id, name, path, title = '', kind, mode } = file
    let target = file
    let view = 'assets'
    if (mode && !file.missing) {
      if (kind === 'release') {
        target = (!packaged(file) && packages.get(directory(file))) || file
        view = 'release'
      } else if (kind === 'draft') {
        const deck = decks.get(deckDirectory(file))
        if (deck) {
          target = deck
          view = 'review'
        } else if (reviewMedia.test(name)) view = 'review'
      }
    }
    const notes = activeDraft(file) && !target.retired ? notesByFile.get(id) || [] : []
    yield {
      id,
      name,
      path,
      title,
      category: file.missing || target.retired ? null : mode ? (category(target) ?? null) : 'assets',
      kind,
      mode,
      view,
      targetId: target.id,
      consumed: !!target.consumed,
      retired: !!target.retired,
      open: notes.length,
      search: [path, title, ...(file.tags || []), file.description, ...(file.titles || []), ...notes]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
    }
  }
}
