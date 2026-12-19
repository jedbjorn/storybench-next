import fs from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import {
  check,
  directory,
  fileName,
  fingerprint,
  readJSON,
  relativePath,
  writeJSON
} from './storage-files.js'

const maxFiles = 500
const stageAge = 6 * 3600000
export const requestAge = 24 * 3600000

const key = (info) => info.dev + ':' + info.ino

// Identify folders by device and inode, so links, bind mounts and spelling
// differences can't disguise the workspace or the home folder.
function lineage(start) {
  const keys = new Set()
  let dir = path.resolve(start)
  for (;;) {
    const info = fs.statSync(dir, { bigint: true, throwIfNoEntry: false })
    if (info) keys.add(key(info))
    const up = path.dirname(dir)
    if (up === dir) return keys
    dir = up
  }
}

// Another account that can rename entries in a folder could swap a file
// between the check and the move. Shared folders are safe with the sticky bit.
// With umask 002 and user-private groups (Ubuntu, Debian, Fedora) ordinary
// folders are group-writable by a group only this user belongs to.
function unsafeFolder(info) {
  if (!process.getuid) return ''
  const sticky = (info.mode & 0o1000n) !== 0n
  const privateGroup = process.getgid() === process.getuid() && info.gid === BigInt(process.getgid())
  if (!sticky && (info.mode & 0o002n) !== 0n) return 'writable by others'
  if (!sticky && (info.mode & 0o020n) !== 0n && !privateGroup) return 'writable by its group'
  if (info.uid !== BigInt(process.getuid()) && info.uid !== 0n) return 'owned by another user'
  return ''
}

function writable(dir) {
  try {
    fs.accessSync(dir, fs.constants.W_OK)
    return true
  } catch {
    return false
  }
}

function checkParents(absolute) {
  let dir = path.dirname(absolute)
  for (;;) {
    const problem = unsafeFolder(fs.statSync(dir, { bigint: true }))
    check(!problem, `Unsafe folder · ${dir} is ${problem}`)
    const up = path.dirname(dir)
    if (up === dir) return
    dir = up
  }
}

function sourceFile(absolute, info, sub, top) {
  check(info.isFile(), 'Import regular files or folders only · ' + absolute)
  // A second hard link means another name still holds the data. Removing ours
  // would free nothing and could break someone else's file.
  check(info.nlink === 1n, 'File has other hard links · ' + absolute)
  if (process.getuid) check(info.uid === BigInt(process.getuid()), 'You do not own ' + absolute)
  relativePath(sub)
  fileName(path.posix.basename(sub))
  return {
    source: absolute,
    sub,
    top,
    size: Number(info.size),
    stamp: fingerprint(info),
    // Without write access the original can't be removed. Copy it, so the
    // kept original never shares its data with the workspace copy.
    removable: writable(path.dirname(absolute)),
    dev: info.dev,
    ino: info.ino,
    mtimeNs: info.mtimeNs
  }
}

// Resolve the selection without changing anything. A folder contributes its
// visible files and keeps its own name and layout below the destination.
// Entries a folder can't contribute are listed in skipped with a reason.
export function planImport(root, paths, limit = maxFiles) {
  check(Array.isArray(paths) && paths.length, 'Choose files to import.')
  const workspace = key(fs.statSync(root, { bigint: true }))
  const aboveWorkspace = lineage(root)
  const aboveHome = lineage(homedir())
  const items = []
  const skipped = []
  const seen = new Set()
  function add(item) {
    const id = key(item)
    if (seen.has(id)) return
    check(items.length < limit, `Import up to ${limit} files at a time.`)
    seen.add(id)
    items.push(item)
  }
  function folder(dir, sub, top) {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    entries.sort((a, b) => (a.name < b.name ? -1 : 1))
    for (const entry of entries) {
      const absolute = path.join(dir, entry.name)
      const skip = (reason) => skipped.push({ from: absolute, reason })
      if (entry.name.startsWith('.')) {
        skip('hidden')
        continue
      }
      const info = fs.lstatSync(absolute, { bigint: true, throwIfNoEntry: false })
      if (!info) continue
      if (info.isSymbolicLink()) skip('link')
      else if (info.isDirectory()) {
        const problem = unsafeFolder(info)
        if (key(info) === workspace) skip('the workspace')
        else if (problem) skip('folder ' + problem)
        else folder(absolute, sub + '/' + entry.name, top)
      } else if (info.isFile()) {
        check(items.length < limit, `Import up to ${limit} files at a time.`)
        let item
        try {
          item = sourceFile(absolute, info, sub + '/' + entry.name, top)
        } catch (error) {
          skip(error.message)
          continue
        }
        add(item)
      } else skip('not a regular file')
    }
  }
  for (const value of paths) {
    check(typeof value === 'string' && path.isAbsolute(value), 'Use absolute local paths.')
    const absolute = path.resolve(value)
    // Hidden folders hold settings and app data, not recordings.
    check(
      !absolute.split(path.sep).some((part) => part.startsWith('.')),
      'Refusing hidden path · ' + absolute
    )
    const info = fs.lstatSync(absolute, { bigint: true, throwIfNoEntry: false })
    check(info, 'Not found · ' + absolute, 404)
    check(!info.isSymbolicLink(), 'Refusing symbolic link · ' + absolute)
    check(
      key(info) !== workspace && !lineage(path.dirname(absolute)).has(workspace),
      'Choose files outside the workspace.'
    )
    checkParents(absolute)
    const name = path.basename(absolute)
    if (info.isDirectory()) {
      check(!aboveWorkspace.has(key(info)), 'Choose a folder outside the workspace.')
      check(!aboveHome.has(key(info)), 'Choose a specific folder, not your home folder.')
      const problem = unsafeFolder(info)
      check(!problem, `Unsafe folder · ${absolute} is ${problem}`)
      folder(absolute, name, absolute)
    } else add(sourceFile(absolute, info, name, null))
  }
  check(items.length, 'The selected folders have no files to import.')
  return { items, skipped, bytes: items.reduce((sum, item) => sum + item.size, 0) }
}

async function digest(file) {
  const hash = createHash('sha256')
  await pipeline(fs.createReadStream(file), hash)
  return hash.digest('hex')
}

// copyFile keeps a read-only source's mode, and Windows flushes only through a
// handle opened for writing.
function syncFile(file) {
  fs.chmodSync(file, 0o644)
  const fd = fs.openSync(file, 'r+')
  try {
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

function syncFolder(dir) {
  if (process.platform === 'win32') return
  const fd = fs.openSync(dir, 'r')
  try {
    fs.fsyncSync(fd)
  } catch (error) {
    // Some macOS volumes can flush a file but not its enclosing directory.
    if (process.platform !== 'darwin' || !['EINVAL', 'ENOTSUP'].includes(error.code)) throw error
  } finally {
    fs.closeSync(fd)
  }
}

function unchanged(item) {
  const info = fs.lstatSync(item.source, { bigint: true, throwIfNoEntry: false })
  return info?.isFile() && fingerprint(info) === item.stamp
}

// Stages older than any real import are leftovers from a crash. Other
// processes may be staging right now, so only old entries go.
export function sweepStages(base, now = Date.now()) {
  for (const name of fs.readdirSync(base)) {
    if (!name.startsWith('stage-')) continue
    const target = path.join(base, name)
    const info = fs.lstatSync(target, { throwIfNoEntry: false })
    if (info?.isDirectory() && now - info.mtimeMs > stageAge)
      fs.rmSync(target, { recursive: true, force: true })
  }
}

// Stage every file in a private folder on the workspace's filesystem. On the
// same filesystem the stage is a second link to the original inode.
export async function stageImport(root, plan, { copyOnly = false, afterCopy } = {}) {
  const base = directory(directory(root, '.storybench'), 'import')
  sweepStages(base)
  const stage = fs.mkdtempSync(path.join(base, 'stage-'))
  const device = fs.statSync(stage, { bigint: true }).dev
  try {
    const rows = []
    for (const [index, item] of plan.items.entries()) {
      check(unchanged(item), 'File changed during import · ' + item.source, 409)
      const tmp = path.join(stage, String(index))
      const row = { ...item, tmp, name: path.posix.basename(item.sub), method: 'moved' }
      rows.push(row)
      let linked = false
      if (!copyOnly && item.removable && item.dev === device) {
        try {
          fs.linkSync(item.source, tmp)
          linked = true
        } catch (error) {
          if (!['EXDEV', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error
        }
      }
      if (linked) {
        const info = fs.lstatSync(tmp, { bigint: true })
        check(
          info.isFile() &&
            info.dev === item.dev &&
            info.ino === item.ino &&
            info.size === BigInt(item.size) &&
            info.mtimeNs === item.mtimeNs,
          'File changed during import · ' + item.source,
          409
        )
        continue
      }
      row.method = 'copied'
      fs.copyFileSync(item.source, tmp, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE)
      syncFile(tmp)
      await afterCopy?.(tmp)
      check(fs.statSync(tmp).size === item.size, 'Copy is incomplete · ' + item.source, 409)
      check(
        (await digest(tmp)) === (await digest(item.source)) && unchanged(item),
        'Copy does not match the original · ' + item.source,
        409
      )
    }
    return { stage, rows }
  } catch (error) {
    fs.rmSync(stage, { recursive: true, force: true })
    throw error
  }
}

// Called inside the workspace lock after the manifest lists the new copy.
export function removeOriginal(row) {
  try {
    const info = fs.lstatSync(row.source, { bigint: true, throwIfNoEntry: false })
    if (!info) return { removed: true, warning: 'Original already moved' }
    if (!row.removable) return { removed: false, warning: 'Original kept · its folder is read-only' }
    if (row.method === 'moved') {
      const target = fs.lstatSync(row.target, { bigint: true })
      check(
        info.isFile() && info.dev === target.dev && info.ino === target.ino,
        'Original changed during import'
      )
    } else {
      check(info.isFile() && fingerprint(info) === row.stamp, 'Original changed during import')
      // The new name must survive a power cut before the only other copy goes.
      syncFolder(path.dirname(row.target))
    }
    fs.unlinkSync(row.source)
    return { removed: true }
  } catch (error) {
    if (error.code === 'ENOENT') return { removed: true, warning: 'Original already moved' }
    return { removed: false, warning: 'Original kept · ' + error.message }
  }
}

// Only folders this import emptied by moving a file out, deepest first, and
// never the folder the creator chose.
export function removeEmptyFolders(rows) {
  const candidates = new Set()
  for (const row of rows) {
    if (!row.removed || !row.top) continue
    let dir = path.dirname(row.source)
    while (dir !== row.top && dir.startsWith(row.top + path.sep)) {
      candidates.add(dir)
      dir = path.dirname(dir)
    }
  }
  const deepest = [...candidates].sort((a, b) => b.split(path.sep).length - a.split(path.sep).length)
  for (const dir of deepest) {
    try {
      fs.rmdirSync(dir)
    } catch {
      // Still holds something.
    }
  }
}

// Agent requests wait on disk until the creator approves or dismisses them in
// Storybench. Approval replans and must match the files listed here.
function requestFolder(root) {
  return directory(directory(root, '.storybench'), 'import-requests')
}
const requestId = (value) => typeof value === 'string' && /^[0-9a-f-]{36}$/.test(value)

export function saveRequest(root, projectId, paths, folder, plan) {
  const request = {
    id: randomUUID(),
    projectId,
    paths,
    ...(folder && { folder }),
    files: plan.items.map(({ source, sub, size }) => ({ from: source, name: sub, size })),
    skipped: plan.skipped,
    bytes: plan.bytes,
    createdAt: new Date().toISOString()
  }
  writeJSON(path.join(requestFolder(root), request.id + '.json'), request)
  return request
}

export function listRequests(root, projectId, now = Date.now()) {
  const dir = requestFolder(root)
  const requests = []
  for (const name of fs.readdirSync(dir)) {
    if (!requestId(name.slice(0, -5)) || !name.endsWith('.json')) continue
    const target = path.join(dir, name)
    let request
    try {
      request = readJSON(target)
    } catch {
      continue
    }
    if (!(now - Date.parse(request.createdAt) < requestAge)) {
      fs.rmSync(target, { force: true })
      continue
    }
    if (request.projectId === projectId) requests.push(request)
  }
  return requests.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

// One use: the request file is gone before any file moves. A request for
// another production stays untouched.
export function takeRequest(root, projectId, id) {
  check(requestId(id), 'Import request not found', 404)
  const target = path.join(requestFolder(root), id + '.json')
  let request
  try {
    request = readJSON(target)
  } catch {
    check(false, 'Import request not found', 404)
  }
  check(request.projectId === projectId, 'Import request not found', 404)
  try {
    fs.unlinkSync(target)
  } catch {
    check(false, 'Import request not found', 404)
  }
  check(Date.now() - Date.parse(request.createdAt) < requestAge, 'This import request expired.', 410)
  return request
}

// The creator approved exactly these files. Anything added, removed or
// resized since then needs a fresh request.
export function checkApproved(plan, files) {
  const approved = new Map(files.map((file) => [file.from, file.size]))
  check(
    plan.items.length === approved.size &&
      plan.items.every((item) => approved.get(item.source) === item.size),
    'Files changed since the agent asked. Ask for a new import.',
    409
  )
}
