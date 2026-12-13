import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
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
import { mode, newProject, patchProject, policy, style, summarize } from './storage-data.js'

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
  return {
    id: randomUUID(),
    path: relative,
    name: path.posix.basename(relative),
    ...classify(relative),
    size: Number(info.size),
    pinned: false,
    managed,
    createdAt: at,
    stamp: fingerprint(info)
  }
}

function publicFile({ stamp, ...file }) {
  return file
}
function publicProject({ history, files, format, ...project }) {
  return { ...project, files: files.map(publicFile) }
}

function commit(root, project, actor, summary) {
  project.revision++
  project.updatedAt = new Date().toISOString()
  project.history.push({ revision: project.revision, actor, summary, at: project.updatedAt })
  writeJSON(path.join(root, project.folder, manifest), project)
}

// A discovery never authorizes deletion. Any external edit also cancels
// earlier authority. Offline changes appear as one event on the next read.
function reconcile(root, project) {
  const seen = new Map()
  for (const { relative, info } of walk(path.join(root, project.folder))) seen.set(relative, info)
  const before = project.files.length
  const at = new Date().toISOString()
  let edited = 0
  let cleared = ''
  project.files = project.files.filter((file) => {
    const info = seen.get(file.path)
    const stamp = info && fingerprint(info)
    if (stamp !== file.stamp && project.choice === file.id) {
      project.choice = null
      cleared = ' · cleared graphic choice · ' + file.name
    }
    if (!info) return false
    seen.delete(file.path)
    if (stamp !== file.stamp) {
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
    project.options = project.options.filter((option) => rows.has(option.fileId))
    for (const beat of project.beats) beat.assets = beat.assets.filter((id) => rows.has(id))
  }
  for (const [relative, info] of seen) project.files.push(fileRecord(relative, info, false, at))
  if (seen.size || removed || edited) {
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
  for (const folder of uniqueNames(folderName(name), fs.readdirSync(root))) {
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
  // Earlier manifests gain these fields in memory until the next edit.
  if (!Object.hasOwn(project, 'options')) project.options = []
  if (!Object.hasOwn(project, 'choice')) project.choice = null
  const { name, brief, template, mode, beats, style, notes, options, choice } = project
  const editable = { name, brief, template, mode, beats, style, notes, options, choice }
  const normalized = { ...project }
  patchProject(normalized, editable)
  check(isDeepStrictEqual(normalized, project), 'Invalid project data')
}

function* readProjects(root, warnings = []) {
  const ids = new Set()
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || !entry.isDirectory()) continue
    const location = path.join(root, entry.name, manifest)
    let project
    try {
      if (!fs.lstatSync(location, { throwIfNoEntry: false })) continue
      project = readJSON(location)
      relativePath(entry.name)
      validateManifest(project)
    } catch (error) {
      warnings.push(entry.name + ' · ' + error.message)
      continue
    }
    check(
      !ids.has(project.id),
      'Duplicate project ID in ' + entry.name + '. Move one copy outside this workspace.'
    )
    ids.add(project.id)
    project.folder = entry.name
    yield project
  }
}

function projectFor(root, id, refresh = true) {
  const project = [...readProjects(root)].find((item) => item.id === id)
  check(project, 'Production not found', 404)
  return refresh ? reconcile(root, project) : project
}

function config(root) {
  const location = path.join(root, '.storybench', 'settings.json')
  if (!fs.lstatSync(location, { throwIfNoEntry: false })) {
    return { style: {}, policy: { workDays: 7, draftDays: 30, automatic: false } }
  }
  const contents = readJSON(location)
  return { style: style(contents.style), policy: policy(contents.policy) }
}

export class Store {
  constructor(root) {
    check(typeof root === 'string' && path.isAbsolute(root), 'Choose an absolute workspace directory')
    fs.mkdirSync(root, { recursive: true })
    this.root = fs.realpathSync(root)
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
      const projects = available(root, warnings).map(publicProject)
      projects.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      return { ...config(root), projects, warnings }
    })
  }

  async configure({ style: nextStyle, policy: nextPolicy }, actor = 'user', expectedStyle) {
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
      return data
    })
  }

  async create(data, actor = 'user') {
    return this.#run((root) => {
      const project = newProject(data)
      project.format = format
      project.folder = createFolder(root, project.name)
      commit(root, project, actor, 'Created ' + project.name)
      return publicProject(project)
    })
  }

  async get(id) {
    return this.#run((root) => publicProject(projectFor(root, id)))
  }

  async update(id, patch, actor = 'user', expectedRevision) {
    return this.#run((root) => {
      const project = projectFor(root, id)
      check(
        expectedRevision === undefined || expectedRevision === project.revision,
        'Production changed. Reload before saving.',
        409
      )
      const before = { ...project }
      patchProject(project, patch)
      commit(root, project, actor, summarize(patch, before, project))
      return publicProject(project)
    })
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
      const project = projectFor(root, id, false)
      const file = lookupFile(project, fileId)
      const absolute = checkedPath(path.join(root, project.folder), file.path)
      check(fs.lstatSync(absolute, { throwIfNoEntry: false })?.isFile(), 'File unavailable', 404)
      return absolute
    })
  }

  async addFile(id, { name, kind, mode: medium }, source, actor = 'user') {
    const options = this.#run((root) => {
      const project = projectFor(root, id, false)
      const relative = destination(kind, medium ?? project.mode)
      const folder = path.join(root, project.folder)
      const dir = relative.split('/').reduce(directory, folder)
      const local = typeof source === 'string'
      if (local) {
        check(
          path.isAbsolute(source) && fs.lstatSync(source).isFile(),
          'Expected an absolute local file'
        )
        const absolute = fs.realpathSync(source)
        name ??= path.basename(absolute)
        if (absolute.startsWith(dir + path.sep) && path.basename(absolute) === name) {
          const existing = path.relative(folder, absolute).split(path.sep).join('/')
          checkedPath(folder, existing)
          reconcile(root, project)
          const file = project.files.find((row) => row.path === existing)
          check(file, 'Could not register file')
          if (!file.managed) {
            file.managed = true
            file.managedAt = new Date().toISOString()
            commit(root, project, actor, 'Registered ' + file.name)
          }
          return { existing: publicFile(file) }
        }
      }
      return { name: fileName(name), dir, relative, local }
    })
    if (options.existing) return options.existing

    // Stream large files outside the metadata transaction. Hidden partial
    // downloads cannot appear in the UI or in a cleanup preview.
    const { dir, relative } = options
    const tmp = path.join(dir, '.' + randomUUID() + '.part')
    try {
      await pipeline(
        options.local ? fs.createReadStream(source) : source,
        fs.createWriteStream(tmp, { flags: 'wx', flush: true })
      )
      return this.#run((root) => {
        const project = projectFor(root, id)
        check(
          checkedPath(path.join(root, project.folder), relative) === dir,
          'Production moved during upload',
          409
        )
        for (const candidate of uniqueNames(
          options.name,
          fs.readdirSync(dir),
          path.extname(options.name)
        )) {
          const target = path.join(dir, candidate)
          try {
            fs.linkSync(tmp, target)
          } catch (error) {
            if (error.code === 'EEXIST') continue
            throw error
          }
          fs.unlinkSync(tmp)
          const info = fs.lstatSync(target, { bigint: true })
          const file = fileRecord(relative + '/' + candidate, info, true, new Date().toISOString())
          project.files.push(file)
          commit(root, project, actor, 'Added ' + kind + ' · ' + candidate)
          return publicFile(file)
        }
      })
    } finally {
      fs.rmSync(tmp, { force: true })
    }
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

// A group of slide images can itself be a deck. Never guess which images
// supersede which. Only standalone drafts registered in order are candidates.
function standalone(file) {
  if (
    file.kind !== 'draft' ||
    file.managed !== true ||
    file.size === 0 ||
    file.path.split('/').length !== 3
  )
    return false
  if (classify(file.path).mode !== file.mode) return false
  if (file.mode === 'video') return /\.(mp4|mov|webm|mkv|m4v)$/i.test(file.name)
  return file.mode === 'slides' && /\.pdf$/i.test(file.name)
}

function eligible(project, policy, now) {
  const keep = new Set(project.notes.filter((note) => !note.resolved).map((note) => note.fileId))
  for (const beat of project.beats) for (const id of beat.assets) keep.add(id)
  const next = new Map()
  const expired = []
  const ordered = [...project.files].sort((a, b) =>
    (a.managedAt ?? a.createdAt).localeCompare(b.managedAt ?? b.createdAt)
  )
  for (const file of ordered.reverse()) {
    let since, days
    if (standalone(file)) {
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

function canRemove(root, project, file) {
  check(
    ['draft', 'work'].includes(file.kind) && classify(file.path, file.managed).kind === file.kind,
    'File does not belong to an expiring category'
  )
  const target = checkedPath(path.join(root, project.folder), file.path)
  const info = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false })
  return info?.isFile() && info.nlink === 1n && fingerprint(info) === file.stamp
}

function cleanWorkspace(root, apply, digest) {
  const { policy } = config(root)
  const plan = { bytes: 0, items: [], warnings: [] }
  if (digest === 'automatic' && !policy.automatic) return plan
  const candidates = []
  const now = Date.now()
  for (const project of available(root, plan.warnings)) {
    for (const file of eligible(project, policy, now)) {
      if (!canRemove(root, project, file)) continue
      candidates.push({ project, file })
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
  const changed = new Map()
  for (const { project, file } of candidates) {
    check(canRemove(root, project, file), 'File changed during cleanup.', 409)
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
