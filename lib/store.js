import fs from 'node:fs'
import { deckArchive } from './deck-archive.js'
import { deckFiles, verifyDeck } from './deck-host.js'
import { decideArc } from './arc-store.js'
import { browserArcs } from './arc-flow.js'
import { LibraryIndex } from './library-index.js'
import { summarizeLibraryProject, indexFiles } from './library-summary.js'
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
  writeJSON,
  writeText
} from './storage-files.js'
import { mode, newProject, patchProject, policy, string, style, summarize } from './storage-data.js'
import {
  checkReleaseUpdate,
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

function classify(relative, managed = false) {
  if (managed && pipelineWork(relative)) return { kind: 'work', mode: null }
  const [base, sub] = relative.split('/')
  const kind = Object.keys(directories).find((key) => directories[key] === base) ?? 'asset'
  const medium = ['draft', 'release'].includes(kind)
    ? Object.keys(modes).find((key) => modes[key] === sub)
    : null
  return { kind, mode: medium ?? null }
}

function fileRecord(relative, info, managed, at) {
  const type = classify(relative)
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
function publicProject(root, { history, files, format, ...project }) {
  const inherited = project.proposal ? config(root).style : undefined
  return {
    ...project,
    files: files.map(publicFile),
    ...publicStyleData({ ...project, files }, inherited)
  }
}

function commit(root, project, actor, summary) {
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
  writeJSON(path.join(root, project.folder, manifest), project)
}

// A discovery never authorizes deletion. Any external edit also cancels
// earlier authority. Offline changes appear as one event on the next read.
function reconcile(root, project, observe) {
  const seen = new Map()
  for (const { relative, info } of walk(path.join(root, project.folder), '', observe))
    seen.set(relative, info)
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
      Object.assign(file, classify(file.path), {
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
    for (const beat of project.beats) beat.assets = beat.assets.filter((id) => rows.has(id))
  }
  for (const [relative, info] of seen) project.files.push(fileRecord(relative, info, false, at))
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
  if (seen.size || removed || edited || referenceChanges) {
    commit(
      root,
      project,
      'system',
      'On disk · ' + seen.size + ' added, ' + edited + ' changed, ' + removed + ' missing' + cleared
    )
  }
  return project
}

function lookupFile(project, fileId) {
  const file = project.files.find((f) => f.id === fileId)
  check(file, 'File not found', 404)
  return file
}

function createFolder(root, name) {
  for (const folder of uniqueNames(folderName(name), [referenceFolder, ...fs.readdirSync(root)])) {
    const dir = path.join(root, folder)
    try {
      fs.mkdirSync(dir)
    } catch (error) {
      if (error.code === 'EEXIST') continue
      throw error
    }
    for (const kind of Object.keys(directories)) {
      const sub = directory(dir, directories[kind])
      if (kind === 'draft' || kind === 'release') {
        for (const medium of Object.values(modes)) directory(sub, medium)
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
    const expected = classify(relativePath(file?.path), file.managed)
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
    project.notes.every((note) => validID(note?.fileId) && timestamp(note.createdAt)),
    'Invalid review target'
  )
  validateDeliverables(project)
  // Earlier manifests gain these fields in memory until the next edit.
  if (!Object.hasOwn(project, 'options')) project.options = []
  if (!Object.hasOwn(project, 'choice')) project.choice = null
  discardLegacyRouting(project)
  if (project.productionId !== undefined)
    check(validID(project.productionId) && project.productionId !== project.id, 'Invalid output parent')
  if (project.outputIds !== undefined || project.productionName !== undefined) {
    check(
      !project.productionId &&
        Array.isArray(project.outputIds) &&
        project.outputIds.every((id) => validID(id) && id !== project.id) &&
        new Set(project.outputIds).size === project.outputIds.length,
      'Invalid output membership'
    )
    string(project.productionName, 'Production name', 140, true)
  }
  const { name, brief, template, mode, beats, style, notes, options, choice } = project
  const editable = { name, brief, template, mode, beats, style, notes, options, choice }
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
  check(primary.outputIds?.includes(output.id), 'Output is missing its production link.', 409)
  return primary
}

export function sharedScope(folder, projectId) {
  const location = path.join(folder, manifest)
  check(fs.lstatSync(location, { throwIfNoEntry: false })?.isFile(), 'Output folder unavailable.', 404)
  const data = readJSON(location)
  check(data.id === projectId, 'Output changed. Reopen it before continuing.', 409)
  if (!data.productionId) return { folder, projectId }
  const root = path.dirname(folder)
  const primary = primaryFor(root, data)
  return { folder: checkedPath(root, primary.folder), projectId: primary.id }
}

function outputSiblings(root, primary, output) {
  const members = new Set([primary.id, ...primary.outputIds])
  const existing = [...readProjects(root)].filter((p) => members.has(p.id))
  const key = (name) => name.normalize('NFC').toLowerCase()
  check(
    !existing.some((p) => p.id !== output.id && key(p.name) === key(output.name)),
    'Choose a unique output name.'
  )
  return existing
}

function groupOutputs(projects, warnings) {
  const byId = new Map(projects.map((p) => [p.id, p]))
  for (const p of projects) {
    if (!p.outputIds) continue
    const outputs = [p]
    for (const id of p.outputIds) {
      const item = byId.get(id)
      if (item?.productionId === p.id) outputs.push(item)
      else warnings.push(p.name + ' · An output folder is missing or disconnected.')
    }
    const production = {
      id: p.id,
      name: p.productionName,
      outputs: outputs.map(({ id, name }) => ({ id, name }))
    }
    for (const item of outputs) item.production = production
  }
  for (const p of projects)
    if (p.productionId && !p.production)
      warnings.push(
        p.name + ' · Restore the original production folder to reconnect creative decisions.'
      )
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
  const file = fileRecord(relative, info, true, new Date().toISOString())
  project.files.push(file)
  return file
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
      syncPackage(folder, project, file, stage)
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

// Only rewrite our own unmodified text files. Images and captions are
// independent copies. Replacing a selection never deletes the previous file.
function syncPackage(folder, project, file, dir, patch) {
  const copy = (id) => {
    const asset = lookupFile(project, id)
    if (asset.kind === 'release') return id
    const tmp = path.join(dir, '.' + randomUUID() + '.part')
    try {
      fs.copyFileSync(checkedPath(folder, asset.path), tmp, fs.constants.COPYFILE_EXCL)
      const name = publishUpload(tmp, dir, fileName(asset.name))
      const member = registerCopy(folder, project, path.join(dir, name))
      if (file.thumbnailIds?.includes(id)) member.thumbnailSourceId = id
      if (file.captionId === id) member.captionSourceId = id
      return member.id
    } finally {
      fs.rmSync(tmp, { force: true })
    }
  }
  const updates = []
  for (const key of ['titles', 'description']) {
    if (patch && !Object.hasOwn(patch, key) && !(key === 'titles' && Object.hasOwn(patch, 'title')))
      continue
    const target = path.join(dir, key + '.txt')
    const previous = file[key + 'Id'] && lookupFile(project, file[key + 'Id'])
    const info = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false })
    check(
      previous
        ? previous.managed && info?.isFile() && info.nlink === 1n && previous.stamp === fingerprint(info)
        : !info,
      key + '.txt was changed outside Storybench. Move it aside before updating.',
      409
    )
    const text =
      key === 'titles'
        ? [...new Set([file.title || file.name, ...(file.titles ?? [])])].join('\n')
        : (file.description ?? '')
    updates.push({ key, target, previous, text })
  }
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
  for (const { key, target, previous, text } of updates) {
    if (previous) {
      if (fs.readFileSync(target, 'utf8') === text) continue
      writeText(target, text)
      const info = fs.lstatSync(target, { bigint: true })
      Object.assign(previous, {
        stamp: fingerprint(info),
        size: Number(info.size),
        changedAt: new Date().toISOString()
      })
    } else {
      fs.writeFileSync(target, text, { flag: 'wx', flush: true })
      file[key + 'Id'] = registerCopy(folder, project, target).id
    }
  }
}

export class Store {
  #index
  #media = new Map()
  close() {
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

  async search(query) {
    check(
      typeof query === 'string' && query.length <= 512 && !query.includes('\0'),
      'Enter a shorter search'
    )
    return this.#catalog('', query)
  }

  async catalog(selected = '') {
    return this.#catalog(selected)
  }

  #catalog(selected, query) {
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
          for (const p of all)
            for (const { search, ...file } of indexFiles(p))
              if (term && search.includes(term)) {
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
      const specimens = [
        ...(settings.proposal?.specimens || []),
        ...(projects.find((p) => p.id === selected)?.proposal?.specimens || [])
      ]
      for (const row of projects) {
        if (row.id === selected || !specimens.some((item) => item.projectId === row.id)) continue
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
      const project = newProject(data)
      project.format = format
      project.folder = createFolder(root, project.name)
      commit(root, project, actor, 'Created ' + project.name)
      return publicProject(root, project)
    })
  }

  async createOutput(id, { name }) {
    return this.#run((root) => {
      const current = projectFor(root, id, false)
      const primary = primaryFor(root, current)
      const next = newProject({ name, mode: current.mode, template: primary.template })
      next.beats = []
      next.style = { ...primary.style }
      next.productionId = primary.id
      next.format = format
      primary.productionName ??= primary.name
      primary.outputIds ??= []
      const existing = outputSiblings(root, primary, next)
      next.folder = createFolder(root, primary.productionName + ' - ' + next.name)
      commit(root, next, 'user', 'Created output ' + next.name)
      primary.outputIds.push(next.id)
      try {
        commit(root, primary, 'user', 'Added output ' + next.name)
      } catch (error) {
        // A directory sync can fail after rename. Only unpublish our own
        // new, unmodified manifest if the primary link did not reach disk.
        const child = path.join(root, next.folder, manifest)
        const owner = readJSON(path.join(root, primary.folder, manifest))
        if (!owner.outputIds?.includes(next.id) && isDeepStrictEqual(readJSON(child), next))
          fs.unlinkSync(child)
        throw error
      }
      return groupOutputs(
        [primary, ...existing.filter((p) => p.id !== primary.id), publicProject(root, next)],
        []
      ).at(-1)
    })
  }

  async renameProduction(id, { name, previous }) {
    return this.#run((root) => {
      const primary = primaryFor(root, projectFor(root, id, false))
      check(
        primary.outputIds && previous === primary.productionName,
        'Production changed. Reload before renaming.',
        409
      )
      primary.productionName = string(name, 'Production name', 140, true)
      commit(root, primary, 'user', 'Renamed production to ' + primary.productionName)
      return { id: primary.id, name: primary.productionName }
    })
  }

  async decideArc(id, data) {
    return this.#run((root) => {
      const project = projectFor(root, id)
      const state = decideArc(checkedPath(root, project.folder), id, data, project, (beats, title) => {
        patchProject(project, { beats })
        commit(root, project, 'user', 'Applied story arc · ' + title)
      })
      return browserArcs(state, project)
    })
  }

  async createSample() {
    return this.#run((root) => {
      const sample = fileURLToPath(new URL('../examples/line-atlas/', import.meta.url))
      const spec = readJSON(path.join(sample, 'source', 'deck.json'))
      const project = newProject({
        name: 'The Tideglass Line',
        template: 'presentation',
        brief:
          'Take the audience on the first coastal train of the morning. Let the pictures reveal the journey one detail at a time.'
      })
      const beats = spec.slides.map((s) => ({
        title: s.title,
        body: s.heading.replaceAll('*', '').replaceAll('\n', ' '),
        speakerNotes: s.notes.join('\n\n'),
        visualIdea: s.alt + '\n' + s.stages.join(' → ')
      }))
      patchProject(project, { beats })
      project.format = format
      project.folder = createFolder(root, project.name)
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
        project.files.push(fileRecord(relative, info, false, at))
      commit(root, project, 'user', 'Created sample presentation')
      return publicProject(root, project)
    })
  }

  // Timeline queries validate their own inputs. Avoid walking every draft
  // and media directory on each lookup of a word or cut.
  projectFolder(id) {
    return this.#run((root) => checkedPath(root, projectFor(root, id, false).folder))
  }

  async get(id) {
    return this.#run((root) => {
      const project = projectFor(root, id)
      const result = publicProject(root, project)
      if (project.productionId) {
        try {
          result.productionName = primaryFor(root, project).productionName
        } catch (error) {
          // A disconnected output remains usable. Shared reads and writes
          // still require a reciprocal link and cannot silently fork history.
          if (![404, 409].includes(error.status)) throw error
          result.disconnected = true
        }
      }
      return result
    })
  }

  async update(id, patch, actor = 'user', expectedRevision) {
    return this.#run((root) => {
      const project = currentProject(root, id, expectedRevision)
      const before = { ...project }
      patchProject(project, patch)
      if (project.name !== before.name && (project.productionId || project.outputIds))
        outputSiblings(root, primaryFor(root, project), project)
      commit(root, project, actor, summarize(patch, before, project))
      return publicProject(root, project)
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

  async deliverable(id, fileId, patch, actor = 'user', expectedRevision) {
    return this.#editFile(id, fileId, patch, actor, expectedRevision, false)
  }

  async updateRelease(id, fileId, patch, revision) {
    check(Number.isSafeInteger(revision), 'Read the current revision before updating a release')
    return this.#editFile(id, fileId, patch, 'agent', revision, true)
  }

  #editFile(id, fileId, patch, actor, expectedRevision, publishing) {
    return this.#run((root) => {
      const project = currentProject(root, id, expectedRevision)
      const file = lookupFile(project, fileId)
      if (publishing) checkReleaseUpdate(file, patch)
      else check(actor === 'user' || file.kind === 'draft', 'Only the creator can update releases')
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
      const summary = editDeliverable(project, file, patch)
      if (!file.consumed) delete file.assetCleanup
      if ((file.sourceId || file.packaged) && file.mode === 'video' && movie.test(file.name)) {
        const folder = path.join(root, project.folder)
        syncPackage(folder, project, file, path.dirname(checkedPath(folder, file.path)), patch)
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
        original.retired = false
        commit(root, project, 'user', 'Copied to Release · ' + file.name)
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

  async addFile(id, { name, kind, mode: medium }, source, actor = 'user') {
    const options = this.#run((root) => {
      const project = projectFor(root, id, false)
      medium ??= project.mode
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
      const inherited = data.id ? config(root).style : undefined
      const lookup = (id) => projectFor(root, id)
      makeProposal(data, input, inherited, lookup)
      saveScope(root, data, actor, 'Proposed style changes')
      return publicStyleData(data, inherited, lookup).proposal
    })
  }

  async decide(scope, proposalId, decision) {
    return this.#run((root) => {
      const data = scopeData(root, scope)
      decideProposal(data, proposalId, decision, data.id ? config(root).style : undefined, (id) =>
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
      pipelineWork(relative),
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

  async cleanup(apply = false, digest) {
    return this.#run((root) => cleanWorkspace(root, apply, digest))
  }
}

function available(root, warnings, include = () => true) {
  const projects = []
  for (const project of readProjects(root, warnings)) {
    if (!include(project)) continue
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
  for (const beat of project.beats) for (const id of beat.assets) keep.add(id)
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
      classify(file.path, file.managed).kind === file.kind,
    'File does not belong to an expiring category'
  )
  const target = checkedPath(path.join(root, project.folder), file.path)
  const info = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false })
  return info?.isFile() && info.nlink === 1n && fingerprint(info) === file.stamp
}

function consumptionPlan(root, project, release) {
  check(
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

function cleanWorkspace(root, apply, digest) {
  const { policy, proposal } = config(root)
  const plan = { bytes: 0, items: [], warnings: [] }
  const automatic = digest === 'automatic'
  const key = automatic && cleanupKey(root)
  const retention = !automatic || policy.automatic
  if (!retention && !key) return plan
  const candidates = []
  const now = Date.now()
  const due = (file) => file.assetCleanup && Date.parse(file.assetCleanup.dueAt) <= now
  const changed = new Map()
  for (const project of available(root, plan.warnings, (p) => retention || p.files.some(due))) {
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
