import { feedbackSummary } from './feedback.js'

const kinds = ['asset', 'source', 'draft', 'release', 'work']
const reviewMedia = /\.(avif|gif|jpe?g|png|svg|webp|pdf|mp4|m4v|webm|mov|ogv)$/i
const deckEntry = /^Drafts\/Slides\/[^/]+\/index\.html$/
const directory = (file) => file.path.slice(0, file.path.lastIndexOf('/'))
const deckDirectory = (file) => file.path.split('/', 3).join('/')
const activeDraft = (file) => file.kind === 'draft' && !file.retired && !file.missing
const packaged = (file) => file.sourceId || file.packaged

function artifactOwners(files) {
  const decks = new Map()
  const packages = new Map()
  for (const file of files) {
    if (file.missing) continue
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
  return { decks, packages }
}

export function summarizeLibraryProject(p) {
  const { id, name, folder, mode, template, revision, updatedAt } = p
  const { decks, packages } = artifactOwners(p.files)
  const byKind = Object.fromEntries(kinds.map((kind) => [kind, { bytes: 0, count: 0 }]))
  const activeIds = new Set()
  let bytes = 0
  let active = 0
  let staged = 0
  let consumed = 0
  let latest
  for (const file of p.files) {
    bytes += file.size
    byKind[file.kind].bytes += file.size
    byKind[file.kind].count++
    if (activeDraft(file)) {
      activeIds.add(file.id)
      const owner = decks.get(deckDirectory(file))
      if (file.mode && (!owner || owner === file)) {
        active++
        // Match Review's latest draft, including the last entry on a timestamp tie.
        if (file.mode === mode && (!latest || file.createdAt.localeCompare(latest.createdAt) >= 0))
          latest = file
      }
    }
    if (file.kind === 'release' && !file.missing && (packaged(file) || !packages.has(directory(file)))) {
      if (file.consumed) consumed++
      else staged++
    }
  }
  // An unsupported new draft should never show the previous version's artwork.
  const cover =
    latest && (reviewMedia.test(latest.name) || deckEntry.test(latest.path))
      ? { id: latest.id, name: latest.name }
      : null
  // Home counts notes awaiting creator verification, including addressed notes.
  const open = p.notes.filter((note) => !note.resolved && activeIds.has(note.fileId)).length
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
      bytes,
      byKind,
      beats: p.beats.length,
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

export function* indexFiles(p) {
  const { decks, packages } = artifactOwners(p.files)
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
