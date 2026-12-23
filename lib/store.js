import fs from 'node:fs'
import { deckArchive } from './deck-archive.js'
import { deckFiles, verifyDeck } from './deck-host.js'
import { htmlFolders, htmlUpload, stageHtmlFolder } from './html-folder.js'
import { allBeats } from './video-story.js'
import { decideArc } from './arc-store.js'
import { browserArcs } from './arc-flow.js'
import { projectBrief, validateProjectBrief } from './project-brief.js'
import { projectMembers, retiredIds, retirementPlan } from './project-retirement.js'
import { clearCaches } from './pipeline-cleanup.js'
import { inspectStorage, shareBlocks } from './project-storage.js'
import {
  checkApproved,
  listRequests,
  planImport,
  removeEmptyFolders,
  removeOriginal,
  saveRequest,
  stageImport,
  takeRequest
} from './source-import.js'
import { LibraryIndex } from './library-index.js'
import {
  summarizeLibraryProject,
  indexFiles,
  matchesScope,
  searchCategories
} from './library-summary.js'
import { stages } from '../web/library-browse.js'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { cleanupBlock, cleanupCandidates } from './release-cleanup.js'
import { pipeline } from 'node:stream/promises'
import { isDeepStrictEqual } from 'node:util'
import {
  check,
  checkedPath,
  directory,
  fileName,
  fingerprint,
  folderName,
  locked,
  readJSON,
  relativePath,
  uniqueNames,
  walk,
  writeJSON
} from './storage-files.js'
import {
  mode,
  newProject,
  object,
  patchProject,
  policy,
  string,
  style,
  summarize
} from './storage-data.js'
import {
  editRelease,
  editDeliverable,
  movie,
  prepareRelease,
  unlinkMissing,
  validateDeliverables
} from './storage-deliverables.js'

import {
  addReference,
  changeReference,
  decideProposal,
  makeProposal,
  publicStyleData,
  referenceFields,
  referenceFolder,
  referencePath,
  refreshReferences,
  readScreenshot,
  screenshotType,
  uploadFolder,
  validateStyleData
} from './storage-style.js'

const directories = {
  source: 'Source',
  asset: 'Assets',
  draft: 'Drafts',
  release: 'Release',
  work: 'Work'
}
const modes = { video: 'Video', slides: 'Slides' }
const sharedKind = (kind) => kind === 'asset' || kind === 'source'
const manifest = '.storybench.json'
const format = 1
const gracePeriod = 72 * 3600000

function destination(kind, medium) {
  check(Object.hasOwn(directories, kind), 'Unknown file kind')
  if (kind === 'draft' || kind === 'release') {
    return directories[kind] + '/' + modes[mode(medium)]
  }
  return directories[kind]
}

// The video pipeline keeps editable data and transcripts near its derivatives.
// Only these documented, regenerable filenames in this exact layout qualify.
const intermediate =
  /^(?:audio\.wav|short\.wav|(?:cut|source-joined|source-masked)\.mp4|sheet(?:-cut|-short)?\.jpg|still-\d+\.jpg)$/
function pipelineWork(relative) {
  const parts = relativePath(relative).split('/')
  const [base, pipeline, , content, episode, work, name] = parts
  return (
    parts.length === 7 &&
    base === 'Pipeline' &&
    pipeline === 'Video' &&
    content === 'content' &&
    /^\d{4}-(0[1-9]|1[0-2])-.+$/.test(episode) &&
    work === 'work' &&
    intermediate.test(name)
  )
}

function classify(relative, project, managed = false) {
  if (managed && pipelineWork(relative)) return { kind: 'work', mode: null }
  const [base, sub] = relative.split('/')
  const kind = Object.keys(directories).find((key) => directories[key] === base) ?? 'asset'
  const medium = ['draft', 'release'].includes(kind)
    ? Object.keys(modes).find((key) => modes[key] === sub)
    : null
  // Keep manually dropped files visible without opening another review or
  // release format in a production, or introducing one on a project.
  if (
    (kind === 'draft' || kind === 'release') &&
    (project?.projectOnly || (project?.fixedMode && medium !== project.mode))
  )
    return { kind: 'asset', mode: null }
  return { kind, mode: medium ?? null }
}

function fileRecord(project, relative, info, managed, at) {
  const type = classify(relative, project)
  return {
    id: randomUUID(),
    path: relative,
    name: path.posix.basename(relative),
    ...type,
    ...(type.kind === 'draft' && type.mode ? { retired: false } : {}),
    size: Number(info.size),
    pinned: false,
    managed,
    createdAt: at,
    stamp: fingerprint(info)
  }
}

function publicFile({ stamp, ...file }) {
  if (file.assetCleanup) {
    const { scheduledAt, dueAt, items } = file.assetCleanup
    file.assetCleanup = { scheduledAt, dueAt, items: items.map(({ id }) => ({ id })) }
  }
  return file
}
function publicProject(
  root,
  { history, files, format, briefStamp, production, projectStyle, disconnected, retirement, ...project }
) {
  const inherited = project.proposal ? inheritedStyle(root, project) : undefined
  return {
    ...project,
    ...(retirement && { retirementDueAt: retirement.dueAt }),
    files: files.map(publicFile),
    ...publicStyleData({ ...project, files }, inherited)
  }
}

function selectedProject(root, project) {
  const result = publicProject(root, project)
  if (project.productionId) {
    try {
      const primary = primaryFor(root, project)
      if (primary.retired) result.retired = true
      result.productionName = primary.productionName
      if (primary.projectOnly) result.projectStyle = primary.style
    } catch (error) {
      // Local work stays available while a project folder is missing.
      if (![404, 409].includes(error.status)) throw error
      result.disconnected = true
    }
  }
  return result
}

function commit(root, project, actor, summary, retiring) {
  // Reopening work in this production revokes the old deadline. A later
  // consumption always gets its own fresh preview and full grace period.
  for (const file of project.files) {
    if (file.assetCleanup && cleanupBlock(project, file)) {
      delete file.assetCleanup
      summary += ' · cancelled cleanup for ' + file.name
    }
  }
  project.revision++
  project.updatedAt = new Date().toISOString()
  project.history.push({ revision: project.revision, actor, summary, at: project.updatedAt })
  if (retiring) {
    const dueAt = new Date(Date.now() + gracePeriod).toISOString()
    const { signature } = retirementPlan(root, retiring, cleanupKey(root, true), dueAt)
    project.retirement = { dueAt, signature }
  } else delete project.retirement
  writeJSON(path.join(root, project.folder, manifest), project)
}

// A discovery never authorizes deletion. Any external edit also cancels
// earlier authority. Offline changes appear as one event on the next read.
function reconcile(root, project, observe) {
  const seen = new Map()
  for (const { relative, info } of walk(path.join(root, project.folder), '', observe))
    seen.set(relative, info)
  // The shared brief is edited as text with its own conflict check. Never
  // offer it as a beat attachment, a download or a cleanup candidate.
  let briefChanged = false
  if (project.projectOnly) {
    const info = seen.get('PROJECT.md')
    seen.delete('PROJECT.md')
    const stamp = info && fingerprint(info)
    briefChanged = stamp !== project.briefStamp
    project.briefStamp = stamp
  }
  const before = project.files.length
  const at = new Date().toISOString()
  // The animation, fonts, media and stylesheet are part of the reviewed
  // version, even when index.html itself hasn't changed.
  const changedFolders = new Set()
  function trackDeck(relative) {
    const dir = relative.match(/^Drafts\/Slides\/[^/]+\//)?.[0]
    if (dir) changedFolders.add(dir)
  }
  let edited = 0
  let cleared = ''
  project.files = project.files.filter((file) => {
    const info = seen.get(file.path)
    const stamp = info && fingerprint(info)
    if (stamp !== file.stamp && project.choice === file.id) {
      project.choice = null
      cleared = ' · cleared graphic choice · ' + file.name
    }
    if (!info || stamp !== file.stamp) trackDeck(file.path)
    if (!info) return false
    seen.delete(file.path)
    if (stamp !== file.stamp) {
      delete file.assetCleanup
      Object.assign(file, classify(file.path, project), {
        stamp,
        size: Number(info.size),
        managed: false,
        changedAt: at
      })
      edited++
    }
    return true
  })
  const removed = before - project.files.length
  if (removed) {
    const rows = new Set(project.files.map((file) => file.id))
    for (const file of project.files) unlinkMissing(file, rows)
    project.options = project.options.filter((option) => rows.has(option.fileId))
    for (const beat of allBeats(project)) beat.assets = beat.assets.filter((id) => rows.has(id))
  }
  for (const [relative, info] of seen) project.files.push(fileRecord(project, relative, info, false, at))
  for (const relative of seen.keys()) trackDeck(relative)
  if (changedFolders.size) {
    for (const file of project.files) {
      if (
        file.name === 'index.html' &&
        file.createdAt !== at &&
        changedFolders.has(file.path.slice(0, -file.name.length))
      )
        file.changedAt = at
    }
  }
  const referenceChanges = refreshReferences(root, project)
  if (seen.size || removed || edited || referenceChanges || briefChanged) {
    commit(
      root,
      project,
      'system',
      'On disk · ' +
        seen.size +
        ' added, ' +
        edited +
        ' changed, ' +
        removed +
        ' missing' +
        cleared +
        (briefChanged ? ' · Project brief changed' : '')
    )
  }
  return project
}

function lookupFile(project, fileId) {
  const file = project.files.find((f) => f.id === fileId)
  check(file, 'File not found', 404)
  return file
}

function createFolder(root, name, project) {
  for (const folder of uniqueNames(folderName(name), [referenceFolder, ...fs.readdirSync(root)])) {
    const dir = path.join(root, folder)
    try {
      fs.mkdirSync(dir)
    } catch (error) {
      if (error.code === 'EEXIST') continue
      throw error
    }
    for (const kind of Object.keys(directories)) {
      if (project?.projectOnly && !sharedKind(kind)) continue
      const sub = directory(dir, directories[kind])
      if (kind === 'draft' || kind === 'release') {
        if (project?.fixedMode) directory(sub, modes[project.mode])
        else for (const medium of Object.values(modes)) directory(sub, medium)
      }
    }
    return folder
  }
}

function validID(id) {
  return typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id)
}

function timestamp(value) {
  return (
    typeof value === 'string' &&
    Number.isFinite(Date.parse(value)) &&
    value === new Date(value).toISOString()
  )
}

// A manually edited manifest cannot supply arbitrary identifiers, media paths,
// classifications or unvalidated view state. Quarantine it before reconciliation.
function validateManifest(project) {
  check(
    project?.format === format &&
      validID(project.id) &&
      timestamp(project.updatedAt) &&
      Number.isSafeInteger(project.revision) &&
      project.revision >= 1 &&
      ['files', 'beats', 'notes', 'history'].every((key) => Array.isArray(project[key])),
    'Unsupported Storybench manifest'
  )
  check(
    project.history.length === project.revision &&
      project.history.every(
        (event, index) =>
          event?.revision === index + 1 &&
          timestamp(event.at) &&
          ['user', 'agent', 'system'].includes(event.actor) &&
          typeof event.summary === 'string'
      ),
    'Invalid production history'
  )
  check(
    new Set(project.files.map((file) => file?.id)).size === project.files.length &&
      new Set(project.files.map((file) => file?.path)).size === project.files.length,
    'Duplicate file entry'
  )
  for (const file of project.files) {
    const expected = classify(relativePath(file?.path), project, file.managed)
    if (Object.hasOwn(file, 'assetCleanup')) {
      const plan = file.assetCleanup
      check(
        file.kind === 'release' &&
          file.consumed === true &&
          file.mode === 'video' &&
          movie.test(file.name) &&
          timestamp(plan?.scheduledAt) &&
          timestamp(plan.dueAt) &&
          Date.parse(plan.dueAt) - Date.parse(plan.scheduledAt) === gracePeriod &&
          typeof plan.signature === 'string' &&
          Array.isArray(plan.items) &&
          plan.items.length &&
          plan.items.every((item) => validID(item?.id) && typeof item.stamp === 'string'),
        'Invalid release cleanup schedule'
      )
    }
    check(
      validID(file.id) &&
        file.kind === expected.kind &&
        file.mode === expected.mode &&
        file.name === path.posix.basename(file.path) &&
        Number.isSafeInteger(file.size) &&
        file.size >= 0 &&
        typeof file.pinned === 'boolean' &&
        typeof file.managed === 'boolean' &&
        typeof file.stamp === 'string' &&
        timestamp(file.createdAt) &&
        (file.managedAt === undefined || timestamp(file.managedAt)) &&
        (file.changedAt === undefined || timestamp(file.changedAt)),
      'Invalid file metadata'
    )
  }
  check(
    project.notes.every(
      (note) =>
        validID(note?.fileId) &&
        (note.fromFileId === undefined || validID(note.fromFileId)) &&
        timestamp(note.createdAt)
    ),
    'Invalid review target'
  )
  validateDeliverables(project)
  // Earlier manifests gain these fields in memory until the next edit.
  if (!Object.hasOwn(project, 'options')) project.options = []
  if (!Object.hasOwn(project, 'choice')) project.choice = null
  discardLegacyRouting(project)
  if (project.retired !== undefined)
    check(typeof project.retired === 'boolean', 'Invalid retirement status')
  if (project.retirement !== undefined)
    check(
      project.retired &&
        timestamp(project.retirement?.dueAt) &&
        typeof project.retirement.signature === 'string',
      'Invalid retirement schedule'
    )
  if (project.archived !== undefined)
    check(typeof project.archived === 'boolean', 'Invalid archive status')
  if (project.projectOnly !== undefined)
    check(
      project.projectOnly === true &&
        Array.isArray(project.outputIds) &&
        project.productionName === project.name &&
        project.template === 'blank' &&
        !project.beats.length &&
        !project.notes.length &&
        !project.options.length &&
        !project.brief,
      'Invalid project'
    )
  if (project.fixedMode !== undefined)
    check(project.fixedMode === true && project.productionId, 'Invalid production format')
  if (project.sourceId !== undefined)
    check(
      project.fixedMode &&
        validID(project.sourceId) &&
        project.sourceId !== project.id &&
        project.sourceId !== project.productionId,
      'Invalid production source'
    )
  if (project.productionId !== undefined)
    check(
      validID(project.productionId) && project.productionId !== project.id,
      'Invalid production parent'
    )
  if (project.outputIds !== undefined || project.productionName !== undefined) {
    check(
      !project.productionId &&
        Array.isArray(project.outputIds) &&
        project.outputIds.every((id) => validID(id) && id !== project.id) &&
        new Set(project.outputIds).size === project.outputIds.length,
      'Invalid production membership'
    )
    string(project.productionName, 'Production name', 140, true)
  }
  const { name, brief, template, mode, beats, style, notes, options, choice } = project
  const editable = { name, brief, template, mode, beats, style, notes, options, choice }
  if (Object.hasOwn(project, 'shortBeats')) editable.shortBeats = project.shortBeats
  validateStyleData(project)
  const normalized = { ...project }
  patchProject(normalized, editable)
  check(isDeepStrictEqual(normalized, project), 'Invalid project data')
}

function* manifests(root, warnings) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || !entry.isDirectory()) continue
    const location = path.join(root, entry.name, manifest)
    try {
      const info = fs.lstatSync(location, { throwIfNoEntry: false, bigint: true })
      if (!info) continue
      relativePath(entry.name)
      check(info.isFile(), 'Invalid metadata file')
      yield { folder: entry.name, location, stamp: fingerprint(info) }
    } catch (error) {
      warnings.push(entry.name + ' · ' + error.message)
    }
  }
}

// Remember only validated IDs. A path or file operation always uses the
// authoritative manifest, never the derived search database.
const knownIds = new Map()
function readManifest(entry) {
  const project = readJSON(entry.location)
  validateManifest(project)
  project.folder = entry.folder
  if (knownIds.size >= 4096) knownIds.clear()
  knownIds.set(entry.location, { stamp: entry.stamp, id: project.id })
  return project
}

function* readProjects(root, warnings = [], wanted) {
  const ids = new Set()
  for (const entry of manifests(root, warnings)) {
    let project
    const cached = knownIds.get(entry.location)
    let id = cached?.stamp === entry.stamp ? cached.id : null
    if (!id || wanted === undefined || id === wanted) {
      try {
        project = readManifest(entry)
        id = project.id
      } catch (error) {
        warnings.push(entry.folder + ' · ' + error.message)
        continue
      }
    }
    check(
      !ids.has(id),
      'Duplicate project ID in ' + entry.folder + '. Move one copy outside this workspace.'
    )
    ids.add(id)
    if (wanted === undefined || wanted === id) yield project
  }
}

function projectFor(root, id, refresh = true) {
  const project = [...readProjects(root, [], id)].find((item) => item.id === id)
  check(project, 'Production not found', 404)
  return refresh ? reconcile(root, project) : project
}

// Only a reciprocal link between validated manifests can share creative decisions.
// Folder paths can change. IDs travel with the production when a library moves.
function primaryFor(root, output) {
  if (!output.productionId) return output
  const primary = projectFor(root, output.productionId, false)
  check(primary.outputIds?.includes(output.id), 'Production is missing its project link.', 409)
  return primary
}

export function sharedScope(folder, projectId) {
  const location = path.join(folder, manifest)
  check(
    fs.lstatSync(location, { throwIfNoEntry: false })?.isFile(),
    'Production folder unavailable.',
    404
  )
  const data = readJSON(location)
  check(data.id === projectId, 'Production changed. Reopen it before continuing.', 409)
  if (!data.productionId) return { folder, projectId }
  const root = path.dirname(folder)
  const primary = primaryFor(root, data)
  return { folder: checkedPath(root, primary.folder), projectId: primary.id }
}

function outputSiblings(root, primary, output) {
  const members = new Set([primary.id, ...primary.outputIds])
  const existing = [...readProjects(root)].filter(
    (p) => members.has(p.id) && (p.id === primary.id || p.productionId === primary.id)
  )
  const key = (name) => name.normalize('NFC').toLowerCase()
  check(
    !existing.some(
      (p) =>
        !p.projectOnly &&
        p.id !== output.id &&
        p.mode === output.mode &&
        key(p.name) === key(output.name)
    ),
    'Choose a unique production name for this format.'
  )
  return existing
}

function groupOutputs(projects, warnings) {
  const byId = new Map(projects.map((p) => [p.id, p]))
  for (const p of projects) {
    if (!p.outputIds) continue
    const outputs = p.projectOnly ? [] : [p]
    for (const id of p.outputIds) {
      const item = byId.get(id)
      if (item?.productionId === p.id) outputs.push(item)
      else warnings.push(p.name + ' · A production folder is missing or disconnected.')
    }
    const production = {
      id: p.id,
      name: p.productionName,
      outputs: outputs
        .filter((item) => !item.productionId || !item.retired)
        .map(({ id, name, mode, fixedMode, sourceId, archived }) => ({
          id,
          name,
          mode,
          fixedMode,
          sourceId,
          archived
        }))
    }
    if (p.retired) production.retired = true
    p.production = production
    for (const item of outputs) {
      item.production = production
      if (p.projectOnly && p.style && item.style) item.projectStyle = p.style
    }
  }
  for (const p of projects)
    if (p.productionId && !p.production)
      warnings.push(p.name + ' · Restore the original project folder to reconnect creative decisions.')
  return projects
}

function currentProject(root, id, expectedRevision) {
  const project = projectFor(root, id)
  check(
    expectedRevision === undefined || expectedRevision === project.revision,
    'Production changed. Reload before saving.',
    409
  )
  return project
}

// 2.x manifests can contain old delegation instructions. Remove them at the
// read boundary so they cannot reach chat, the editor, or MCP style context.
function discardLegacyRouting(data) {
  if (data?.style) delete data.style.delegation
  const proposed = data?.proposal?.style
  if (proposed && Object.hasOwn(proposed, 'delegation')) {
    delete proposed.delegation
    if (!Object.keys(proposed).length) data.proposal = null
  }
}

function config(root) {
  const location = path.join(root, '.storybench', 'settings.json')
  if (!fs.lstatSync(location, { throwIfNoEntry: false })) {
    return {
      style: {},
      policy: { workDays: 7, draftDays: 30, automatic: false },
      references: [],
      proposal: null
    }
  }
  const contents = readJSON(location)
  discardLegacyRouting(contents)
  const data = {
    style: style(contents.style),
    policy: policy(contents.policy),
    references: contents.references === undefined ? [] : contents.references,
    proposal: contents.proposal === undefined ? null : contents.proposal
  }
  validateStyleData(data)
  if (refreshReferences(root, data)) writeJSON(location, data)
  return data
}

function scopeData(root, scope) {
  return scope === null ? config(root) : projectFor(root, scope)
}

// A style proposal can depend on both layers, even when their fields overlap.
// Losing the reciprocal link invalidates approval without blocking local work.
function inheritedStyle(root, project) {
  if (!project.id) return
  const workspace = config(root).style
  if (!project.fixedMode) return workspace
  try {
    const primary = primaryFor(root, project)
    return primary.projectOnly ? { workspace, project: primary.style } : workspace
  } catch (error) {
    if (![404, 409].includes(error.status)) throw error
    return null
  }
}

function saveScope(root, data, actor, summary) {
  if (data.id) commit(root, data, actor, summary)
  else writeJSON(path.join(root, '.storybench', 'settings.json'), data)
}

function publicConfig(root, data) {
  return { ...data, ...publicStyleData(data, undefined, (id) => projectFor(root, id)) }
}

async function streamUpload(dir, source, finish) {
  const tmp = path.join(dir, '.' + randomUUID() + '.part')
  try {
    await pipeline(source, fs.createWriteStream(tmp, { flags: 'wx', flush: true }))
    return finish(tmp)
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

function publishUpload(tmp, dir, name) {
  for (const candidate of uniqueNames(name, fs.readdirSync(dir), path.extname(name))) {
    const target = path.join(dir, candidate)
    try {
      fs.linkSync(tmp, target)
    } catch (error) {
      if (error.code === 'EEXIST') continue
      throw error
    }
    fs.unlinkSync(tmp)
    // On HFS+ the name returned by readdir may be decomposed. Record its on-disk
    // spelling now so the next refresh keeps this file's ID and attachments.
    return process.platform === 'darwin' ? path.basename(fs.realpathSync.native(target)) : candidate
  }
}

function registerCopy(folder, project, absolute) {
  const relative = path.relative(folder, absolute).split(path.sep).join('/')
  const info = fs.lstatSync(absolute, { bigint: true })
  const file = fileRecord(project, relative, info, true, new Date().toISOString())
  project.files.push(file)
  return file
}

function checkDestination(project, kind, medium) {
  if (project.projectOnly) check(sharedKind(kind), 'Add drafts and releases to a production.')
  if (project.fixedMode && (kind === 'draft' || kind === 'release'))
    check(medium === project.mode, 'Choose a production with the matching format.')
}

// Pin each input to its validated inode. Large copies run outside the library
// lock, with no visible production or attachment until the source is rechecked.
async function stageCopies(root, source, files, publish) {
  const stage = fs.mkdtempSync(path.join(directory(root, '.storybench'), 'copy-'))
  const copies = []
  const selected = new Set(files.map((file) => file.id))
  const htmlFolder = htmlFolders(files)
  const folders = new Map()
  try {
    for (const file of source.files) {
      const base = htmlFolder(file.path)
      if (!base && !selected.has(file.id)) continue
      if (base && !folders.has(base))
        folders.set(base, stageHtmlFolder(stage, path.posix.basename(base)))
      const group = folders.get(base)
      const relative = base && file.path.slice(base.length + 1)
      const from = checkedPath(root, source.folder + '/' + file.path)
      const tmp = group ? group.destination(relative) : path.join(stage, randomUUID())
      fileName(file.name)
      const input = await fs.promises.open(from, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
      try {
        const info = await input.stat({ bigint: true })
        check(
          info.isFile() && fingerprint(info) === file.stamp,
          'Attachment changed. Retry the copy.',
          409
        )
        // Share blocks where the filesystem can (Btrfs, XFS, APFS) instead of
        // writing another copy of every recording. The source path is checked
        // again afterwards because copyFile opens it by name.
        await fs.promises.copyFile(from, tmp, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE)
        const after = await fs.promises.lstat(from, { bigint: true })
        check(
          fingerprint(after) === file.stamp &&
            fingerprint(await input.stat({ bigint: true })) === file.stamp,
          'Attachment changed. Retry the copy.',
          409
        )
        // copyFile keeps a read-only source's mode. Restore the usual mode, and
        // flush through a writable handle as Windows requires.
        await fs.promises.chmod(tmp, 0o644)
        const output = await fs.promises.open(tmp, 'r+')
        try {
          await output.sync()
        } finally {
          await output.close()
        }
      } finally {
        await input.close()
      }
      copies.push({ file, tmp, group, relative })
    }
    return publish(copies)
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
}

function registerHtmlFile(folder, project, target, relative) {
  const location = checkedPath(target, relative)
  return registerCopy(
    folder,
    project,
    process.platform === 'darwin' ? fs.realpathSync.native(location) : location
  )
}

function publishAsset(root, project, { file, tmp, group, relative }) {
  const folder = checkedPath(root, project.folder)
  if (group)
    return registerHtmlFile(folder, project, group.publish(directory(folder, 'Assets')), relative)
  const dir = directory(folder, directories[file.kind])
  return registerCopy(folder, project, path.join(dir, publishUpload(tmp, dir, file.name)))
}

function newProduction(primary, input, source) {
  const { name, mode: medium, brief, template } = object(input, 'production details')
  const next = newProject({
    name,
    mode: mode(medium),
    template: template ?? source?.template,
    brief: source ? source.brief : brief
  })
  if (source) {
    next.sourceId = source.id
    // Copies may contain the same sensitive footage. Keep its requirements.
    if (source.style.privacy) next.style.privacy = source.style.privacy
  }
  return { ...next, format, fixedMode: true, productionId: primary.id }
}

function publishProduction(root, primary, next, actor, initialize) {
  const existing = primary.revision ? outputSiblings(root, primary, next) : []
  next.folder = createFolder(root, primary.productionName + ' - ' + next.name, next)
  initialize?.(next)
  commit(root, next, actor, 'Created production ' + next.name)
  primary.outputIds.push(next.id)
  try {
    commit(root, primary, actor, 'Added production ' + next.name)
  } catch (error) {
    // A directory sync can fail after rename. Only unpublish our own
    // new, unmodified manifest if the primary link did not reach disk.
    const child = path.join(root, next.folder, manifest)
    const owner = path.join(root, primary.folder, manifest)
    if (
      (!fs.existsSync(owner) || !readJSON(owner).outputIds?.includes(next.id)) &&
      isDeepStrictEqual(readJSON(child), next)
    )
      fs.unlinkSync(child)
    throw error
  }
  return groupOutputs(
    [primary, ...existing.filter((p) => p.id !== primary.id), publicProject(root, next)],
    []
  ).at(-1)
}

function writeBrief(root, project, data) {
  const folder = checkedPath(root, project.folder)
  const result = projectBrief(folder, data)
  const info = fs.lstatSync(path.join(folder, 'PROJECT.md'), { bigint: true, throwIfNoEntry: false })
  project.briefStamp = info && fingerprint(info)
  return result
}

function createAnchor(root, { name, brief, initial }, actor, initialize) {
  const project = newProject({ name })
  if (brief !== undefined) validateProjectBrief(brief)
  Object.assign(project, { format, projectOnly: true, productionName: project.name, outputIds: [] })
  const next = initial === undefined ? null : newProduction(project, initial)
  check(initial?.sourceId === undefined, 'Choose a production from this project.')
  project.folder = createFolder(root, project.name, project)
  if (brief !== undefined) writeBrief(root, project, { brief, previous: '' })
  if (next) return publishProduction(root, project, next, actor, initialize)
  commit(root, project, actor, 'Created project ' + project.name)
  return groupOutputs([publicProject(root, project)], [])[0]
}

// Assemble all the files out of sight before exposing a new package. A
// failed caption or thumbnail copy must not leave a partial release.
function publishRelease(folder, project, dir, tmp, metadata) {
  const packaged = metadata.mode === 'video' && movie.test(metadata.name)
  const stage = packaged ? fs.mkdtempSync(path.join(dir, '.release-')) : dir
  const first = project.files.length
  try {
    const name = publishUpload(tmp, stage, fileName(metadata.name))
    const file = registerCopy(folder, project, path.join(stage, name))
    Object.assign(file, metadata, { name })
    if (packaged) {
      if (!file.sourceId) file.packaged = true
      syncPackages(folder, project, [{ file, dir: stage }])
      const base = folderName(file.title || path.parse(name).name)
      const candidate = uniqueNames(base, fs.readdirSync(dir)).next().value
      const target = path.join(dir, candidate)
      fs.renameSync(stage, target)
      const actual = process.platform === 'darwin' ? fs.realpathSync.native(target) : target
      const relative = path.relative(folder, actual).split(path.sep).join('/')
      for (const member of project.files.slice(first)) member.path = relative + '/' + member.name
    }
    return file
  } catch (error) {
    if (packaged) fs.rmSync(stage, { recursive: true, force: true })
    throw error
  }
}

// Copy and flush the entire batch out of sight before changing any package.
// Keep the staging area on the same volume as each destination.
function syncPackages(folder, project, edits, lookup = (id) => lookupFile(project, id)) {
  const stages = []
  try {
    const writes = edits.map(({ file, dir, patch }) => {
      let stage
      const temporary = (name) => {
        if (!stage) {
          stage = fs.mkdtempSync(path.join(dir, '.release-'))
          stages.push(stage)
        }
        return path.join(stage, name)
      }
      return preparePackage(folder, project, file, dir, patch, lookup, temporary)
    })
    for (const write of writes) write()
  } finally {
    for (const stage of stages) fs.rmSync(stage, { recursive: true, force: true })
  }
}

// Only replace our own unmodified text files. Check again at publication
// because another program can edit the folder while attachments are copied.
function checkPackageText(target, previous) {
  const info = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false })
  check(
    previous
      ? previous.managed && info?.isFile() && info.nlink === 1n && previous.stamp === fingerprint(info)
      : !info,
    path.basename(target) + ' was changed outside Storybench. Move it aside before updating.',
    409
  )
}

function preparePackage(folder, project, file, dir, patch, lookup, temporary) {
  const updates = []
  for (const key of ['titles', 'description']) {
    if (patch && !Object.hasOwn(patch, key) && !(key === 'titles' && Object.hasOwn(patch, 'title')))
      continue
    const target = path.join(dir, key + '.txt')
    const previous = file[key + 'Id'] && lookup(file[key + 'Id'])
    checkPackageText(target, previous)
    const text =
      key === 'titles'
        ? [...new Set([file.title || file.name, ...(file.titles ?? [])])].join('\n')
        : (file.description ?? '')
    if (previous && fs.readFileSync(target, 'utf8') === text) continue
    const tmp = temporary(key + '.txt')
    fs.writeFileSync(tmp, text, { flag: 'wx', flush: true })
    updates.push({ key, target, previous, tmp })
  }
  const copies = new Map()
  for (const id of [...(file.thumbnailIds ?? []), file.captionId]) {
    if (!id) continue
    const asset = lookup(id)
    if (asset.kind === 'release') continue
    const tmp = temporary(randomUUID())
    const name = fileName(asset.name)
    fs.copyFileSync(
      checkedPath(folder, asset.path),
      tmp,
      fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE
    )
    copies.set(id, { tmp, name })
  }
  const copy = (id) => {
    const staged = copies.get(id)
    if (!staged) return id
    const name = publishUpload(staged.tmp, dir, staged.name)
    const member = registerCopy(folder, project, path.join(dir, name))
    if (file.thumbnailIds?.includes(id)) member.thumbnailSourceId = id
    if (file.captionId === id) member.captionSourceId = id
    return member.id
  }
  return () => {
    if (file.thumbnailIds) {
      // Capture the original Canva design before asset IDs become package copies.
      if (file.canvaUrl === undefined) {
        const design = project.options.find(
          (item) => item.source === 'canva' && item.editUrl && file.thumbnailIds.includes(item.fileId)
        )
        if (design) file.canvaUrl = design.editUrl
      }
      const selected = file.thumbnailIds.indexOf(file.thumbnailId)
      file.thumbnailIds = file.thumbnailIds.map(copy)
      if (selected !== -1) file.thumbnailId = file.thumbnailIds[selected]
    }
    if (file.captionId) file.captionId = copy(file.captionId)
    for (const { key, target, previous, tmp } of updates) {
      checkPackageText(target, previous)
      if (previous) {
        fs.renameSync(tmp, target)
        const info = fs.lstatSync(target, { bigint: true })
        Object.assign(previous, {
          stamp: fingerprint(info),
          size: Number(info.size),
          changedAt: new Date().toISOString()
        })
      } else {
        fs.linkSync(tmp, target)
        fs.unlinkSync(tmp)
        file[key + 'Id'] = registerCopy(folder, project, target).id
      }
    }
  }
}

export class Store {
  #index
  #duplicateReview
  #cacheReview
  #media = new Map()
  close() {
    this.#cacheReview = undefined
    this.#duplicateReview = undefined
    this.#index?.close()
    this.#media.clear()
  }

  constructor(root) {
    check(typeof root === 'string' && path.isAbsolute(root), 'Choose an absolute workspace directory')
    fs.mkdirSync(root, { recursive: true })
    this.root = fs.realpathSync.native(root)
    directory(this.root, '.storybench')
  }

  #run(operation) {
    check(fs.lstatSync(this.root).isDirectory(), 'Workspace directory unavailable')
    const metadata = directory(this.root, '.storybench')
    return locked(path.join(metadata, 'lock.db'), () => operation(this.root))
  }

  async list() {
    return this.#run((root) => {
      const warnings = []
      const projects = available(root, warnings).map((project) => publicProject(root, project))
      groupOutputs(projects, warnings)
      projects.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      return { ...publicConfig(root, config(root)), projects, warnings }
    })
  }

  async settings() {
    return this.#run((root) => publicConfig(root, config(root)))
  }

  async search(query, scope = '', status = '') {
    check(
      typeof query === 'string' && query.length <= 512 && !query.includes('\0'),
      'Enter a shorter search'
    )
    check(['', 'productions', 'videos', 'shorts', 'decks'].includes(scope), 'Unknown search scope')
    const wanted = status ? status.split(',') : []
    check(
      wanted.every((stage) => Object.hasOwn(stages, stage)),
      'Unknown search status'
    )
    return this.#catalog('', query, scope, wanted)
  }

  async catalog(selected = '') {
    return this.#catalog(selected)
  }

  #catalog(selected, query, scope, status) {
    return this.#run((root) => {
      this.#index ??= new LibraryIndex(root)
      const warnings = []
      const settings = publicConfig(root, config(root))
      const load = (entry, observe) => {
        try {
          const project = readManifest(entry)
          if (observe) {
            const previous = project.revision
            reconcile(root, project, observe)
            if (previous !== project.revision)
              entry.stamp = fingerprint(fs.lstatSync(entry.location, { bigint: true }))
          }
          return publicProject(root, project)
        } catch (error) {
          warnings.push(entry.folder + ' · ' + error.message)
          return null
        }
      }
      let projects = this.#index.read({
        entries: manifests(root, warnings),
        load,
        selected,
        query,
        scope,
        status,
        style: JSON.stringify(settings.style),
        warnings
      })
      if (!projects) {
        // A read-only or damaged cache never prevents access to the library.
        const all = available(root, warnings).map((p) => publicProject(root, p))
        if (query !== undefined) {
          const items = []
          let total = 0
          const term = query.trim().toLowerCase()
          const hidden = retiredIds(all)
          const categories = searchCategories(scope)
          for (const p of all.filter((p) => !hidden.has(p.id) && matchesScope(p, scope, status)))
            for (const { search, category, ...file } of indexFiles(p))
              if (term && search.includes(term) && (!categories || categories.includes(category))) {
                total++
                if (items.length < 30) items.push({ ...file, projectId: p.id, projectName: p.name })
              }
          return { items, total }
        }
        projects = all
          .map((p) =>
            p.id === selected
              ? { ...p, stats: summarizeLibraryProject(p).stats }
              : { ...summarizeLibraryProject(p), files: [] }
          )
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      }
      if (query !== undefined) return projects
      // A selected production can see the shared assets and style of its
      // own project. Keep other productions and unrelated projects compact.
      const selectedRow = projects.find((p) => p.id === selected)
      const parent = selectedRow?.productionId && projects.find((p) => p.id === selectedRow.productionId)
      if (parent?.projectOnly && parent.outputIds.includes(selected))
        Object.assign(parent, publicProject(root, projectFor(root, parent.id, false)))
      const specimens = [
        ...(settings.proposal?.specimens || []),
        ...(selectedRow?.proposal?.specimens || [])
      ]
      for (const row of projects) {
        if (row.beats || !specimens.some((item) => item.projectId === row.id)) continue
        row.files = projectFor(root, row.id, false)
          .files.filter((f) =>
            specimens.some((item) => item.projectId === row.id && item.fileId === f.id)
          )
          .map(publicFile)
      }
      return { ...settings, projects: groupOutputs(projects, warnings), warnings }
    })
  }

  async configure(input, actor = 'user', expectedStyle) {
    check(
      !Object.hasOwn(input, 'proposal') && !Object.hasOwn(input, 'references'),
      'Use reference and proposal actions for style evidence'
    )
    const { style: nextStyle, policy: nextPolicy } = input
    return this.#run((root) => {
      const data = config(root)
      if (expectedStyle !== undefined) {
        check(
          isDeepStrictEqual(data.style, expectedStyle),
          'Workspace style changed. Reload and retry.',
          409
        )
      }
      if (nextStyle !== undefined) data.style = style(nextStyle)
      if (nextPolicy !== undefined) data.policy = policy({ ...data.policy, ...nextPolicy })
      writeJSON(path.join(root, '.storybench', 'settings.json'), data)
      return publicConfig(root, data)
    })
  }

  async create(data, actor = 'user') {
    return this.#run((root) => {
      object(data, 'project details')
      if (data.projectOnly === true) return createAnchor(root, data, actor)
      const project = newProject(data)
      project.format = format
      project.folder = createFolder(root, project.name)
      commit(root, project, actor, 'Created ' + project.name)
      return publicProject(root, project)
    })
  }

  async createOutput(id, data, actor = 'user') {
    const plan = this.#run((root) => {
      const current = projectFor(root, id, false)
      const primary = primaryFor(root, current)
      check(!current.retired && !primary.retired, 'Restore this work first.', 409)
      primary.productionName ??= primary.name
      primary.outputIds ??= []
      const { sourceId } = object(data, 'production details')
      if (sourceId === undefined) {
        const legacy = !primary.projectOnly && data.mode === undefined
        const next = newProduction(
          primary,
          legacy ? { ...data, mode: current.mode, template: primary.template } : data
        )
        if (legacy) {
          delete next.fixedMode
          next.beats = []
          next.style = { ...primary.style }
        }
        return { result: publishProduction(root, primary, next, actor) }
      }
      check(primary.outputIds.includes(sourceId), 'Choose a production from this project.')
      const source = projectFor(root, sourceId, false)
      check(!source.retired, 'Restore this production first.', 409)
      check(source.productionId === primary.id, 'Production is disconnected.', 409)
      reconcile(root, source)
      const next = newProduction(primary, data, source)
      outputSiblings(root, primary, next)
      const attached = new Set(
        (next.mode === 'video' ? allBeats(source) : source.beats).flatMap((beat) => beat.assets)
      )
      const files = source.files.filter((file) => sharedKind(file.kind) && attached.has(file.id))
      return { next, source, files }
    })
    if (plan.result) return plan.result
    const { source, next, files } = plan
    return stageCopies(this.root, source, files, (copies) =>
      this.#run((root) => {
        const original = currentProject(root, source.id, source.revision)
        const primary = primaryFor(root, original)
        check(primary.id === next.productionId, 'Production changed. Retry the copy.', 409)
        return publishProduction(root, primary, next, actor, (target) => {
          const ids = new Map(copies.map((copy) => [copy.file.id, publishAsset(root, target, copy).id]))
          const copyBeats = (rows) =>
            rows.map(({ id, assets, episode, ...beat }) => ({
              ...beat,
              ...(target.mode === 'video' && episode && { episode }),
              assets: assets.filter((key) => ids.has(key)).map((key) => ids.get(key))
            }))
          patchProject(target, {
            beats: copyBeats(source.beats),
            ...(target.mode === 'video' &&
              source.shortBeats && { shortBeats: copyBeats(source.shortBeats) })
          })
        })
      })
    )
  }

  async copyAsset(id, fileId, expectedRevision, actor = 'user') {
    const { source, file, revision } = this.#run((root) => {
      const production = currentProject(root, id, expectedRevision)
      const source = primaryFor(root, production)
      check(production.productionId && source.projectOnly, 'Choose a production in a project.')
      reconcile(root, source)
      const file = lookupFile(source, fileId)
      check(sharedKind(file.kind), 'Choose a project asset.')
      return { source, file, revision: production.revision }
    })
    return stageCopies(this.root, source, [file], (copies) =>
      this.#run((root) => {
        const production = currentProject(root, id, revision)
        const primary = primaryFor(root, production)
        check(primary.id === source.id && primary.projectOnly, 'Project changed. Retry the copy.', 409)
        check(
          reconcile(root, primary).revision === source.revision,
          'Project changed. Retry the copy.',
          409
        )
        let result
        for (const copy of copies) {
          const added = publishAsset(root, production, copy)
          if (copy.file.id === fileId) result = added
        }
        commit(root, production, actor, 'Copied project asset · ' + result.name)
        return { ...publicFile(result), revision: production.revision }
      })
    )
  }

  async projectBrief(id, input, actor = 'user') {
    return this.#run((root) => {
      const project = projectFor(root, id, false)
      check(project.projectOnly, 'Choose a project.')
      if (input === undefined) return projectBrief(checkedPath(root, project.folder))
      const before = project.briefStamp
      const result = writeBrief(root, project, input)
      if (before !== project.briefStamp) commit(root, project, actor, 'Updated project brief')
      return result
    })
  }

  async renameProduction(id, { name, previous }) {
    return this.#run((root) => {
      const primary = primaryFor(root, projectFor(root, id, false))
      check(
        primary.outputIds && previous === primary.productionName,
        'Project changed. Reload before renaming.',
        409
      )
      primary.productionName = string(name, 'Project name', 140, true)
      if (primary.projectOnly) primary.name = primary.productionName
      commit(root, primary, 'user', 'Renamed project to ' + primary.productionName)
      return { id: primary.id, name: primary.productionName }
    })
  }

  async decideArc(id, data) {
    return this.#run((root) => {
      const project = projectFor(root, id)
      check(!project.projectOnly, 'Choose a production.')
      const folder = checkedPath(root, project.folder)
      const key = data.storyFormat === 'short' ? 'shortBeats' : 'beats'
      const previous = project[key]
      const { revision } = project
      const canRollback = () => {
        try {
          const disk = readJSON(path.join(folder, manifest))
          return disk.id === id && disk.revision === revision && isDeepStrictEqual(disk[key], previous)
        } catch {
          // If the manifest cannot be verified, preserve the only recovery copy.
          return false
        }
      }
      const applyStory = (beats, title) => {
        patchProject(project, { [key]: beats })
        commit(
          root,
          project,
          'user',
          (data.action === 'restore' ? 'Restored Story · ' : 'Applied story option · ') +
            (key === 'shortBeats' ? 'Shorts · ' : '') +
            title
        )
      }
      const state = decideArc(folder, id, data, project, applyStory, canRollback)
      return browserArcs(state, project)
    })
  }

  async createSample() {
    return this.#run((root) => {
      const sample = fileURLToPath(new URL('../examples/line-atlas/', import.meta.url))
      const spec = readJSON(path.join(sample, 'source', 'deck.json'))
      const initial = {
        name: 'The Tideglass Line',
        mode: 'slides',
        template: 'presentation',
        brief:
          'Take the audience on the first coastal train of the morning. Let the pictures reveal the journey one detail at a time.'
      }
      const beats = spec.slides.map((s) => ({
        title: s.title,
        body: s.heading.replaceAll('*', '').replaceAll('\n', ' '),
        speakerNotes: s.notes.join('\n\n'),
        visualIdea: s.alt + '\n' + s.stages.join(' → ')
      }))
      return createAnchor(root, { name: 'Line Atlas', initial }, 'user', (project) => {
        patchProject(project, { beats })
        const folder = path.join(root, project.folder)
        for (const [source, dest] of [
          ['source', 'Source/Line atlas'],
          ['dist', 'Drafts/Slides/First journey']
        ]) {
          fs.cpSync(path.join(sample, source), path.join(folder, dest), {
            recursive: true,
            errorOnExist: true,
            force: false
          })
        }
        const at = new Date().toISOString()
        for (const { relative, info } of walk(folder))
          project.files.push(fileRecord(project, relative, info, false, at))
      })
    })
  }

  // Timeline queries validate their own inputs. Avoid walking every draft
  // and media directory on each lookup of a word or cut.
  projectFolder(id) {
    return this.#run((root) => checkedPath(root, projectFor(root, id, false).folder))
  }

  async get(id) {
    return this.#run((root) => selectedProject(root, projectFor(root, id)))
  }

  async projectStorage(id, { action, selected }, signal) {
    const inventory = (root) => {
      const owner = projectFor(root, id, false)
      check(owner.projectOnly && !owner.retired, 'Choose an active project.')
      return projectMembers(owner, [...readProjects(root)])
    }
    if (action === 'clear-cache')
      return this.#run((root) => {
        const review = this.#cacheReview
        check(review?.id === id, 'Review pipeline cleanup first.', 409)
        this.#cacheReview = undefined
        return clearCaches(root, inventory(root), review.items, selected)
      })
    const members = this.#run(inventory)
    if (action === 'review-cache') {
      const items = await inspectStorage(this.root, members, action, signal)
      this.#cacheReview = { id, items }
      return {
        items: items.map(({ id, label, targets, input, keep, note, bytes }) => ({
          id,
          label,
          bytes,
          paths: targets.map((f) => f.path),
          input: input?.path,
          keep,
          note
        }))
      }
    }
    if (action === 'deduplicate') {
      const review = this.#duplicateReview
      check(
        review?.id === id && Array.isArray(selected) && selected.length,
        'Scan for duplicates first.',
        409
      )
      const wanted = new Set(selected)
      const groups = review.groups.filter((group) => wanted.has(group.id))
      const active = new Map(members.filter((p) => !p.retired).map((p) => [p.id, p.folder]))
      check(
        groups.length === selected.length &&
          groups.every((group) =>
            group.copies.every((file) => active.get(file.member) === file.path.split('/')[0])
          ),
        'The selection changed. Scan again.',
        409
      )
      this.#duplicateReview = undefined
      return shareBlocks(this.root, groups)
    }
    check(action === 'measure' || action === 'scan', 'Choose a storage action.')
    const { groups, ...report } = await inspectStorage(this.root, members, action, signal)
    if (action === 'scan' && report.supported) this.#duplicateReview = { id, groups }
    return {
      ...report,
      groups: groups.map(({ id, bytes, copies }) => ({ id, bytes, paths: copies.map((f) => f.path) }))
    }
  }

  async retireProduction(id, retired, revision, running = []) {
    return this.#run((root) => {
      const child = currentProject(root, id, revision)
      check(
        child.productionId && child.fixedMode && typeof retired === 'boolean',
        'Choose a production.'
      )
      const parent = primaryFor(root, child)
      check(parent.projectOnly && !parent.retired, 'Choose an active project.', 409)
      check(
        revision === child.revision && !!child.retired !== retired,
        'Production changed. Reload first.',
        409
      )
      if (retired) {
        check(
          !running.includes(id) && !running.includes(parent.id),
          'Stop the production and project agents first.',
          409
        )
        child.retired = true
        commit(root, child, 'user', 'Retired production', [child])
      } else {
        delete child.retired
        commit(root, child, 'user', 'Restored production')
      }
      return publicProject(root, child)
    })
  }

  async retireProject(id, retired, revision, running = []) {
    return this.#run((root) => {
      const owner = currentProject(root, id, revision)
      check(
        !owner.productionId && typeof retired === 'boolean',
        'Choose a project to retire or restore.'
      )
      check(
        revision === owner.revision && !!owner.retired !== retired,
        'Project changed. Reload first.',
        409
      )
      let members
      if (retired) {
        members = projectMembers(owner, [...readProjects(root)])
        check(
          !members.some((p) => p.retired),
          'Restore retired productions before retiring the whole project.',
          409
        )
        check(
          !members.some((p) => running.includes(p.id)),
          'Stop the project’s agents before retiring it.',
          409
        )
        for (const child of members.slice(1)) reconcile(root, child)
      }
      owner.retired = retired
      commit(root, owner, 'user', retired ? 'Retired project' : 'Restored project', members)
      return publicProject(root, owner)
    })
  }

  async update(id, patch, actor = 'user', expectedRevision) {
    return this.#run((root) => {
      const project = currentProject(root, id, expectedRevision)
      check(!project.retired, 'Restore this work before editing.', 409)
      const before = { ...project }
      if (project.projectOnly) {
        check(
          Object.keys(object(patch, 'project changes')).every((key) => ['name', 'style'].includes(key)),
          'Choose a production for this change.'
        )
      }
      patchProject(project, patch)
      if (
        !project.projectOnly &&
        (project.name !== before.name || project.mode !== before.mode) &&
        (project.productionId || project.outputIds)
      )
        outputSiblings(root, primaryFor(root, project), project)
      commit(root, project, actor, summarize(patch, before, project))
      return selectedProject(root, project)
    })
  }

  async address(id, noteId, addressed, actor = 'user', expectedRevision) {
    check(typeof addressed === 'boolean', 'Invalid feedback status')
    return this.#run((root) => {
      const project = currentProject(root, id, expectedRevision)
      const note = project.notes.find((row) => row.id === noteId)
      check(note, 'Feedback not found', 404)
      const file = lookupFile(project, note.fileId)
      check(
        file.kind === 'draft' && !file.retired && !note.resolved,
        'Choose open feedback on an active draft'
      )
      note.addressed = addressed
      commit(root, project, actor, (addressed ? 'Addressed' : 'Reopened') + ' feedback · ' + file.name)
      return note
    })
  }

  async consumption(id, fileId) {
    return this.#run((root) => {
      const project = projectFor(root, id)
      const file = lookupFile(project, fileId)
      const { files, ...preview } = consumptionPlan(root, project, file)
      return {
        ...preview,
        revision: project.revision,
        items: files.map(({ id, path, size }) => ({ id, path, size }))
      }
    })
  }

  async updateRelease(id, fileId, patch, revision) {
    return this.#editReleases(id, revision, [{ fileId, patch }], true).files[0]
  }

  async updateReleases(id, revision, items) {
    check(Array.isArray(items) && items.length >= 1 && items.length <= 100, 'Choose 1–100 releases')
    const edits = items.map((item) => {
      const { fileId, ...patch } = object(item, 'a release edit')
      return { fileId, patch }
    })
    return this.#editReleases(id, revision, edits, false)
  }

  #editReleases(id, revision, edits, videoOnly) {
    check(Number.isSafeInteger(revision), 'Read the current revision before updating a release')
    return this.#run((root) => {
      const project = currentProject(root, id, revision)
      const folder = path.join(root, project.folder)
      const byId = new Map(project.files.map((file) => [file.id, file]))
      const lookup = (id) => {
        const file = byId.get(id)
        check(file, 'File not found', 404)
        return file
      }
      const seen = new Set()
      const packages = []
      const files = edits.map(({ fileId, patch }) => {
        const file = lookup(fileId)
        check(!seen.has(fileId), 'Choose each release only once')
        seen.add(fileId)
        checkDestination(project, file.kind, file.mode)
        editRelease(byId, file, patch, videoOnly)
        if (
          file.mode === 'video' &&
          (file.sourceId || file.packaged) &&
          ['titles', 'description', 'thumbnailIds', 'captionId'].some((key) => Object.hasOwn(patch, key))
        ) {
          const dir = path.dirname(checkedPath(folder, file.path))
          packages.push({ file, dir, patch })
        }
        return file
      })
      syncPackages(folder, project, packages, lookup)
      const summary =
        files.length === 1
          ? 'Updated release · ' + files[0].name
          : 'Updated ' + files.length + ' releases'
      commit(root, project, 'agent', summary)
      return {
        productionId: project.id,
        projectId: project.productionId ?? project.id,
        revision: project.revision,
        files: files.map(publicFile)
      }
    })
  }

  async deliverable(id, fileId, patch, actor = 'user', expectedRevision) {
    return this.#run((root) => {
      const project = currentProject(root, id, expectedRevision)
      const file = lookupFile(project, fileId)
      checkDestination(project, file.kind, file.mode)
      check(actor === 'user' || file.kind === 'draft', 'Only the creator can update releases')
      if (patch && Object.hasOwn(patch, 'cleanupDigest')) {
        const { cleanupDigest, ...changes } = patch
        check(
          actor === 'user' &&
            patch.consumed === true &&
            Number.isSafeInteger(expectedRevision) &&
            file.kind === 'release' &&
            file.mode === 'video' &&
            movie.test(file.name),
          'Review cleanup before marking a video consumed'
        )
        if (cleanupDigest === '') delete file.assetCleanup
        else {
          const plan = consumptionPlan(root, project, file)
          check(
            plan.files.length && plan.digest === cleanupDigest,
            'Cleanup plan changed. Review it again.',
            409
          )
          const now = Date.now()
          const schedule = {
            scheduledAt: new Date(now).toISOString(),
            dueAt: new Date(now + gracePeriod).toISOString(),
            items: plan.files.map(({ id, stamp }) => ({ id, stamp }))
          }
          schedule.signature = signSchedule(cleanupKey(root, true), project, file, schedule)
          file.assetCleanup = schedule
        }
        patch = changes
      }
      const retiring = !!patch && Object.hasOwn(patch, 'retired') && file.retired !== patch.retired
      let summary = editDeliverable(project, file, patch)
      if (retiring) {
        const review = followStaging(project, file)
        if (review) summary += ' · ' + review
      }
      if (!file.consumed) delete file.assetCleanup
      if (
        Object.keys(patch).some((key) => key !== 'retired') &&
        (file.sourceId || file.packaged) &&
        file.mode === 'video' &&
        movie.test(file.name)
      ) {
        const folder = path.join(root, project.folder)
        syncPackages(folder, project, [
          { file, dir: path.dirname(checkedPath(folder, file.path)), patch }
        ])
      }
      commit(root, project, actor, summary)
      return publicFile(file)
    })
  }

  async publishDeck(id, fileId, revision) {
    check(Number.isSafeInteger(revision), 'Reload the deck before publishing.')
    const project = await this.get(id)
    check(project.revision === revision, 'The deck changed. Review the file list again.', 409)
    await verifyDeck(this.root, project, fileId)
    return this.#copyDraft(id, fileId, {}, revision, true)
  }

  async release(id, fileId, patch = {}, actor = 'user', expectedRevision) {
    check(actor === 'user', 'Only the creator can release a draft')
    return this.#copyDraft(id, fileId, patch, expectedRevision, false)
  }

  async #copyDraft(id, fileId, patch, expectedRevision, deck) {
    const { source, dir, revision, archive } = this.#run((root) => {
      const project = currentProject(root, id, expectedRevision)
      const original = lookupFile(project, fileId)
      checkDestination(project, 'release', original.mode)
      prepareRelease(project, original, patch)
      const folder = path.join(root, project.folder)
      const group = deck && deckFiles(project, fileId)
      const archive = group && {
        name: folderName(path.posix.basename(group.folder)) + '.zip',
        entries: group.files.map((f) => ({
          file: checkedPath(folder, f.path),
          name: f.path.slice(group.folder.length)
        }))
      }
      return {
        archive,
        source: checkedPath(folder, original.path),
        dir: destination('release', original.mode).split('/').reduce(directory, folder),
        revision: project.revision
      }
    })

    // Keep multi-GB copies outside the lock. A changed input, revision or
    // production location invalidates the staged copy before publication.
    const stream = archive ? deckArchive(archive.entries) : fs.createReadStream(source)
    return streamUpload(dir, stream, (tmp) =>
      this.#run((root) => {
        const project = currentProject(root, id, revision)
        const original = lookupFile(project, fileId)
        const metadata = prepareRelease(project, original, patch)
        if (archive) metadata.name = archive.name
        const folder = path.join(root, project.folder)
        const relative = destination('release', original.mode)
        check(checkedPath(folder, relative) === dir, 'Production moved during release', 409)
        const file = publishRelease(folder, project, dir, tmp, metadata)
        // A staged video supersedes its review version. Retire the draft so
        // its open notes stop counting as pending review work.
        const superseded = !deck && original.mode === 'video' && movie.test(original.name)
        original.retired = superseded
        commit(
          root,
          project,
          'user',
          'Copied to Release · ' + file.name + (superseded ? ' · Retired review version' : '')
        )
        return publicFile(file)
      })
    )
  }

  async history(id, since = 0) {
    return this.#run((root) => projectFor(root, id).history.filter((item) => item.revision > since))
  }

  async pin(id, fileId, pinned, actor = 'user') {
    check(typeof pinned === 'boolean', 'Invalid pin status')
    return this.#run((root) => {
      const project = projectFor(root, id)
      const file = lookupFile(project, fileId)
      file.pinned = pinned
      commit(root, project, actor, (pinned ? 'Pinned ' : 'Unpinned ') + file.name)
      return publicFile(file)
    })
  }

  async path(id, fileId) {
    return this.#run((root) => {
      // Range requests and thumbnails reuse the validated file map. Never
      // resolve a cached path through a symlink or across a manifest change.
      let record = this.#media.get(id)
      if (record) {
        const dir = checkedPath(root, record.folder)
        const info = fs.lstatSync(path.join(dir, manifest), { bigint: true, throwIfNoEntry: false })
        if (!info?.isFile() || fingerprint(info) !== record.stamp) record = null
      }
      if (!record) {
        const project = projectFor(root, id, false)
        const location = path.join(root, project.folder, manifest)
        record = {
          folder: project.folder,
          stamp: knownIds.get(location)?.stamp,
          files: new Map(project.files.map((file) => [file.id, file.path]))
        }
        if (this.#media.size >= 24) this.#media.delete(this.#media.keys().next().value)
        this.#media.set(id, record)
      }
      const relative = record.files.get(fileId)
      check(relative, 'File not found', 404)
      const absolute = checkedPath(root, record.folder + '/' + relative)
      check(fs.lstatSync(absolute, { throwIfNoEntry: false })?.isFile(), 'File unavailable', 404)
      return absolute
    })
  }

  async addHtmlFolder(id, files) {
    const name = htmlUpload(files)
    const folder = this.projectFolder(id)
    const assets = directory(folder, 'Assets')
    const group = stageHtmlFolder(directory(this.root, '.storybench'), name)
    try {
      const paths = files.map((file) => file.name.slice(name.length + 1))
      for (const [index, relative] of paths.entries()) {
        const tmp = group.destination(relative)
        await pipeline(files[index].stream(), fs.createWriteStream(tmp, { flags: 'wx', flush: true }))
      }
      return this.#run((root) => {
        const project = projectFor(root, id)
        check(
          checkedPath(root, project.folder + '/Assets') === assets,
          'Production moved during upload',
          409
        )
        const target = group.publish(assets)
        for (const relative of paths) registerHtmlFile(folder, project, target, relative)
        commit(root, project, 'user', 'Added HTML folder · ' + path.basename(target))
        return { folder: 'Assets/' + path.basename(target), revision: project.revision }
      })
    } finally {
      fs.rmSync(group.stage, { recursive: true, force: true })
    }
  }

  async addFile(id, { name, kind, mode: medium }, source, actor = 'user') {
    const options = this.#run((root) => {
      const project = projectFor(root, id, false)
      medium ??= project.mode
      checkDestination(project, kind, medium)
      const relative = destination(kind, medium)
      const folder = path.join(root, project.folder)
      const dir = relative.split('/').reduce(directory, folder)
      const local = typeof source === 'string'
      if (local) {
        check(
          path.isAbsolute(source) && fs.lstatSync(source).isFile(),
          'Expected an absolute local file'
        )
        const absolute = fs.realpathSync.native(source)
        name ??= path.basename(absolute)
        if (absolute.startsWith(dir + path.sep) && path.basename(absolute) === name) {
          const existing = path.relative(folder, absolute).split(path.sep).join('/')
          checkedPath(folder, existing)
          reconcile(root, project)
          const file = project.files.find((row) => row.path === existing)
          check(file, 'Could not register file')
          if (!file.managed) {
            file.managed = true
            if (file.kind === 'draft') file.retired ??= false
            file.managedAt = new Date().toISOString()
            commit(root, project, actor, 'Registered ' + file.name)
          }
          return { existing: publicFile(file) }
        }
      }
      // Agents can register existing outputs in place. Only the creator can
      // upload a new release or copy a file into the release directory.
      check(kind !== 'release' || actor === 'user', 'Only the creator can add releases')
      return { name: fileName(name), dir, relative, local }
    })
    if (options.existing) return options.existing

    // Stream large files outside the metadata transaction. Hidden partial
    // downloads cannot appear in the UI or in a cleanup preview.
    const { dir, relative } = options
    return streamUpload(dir, options.local ? fs.createReadStream(source) : source, (tmp) =>
      this.#run((root) => {
        const project = projectFor(root, id)
        const folder = path.join(root, project.folder)
        checkDestination(project, kind, medium)
        check(checkedPath(folder, relative) === dir, 'Production moved during upload', 409)
        const file =
          kind === 'release'
            ? publishRelease(folder, project, dir, tmp, { mode: medium, name: options.name })
            : registerCopy(folder, project, path.join(dir, publishUpload(tmp, dir, options.name)))
        commit(root, project, actor, 'Added ' + kind + ' · ' + file.name)
        const result = publicFile(file)
        if (!options.local) result.revision = project.revision
        return result
      })
    )
  }

  // Move files from elsewhere on this computer into Source. Exactly one copy
  // remains: the original goes only after the manifest lists the new copy.
  async importSource(id, { paths, folder = '' }, actor = 'user', options = {}) {
    const relative = 'Source' + (folder ? '/' + relativePath(folder) : '')
    this.#run((root) => checkDestination(projectFor(root, id, false), 'source'))
    const plan = planImport(this.root, paths)
    if (options.approved) checkApproved(plan, options.approved)
    const { stage, rows } = await stageImport(this.root, plan, options)
    try {
      return this.#run((root) => {
        const project = projectFor(root, id)
        checkDestination(project, 'source')
        const folderPath = path.join(root, project.folder)
        const published = []
        const created = []
        try {
          for (const row of rows) {
            const parts = [...relative.split('/'), ...row.sub.split('/').slice(0, -1)]
            const dir = parts.reduce((parent, name) => {
              const next = path.join(parent, name)
              if (!fs.existsSync(next)) created.push(next)
              return directory(parent, name)
            }, folderPath)
            row.target = path.join(dir, publishUpload(row.tmp, dir, row.name))
            published.push(row)
            row.file = registerCopy(folderPath, project, row.target)
          }
          commit(
            root,
            project,
            actor,
            `Imported ${rows.length} source file${rows.length === 1 ? '' : 's'} · ` +
              rows
                .slice(0, 3)
                .map((row) => row.file.name)
                .join(', ') +
              (rows.length > 3 ? ', …' : '')
          )
        } catch (error) {
          // Unlisted copies go. A moved original still holds its inode.
          for (const row of published) fs.rmSync(row.target, { force: true })
          for (const dir of created.reverse()) {
            try {
              fs.rmdirSync(dir)
            } catch {
              // Something else landed there meanwhile.
            }
          }
          throw error
        }
        for (const row of rows) Object.assign(row, removeOriginal(row))
        removeEmptyFolders(rows)
        // Unlinking the original changes the link count and ctime. Record the
        // final state so the next refresh doesn't report an edit.
        let restamped = false
        for (const row of rows) {
          const info = fs.lstatSync(row.target, { bigint: true, throwIfNoEntry: false })
          if (info && fingerprint(info) !== row.file.stamp) {
            row.file.stamp = fingerprint(info)
            restamped = true
          }
        }
        try {
          if (restamped) writeJSON(path.join(folderPath, manifest), project)
        } catch {
          // A stale stamp only shows up as an edit on the next refresh.
        }
        return {
          files: rows.map((row) => ({
            ...publicFile(row.file),
            from: row.source,
            method: row.method,
            originalRemoved: row.removed,
            ...(row.warning && { warning: row.warning })
          })),
          skipped: plan.skipped,
          bytes: plan.bytes,
          revision: project.revision
        }
      })
    } finally {
      fs.rmSync(stage, { recursive: true, force: true })
    }
  }

  // An agent can only ask. Nothing moves until the creator approves.
  async requestImport(id, { paths, folder = '' }) {
    if (folder) relativePath(folder)
    this.#run((root) => checkDestination(projectFor(root, id, false), 'source'))
    const plan = planImport(this.root, paths)
    return saveRequest(this.root, id, paths, folder, plan)
  }

  async importRequests(id) {
    this.#run((root) => projectFor(root, id, false))
    return listRequests(this.root, id)
  }

  async decideImport(id, requestId, approve) {
    const request = takeRequest(this.root, id, requestId)
    if (!approve) return { dismissed: true }
    const { paths, folder, files } = request
    return this.importSource(id, { paths, folder }, 'user', { approved: files })
  }

  // Save the text and all attachment links in one profile revision. Files
  // stay local and use the same storage and preparation rules as references.
  async saveStyleProfile(scope, { expectedStyle, style: next, remove, prepare }, uploads) {
    for (const { field, name, bytes } of uploads) {
      fileName(name)
      screenshotType(field, name, bytes)
    }
    return this.#run((root) => {
      const data = scopeData(root, scope)
      check(!data.retired, 'Restore this work before editing.', 409)
      check(isDeepStrictEqual(data.style, expectedStyle), 'Style changed. Refresh and retry.', 409)
      data.style = style(next)
      for (const [action, rows] of [
        ['remove', remove],
        ['prepare', prepare]
      ]) {
        check(Array.isArray(rows), 'Choose screenshots.')
        for (const row of rows) {
          check(
            data.references.some((r) => r.styleField && r.id === row?.id),
            'Screenshot changed. Refresh and retry.',
            409
          )
          changeReference(root, data, action, row)
        }
      }
      if (uploads.length) {
        const folder = data.id && checkedPath(root, data.folder)
        const dir = folder ? directory(folder, 'Assets') : uploadFolder(root)
        for (const { field, name, bytes, ready } of uploads) {
          const tmp = path.join(dir, '.' + randomUUID() + '.part')
          let candidate
          try {
            fs.writeFileSync(tmp, bytes, { flag: 'wx', flush: true, mode: 0o600 })
            candidate = publishUpload(tmp, dir, name)
          } finally {
            fs.rmSync(tmp, { force: true })
          }
          const target = folder
            ? { path: registerCopy(folder, data, path.join(dir, candidate)).path }
            : { path: referenceFolder + '/' + candidate }
          const ref = addReference(
            root,
            data,
            {
              title: name.slice(0, 200).trim(),
              role: 'example',
              instructions: '',
              styleField: field
            },
            target
          )
          if (ready) changeReference(root, data, 'prepare', ref)
        }
      }
      saveScope(root, data, 'user', 'Updated style and screenshots')
      return { saved: true }
    })
  }

  async styleScreenshots(id, screenshotId) {
    return this.#run((root) => {
      const local = projectFor(root, id)
      const layers = [['global', config(root)]]
      if (local.fixedMode) {
        const parent = primaryFor(root, local)
        if (parent.projectOnly) layers.push(['project', reconcile(root, parent)])
      }
      layers.push([local.projectOnly ? 'project' : 'production', local])
      const items = []
      for (const [scope, owner] of layers) {
        for (const ref of owner.references) {
          if (!ref.styleField) continue
          const { id, styleField, title, status, findings, instructions } = ref
          const item = { id, field: styleField, title, scope, status, findings, instructions }
          if (id === screenshotId) {
            return {
              item: { ...item, text: owner.style[styleField] },
              ...readScreenshot(root, owner, ref)
            }
          }
          items.push(item)
        }
      }
      check(screenshotId === undefined, 'Screenshot not found in this style.', 404)
      return items
    })
  }

  async reference(scope, action, input, actor = 'user') {
    return this.#run((root) => {
      const data = scopeData(root, scope)
      const result = changeReference(root, data, action, input)
      saveScope(root, data, actor, 'Style reference · ' + action)
      return result
    })
  }

  async referencePath(scope, id) {
    return this.#run((root) => referencePath(root, scopeData(root, scope), id))
  }

  async uploadReference(scope, input, source) {
    const fields = referenceFields(input)
    const name = fileName(input.name)
    if (scope !== null) {
      const file = await this.addFile(scope, { name, kind: 'asset' }, source)
      return this.reference(scope, 'add', { ...fields, fileId: file.id })
    }
    const dir = this.#run((root) => uploadFolder(root))
    return streamUpload(dir, source, (tmp) =>
      this.#run((root) => {
        const data = config(root)
        check(uploadFolder(root) === dir, 'Workspace moved during upload', 409)
        const candidate = publishUpload(tmp, dir, name)
        const ref = addReference(root, data, fields, { path: referenceFolder + '/' + candidate })
        saveScope(root, data, 'user', 'Added style reference')
        return ref
      })
    )
  }

  async propose(scope, input, actor = 'agent') {
    return this.#run((root) => {
      const data = scopeData(root, scope)
      const inherited = inheritedStyle(root, data)
      check(inherited !== null, 'Reconnect the project before proposing production style.', 409)
      const lookup = (id) => projectFor(root, id)
      makeProposal(data, input, inherited, lookup)
      saveScope(root, data, actor, 'Proposed style changes')
      return publicStyleData(data, inherited, lookup).proposal
    })
  }

  async decide(scope, proposalId, decision) {
    return this.#run((root) => {
      const data = scopeData(root, scope)
      decideProposal(data, proposalId, decision, inheritedStyle(root, data), (id) =>
        projectFor(root, id)
      )
      saveScope(
        root,
        data,
        'user',
        decision === 'approve' ? 'Approved style changes' : 'Dismissed style proposal'
      )
      return {}
    })
  }

  async registerWork(id, relative) {
    check(
      pipelineWork(relative) && !relative.endsWith('/source-masked.mp4'),
      'Unsupported intermediate. Check the pipeline work folder and filename.'
    )
    return this.#run((root) => {
      const project = projectFor(root, id)
      const target = checkedPath(path.join(root, project.folder), relative)
      const info = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false })
      check(
        info?.isFile() && info.nlink === 1n && info.size > 0n,
        'Expected one completed, unlinked pipeline file'
      )
      const file = project.files.find((row) => row.path === relative)
      check(file && file.stamp === fingerprint(info), 'Intermediate changed during registration', 409)
      check(!project.options.some((row) => row.fileId === file.id), 'Graphic options cannot expire')
      if (!file.managed) {
        Object.assign(file, { kind: 'work', managed: true, managedAt: new Date().toISOString() })
        commit(root, project, 'agent', 'Registered temporary work · ' + relative)
      }
      return publicFile(file)
    })
  }

  async cleanup(apply = false, digest, purge) {
    return this.#run((root) => cleanWorkspace(root, apply, digest, purge))
  }
}

function available(root, warnings) {
  const projects = []
  for (const project of readProjects(root, warnings)) {
    try {
      projects.push(reconcile(root, project))
    } catch (error) {
      warnings.push(project.folder + ' · ' + error.message)
    }
  }
  return projects
}

// Preserve the age of already superseded legacy cuts only. New, edited or
// retired drafts are independent and never start another draft's expiry.
function legacyStandalone(file) {
  if (
    file.retired !== undefined ||
    file.kind !== 'draft' ||
    file.managed !== true ||
    file.size === 0 ||
    file.path.split('/').length !== 3
  )
    return false
  if (classify(file.path).mode !== file.mode) return false
  if (file.mode === 'video') return movie.test(file.name)
  return file.mode === 'slides' && /\.pdf$/i.test(file.name)
}

function eligible(project, policy, now, globalProposal) {
  const keep = new Set(project.notes.filter((note) => !note.resolved).map((note) => note.fileId))
  for (const beat of allBeats(project)) for (const id of beat.assets) keep.add(id)
  for (const reference of project.references) if (reference.fileId) keep.add(reference.fileId)
  for (const proposal of [project.proposal, globalProposal]) {
    for (const specimen of proposal?.specimens ?? []) {
      if (specimen.projectId === project.id) keep.add(specimen.fileId)
    }
  }
  const next = new Map()
  const expired = []
  const ordered = [...project.files].sort((a, b) =>
    (a.managedAt ?? a.createdAt).localeCompare(b.managedAt ?? b.createdAt)
  )
  for (const file of ordered.reverse()) {
    let since, days
    if (legacyStandalone(file)) {
      since = next.get(file.mode)
      days = policy.draftDays
      next.set(file.mode, file.managedAt ?? file.createdAt)
    } else if (
      file.kind === 'work' &&
      file.name !== 'source-masked.mp4' &&
      file.managed === true &&
      (file.path.startsWith('Work/') || pipelineWork(file.path))
    ) {
      since = file.managedAt ?? file.createdAt
      days = policy.workDays
    }
    if (!since || keep.has(file.id) || file.pinned) continue
    if (now - Date.parse(since) >= days * 86400000) expired.push(file)
  }
  return expired
}

function canRemove(root, project, file, scheduled = false) {
  check(
    (['draft', 'work'].includes(file.kind) ||
      (scheduled && file.kind === 'asset' && file.path.startsWith('Assets/'))) &&
      classify(file.path, project, file.managed).kind === file.kind,
    'File does not belong to an expiring category'
  )
  const target = checkedPath(path.join(root, project.folder), file.path)
  const info = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false })
  return info?.isFile() && info.nlink === 1n && fingerprint(info) === file.stamp
}

// A staged video stands in for its review version. Bring the draft back when
// the creator retires its last staged copy, and retire it again on restore.
// A draft that a newer draft replaced stays retired.
function followStaging(project, release) {
  if (release.kind !== 'release' || release.mode !== 'video' || !movie.test(release.name)) return
  const source = project.files.find(
    (f) => f.id === release.sourceId && f.kind === 'draft' && f.mode === 'video'
  )
  if (!source || !movie.test(source.name)) return
  if (project.files.some((f) => f.kind === 'draft' && f.previousId === source.id)) return
  if (release.retired) {
    const staged = project.files.some(
      (f) => f.kind === 'release' && f.sourceId === source.id && !f.retired && !f.missing
    )
    if (!source.retired || staged) return
    source.retired = false
    return 'Restored review version'
  }
  if (source.retired) return
  source.retired = true
  return 'Retired review version'
}

function consumptionPlan(root, project, release) {
  check(
    !release.retired &&
      !release.consumed &&
      release.kind === 'release' &&
      release.mode === 'video' &&
      movie.test(release.name),
    'Choose a staged video release'
  )
  const result = cleanupCandidates(project, release, config(root).proposal)
  const files = result.files.filter((file) => canRemove(root, project, file, true))
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        project.id,
        project.revision,
        release.id,
        files.map(({ id, stamp }) => [id, stamp])
      ])
    )
    .digest('hex')
  return {
    files,
    digest,
    blocked: result.blocked,
    bytes: files.reduce((sum, file) => sum + file.size, 0)
  }
}

// An imported or hand-edited production cannot grant itself permission to
// delete files. Only an explicit confirmation in this workspace signs a list.
function cleanupKey(root, create = false) {
  const location = path.join(root, '.storybench', 'cleanup.key')
  const info = fs.lstatSync(location, { throwIfNoEntry: false })
  if (!info) {
    if (!create) return null
    const key = randomBytes(32)
    fs.writeFileSync(location, key, { flag: 'wx', mode: 0o600, flush: true })
    return key
  }
  check(info.isFile() && info.nlink === 1 && info.size === 32, 'Invalid cleanup key')
  return fs.readFileSync(location)
}

function signSchedule(key, project, release, { scheduledAt, dueAt, items }) {
  return createHmac('sha256', key)
    .update(JSON.stringify([project.id, release.id, release.stamp, scheduledAt, dueAt, items]))
    .digest('hex')
}

function cleanWorkspace(root, apply, digest, purge) {
  const { policy, proposal } = config(root)
  const plan = { bytes: 0, items: [], warnings: [] }
  const automatic = digest === 'automatic'
  const key = automatic && cleanupKey(root)
  const retention = !automatic || policy.automatic
  const candidates = []
  const now = Date.now()
  const due = (file) => file.assetCleanup && Date.parse(file.assetCleanup.dueAt) <= now
  const changed = new Map()
  const projects = [...readProjects(root, plan.warnings)]
  const retired = retiredIds(projects)
  // Reserve the entire project through its grace period, even for zero-day
  // retention. Manual file cleanup cannot trigger a project deletion.
  if (apply && automatic && purge !== false) {
    for (const owner of projects) {
      if (!owner.retirement || Date.parse(owner.retirement.dueAt) > now) continue
      try {
        // A production's approval covers only its own folder. The parent
        // and siblings can continue changing during the grace period.
        const parent = owner.productionId && projects.find((p) => p.id === owner.productionId)
        if (owner.productionId) {
          check(
            parent?.projectOnly && !parent.retired && parent.outputIds.includes(owner.id),
            'Reconnect the production to its active project before cleanup.'
          )
          // Publishing the new roster needs write access to the project folder.
          fs.accessSync(checkedPath(root, parent.folder), fs.constants.W_OK)
        }
        const members = parent ? [owner] : projectMembers(owner, projects)
        const { dueAt, signature } = owner.retirement
        check(key, 'Missing cleanup key')
        const approved = retirementPlan(root, members, key, dueAt)
        check(approved.signature === signature, 'Project changed since retirement')
        approved.remove(purge)
        if (parent) {
          check(
            isDeepStrictEqual(parent, projectFor(root, parent.id, false)),
            'Parent project changed during cleanup.'
          )
          parent.outputIds = parent.outputIds.filter((id) => id !== owner.id)
          commit(root, parent, 'system', 'Removed retired production · ' + owner.name)
        }
      } catch (error) {
        plan.warnings.push(owner.folder + ' · ' + error.message)
        if (!fs.existsSync(path.join(root, owner.folder, manifest))) continue
        const current = projectFor(root, owner.id, false)
        if (isDeepStrictEqual(owner, current))
          commit(root, current, 'system', 'Paused cleanup. Restore and retire again to reschedule.')
      }
    }
  }
  for (const project of projects) {
    if (retired.has(project.id) || !(retention || project.files.some(due))) continue
    try {
      reconcile(root, project)
    } catch (error) {
      plan.warnings.push(project.folder + ' · ' + error.message)
      continue
    }
    const reserved = new Set()
    const scheduled = new Map()
    for (const release of project.files) {
      const schedule = release.assetCleanup
      if (!schedule) continue
      for (const item of schedule.items) reserved.add(item.id)
      if (!key || !due(release)) continue
      if (schedule.signature === signSchedule(key, project, release, schedule)) {
        const approved = new Map(schedule.items.map((item) => [item.id, item.stamp]))
        for (const file of cleanupCandidates(project, release, proposal).files) {
          if (approved.get(file.id) === file.stamp) scheduled.set(file.id, file)
        }
      }
      delete release.assetCleanup
      changed.set(project, new Set())
    }
    const expired = retention
      ? eligible(project, policy, now, proposal).filter((file) => !reserved.has(file.id))
      : []
    for (const file of [...expired, ...scheduled.values()]) {
      const approved = scheduled.has(file.id)
      if (!canRemove(root, project, file, approved)) continue
      candidates.push({ project, file, approved })
      plan.items.push({
        projectId: project.id,
        fileId: file.id,
        path: project.folder + '/' + file.path,
        size: file.size
      })
      plan.bytes += file.size
    }
  }
  if (!apply) return plan
  if (digest !== undefined && digest !== 'automatic') {
    const current = createHash('sha256').update(JSON.stringify(plan.items)).digest('hex')
    check(digest === current, 'Cleanup plan changed. Review it again.', 409)
  }
  // Check again immediately before unlinking, never remove a directory.
  // If interrupted mid-sweep, reconciliation accounts for missing files.
  for (const { project, file, approved } of candidates) {
    check(canRemove(root, project, file, approved), 'File changed during cleanup.', 409)
    fs.unlinkSync(path.join(root, project.folder, file.path))
    if (!changed.has(project)) changed.set(project, new Set())
    changed.get(project).add(file.id)
  }
  for (const [project, removed] of changed) {
    project.files = project.files.filter((file) => !removed.has(file.id))
    commit(
      root,
      project,
      digest === 'automatic' ? 'system' : 'user',
      'Cleaned ' + removed.size + ' expired files'
    )
  }
  return plan
}
