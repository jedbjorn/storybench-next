import { allBeats } from './video-story.js'
import { movie } from './storage-deliverables.js'
import { htmlFolders } from './html-folder.js'

const disposableAsset = /\.(avif|gif|jpe?g|png|webp|srt|vtt|txt)$/i
const liveDeck = /^Drafts\/Slides\/[^/]+\/index\.html$/
const artifactFolder = (file) => file.path.split('/', 3).join('/')
const releasePackage = (file) =>
  file.mode === 'video' &&
  (file.sourceId || file.packaged) &&
  file.path.split('/').length === 4 &&
  movie.test(file.name)

function independentReleases(files) {
  const releases = files.filter((file) => file.kind === 'release' && file.mode && !file.missing)
  const packages = new Set(releases.filter(releasePackage).map(artifactFolder))
  return releases.filter(
    (file) => !file.retired && (releasePackage(file) || !packages.has(artifactFolder(file)))
  )
}

function activeDrafts(files) {
  const drafts = files.filter((file) => file.kind === 'draft' && file.mode && !file.missing)
  const decks = new Set(drafts.filter((file) => liveDeck.test(file.path)).map(artifactFolder))
  return drafts.filter(
    (file) => !file.retired && (liveDeck.test(file.path) || !decks.has(artifactFolder(file)))
  )
}

export function protectedFiles(project, globalProposal) {
  const ids = new Set([project.choice, project.coverId, project.coverFileId, project.cover?.id])
  for (const beat of allBeats(project)) for (const id of beat.assets) ids.add(id)
  for (const note of project.notes) {
    ids.add(note.fileId)
    if (note.fromFileId) ids.add(note.fromFileId)
  }
  for (const reference of project.references) ids.add(reference.fileId)
  for (const option of project.options) ids.add(option.fileId)
  for (const proposal of [project.proposal, globalProposal]) {
    for (const specimen of proposal?.specimens ?? []) {
      if (specimen.projectId === project.id) ids.add(specimen.fileId)
    }
  }
  for (const file of project.files) {
    for (const id of file.thumbnailIds || []) ids.add(id)
    for (const key of [
      'thumbnailId',
      'thumbnailSourceId',
      'captionId',
      'captionSourceId',
      'coverId',
      'posterId',
      'sourceId',
      'previousId',
      'titlesId',
      'descriptionId'
    ])
      ids.add(file[key])
  }
  return ids
}

export function cleanupBlock(project, release) {
  const releases = independentReleases(project.files)
  if (
    !releases.some((file) => file.id === release.id && file.mode === 'video' && movie.test(file.name))
  ) {
    return 'Choose a video release before scheduling cleanup.'
  }
  const unconsumed = releases.filter((file) => file.id !== release.id && !file.consumed)
  if (unconsumed.length) {
    return 'Cleanup is paused while other releases are still staged.'
  }
  const delivered = new Map()
  for (const file of releases) {
    const date = file.createdAt || ''
    if (!delivered.has(file.sourceId) || date > delivered.get(file.sourceId))
      delivered.set(file.sourceId, date)
  }
  if (
    activeDrafts(project.files).some(
      (file) => !delivered.has(file.id) || file.changedAt > delivered.get(file.id)
    )
  ) {
    return 'Cleanup is paused while active drafts have no consumed release.'
  }
  return ''
}

export function cleanupCandidates(project, release, globalProposal) {
  const blocked = cleanupBlock(project, release)
  if (blocked) return { files: [], blocked }
  const keep = protectedFiles(project, globalProposal)
  const htmlFolder = htmlFolders(project.files)
  const referencePaths = new Set(project.references.map((reference) => reference.path))
  const files = project.files.filter((file) => {
    const changed = file.changedAt > (file.managedAt ?? file.createdAt)
    if (
      file.managed !== true ||
      changed ||
      file.pinned ||
      file.missing ||
      keep.has(file.id) ||
      htmlFolder(file.path) ||
      referencePaths.has(file.path)
    )
      return false
    if (file.kind === 'work') return file.name !== 'source-masked.mp4' && file.path.startsWith('Work/')
    // Managed uploads can also be originals. Retain footage, editable artwork
    // and unrecognized file types in Assets, where project files may refer to them.
    return file.kind === 'asset' && file.path.startsWith('Assets/') && disposableAsset.test(file.name)
  })
  return { files, blocked: '' }
}
