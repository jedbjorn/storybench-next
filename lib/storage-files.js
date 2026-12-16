import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

export function check(condition, message, status = 400) {
  if (!condition) throw Object.assign(new Error(message), { status, statusCode: status })
}

// Relative POSIX paths are the on-disk interchange format, even after moving
// the workspace to another operating system. Never follow a project symlink.
export function relativePath(value) {
  check(
    typeof value === 'string' &&
      value.length &&
      !/[\\:<>"|?*\x00-\x1f]/.test(value) &&
      value.split('/').every((part) => part && !part.startsWith('.') && windowsComponent(part)),
    'Invalid workspace path'
  )
  return value
}

export function checkedPath(base, relative) {
  let target = base
  for (const part of relativePath(relative).split('/')) {
    target = path.join(target, part)
    check(!fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink(), 'Refusing symbolic link')
  }
  return target
}

export function directory(base, name) {
  const target = path.join(base, name)
  if (!fs.lstatSync(target, { throwIfNoEntry: false })) {
    try {
      fs.mkdirSync(target)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
  check(fs.lstatSync(target).isDirectory(), 'Expected a real directory at ' + target)
  return target
}

// All participants (UI, sweep and separate stdio MCP sessions) serialize
// short synchronous metadata changes. The lock database is only a mutex.
// A crashed process releases its lock without stale lockfiles or PID guesses.
export function locked(lockFile, operation) {
  const stat = fs.lstatSync(lockFile, { throwIfNoEntry: false })
  check(!stat || (stat.isFile() && stat.nlink === 1), 'Invalid workspace lock')
  const db = new DatabaseSync(lockFile)
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN IMMEDIATE')
    return operation()
  } finally {
    db.close()
  }
}

export function writeJSON(target, value) {
  writeText(target, JSON.stringify(value, null, 2) + '\n')
}

export function writeText(target, value, mode) {
  const tmp = target + '.' + randomUUID() + '.tmp'
  fs.writeFileSync(tmp, value, { flag: 'wx', flush: true, mode })
  try {
    fs.renameSync(tmp, target)
    if (process.platform !== 'win32') {
      const fd = fs.openSync(path.dirname(target), 'r')
      try {
        fs.fsyncSync(fd)
      } catch (error) {
        // Some macOS volumes can flush the file but not its enclosing directory.
        if (process.platform !== 'darwin' || !['EINVAL', 'ENOTSUP'].includes(error.code)) throw error
      } finally {
        fs.closeSync(fd)
      }
    }
  } finally {
    fs.rmSync(tmp, { force: true })
  }
}

export function readJSON(target) {
  check(fs.lstatSync(target).isFile(), 'Invalid metadata file')
  return JSON.parse(fs.readFileSync(target, 'utf8'))
}

// Generated directory names stay recognizable and work when copied to
// case-insensitive drives. The project ID never depends on its folder name.
const reserved = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(\..*)?$/i
const windowsComponent = (name) =>
  process.platform !== 'win32' || (!/[. ]$/.test(name) && !reserved.test(name))
export function folderName(name) {
  let base =
    name
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
      .replace(/\s+/g, ' ')
      .replace(/^[. ]+|[. ]+$/g, '') || 'Untitled'
  while (Buffer.byteLength(base) > 190) base = [...base].slice(0, -1).join('')
  base = base.replace(/[. ]+$/g, '')
  return reserved.test(base) ? '_' + base : base
}

export function fileName(name) {
  check(
    typeof name === 'string' &&
      !/^[. ]|[<>:"/\\|?*\x00-\x1f]|[. ]$/.test(name) &&
      name.length &&
      Buffer.byteLength(name) <= 235 &&
      !reserved.test(name),
    'Use a plain file name without path separators or reserved characters'
  )
  return name
}

export function* uniqueNames(name, entries, extension = '') {
  const key = (entry) => entry.normalize('NFC').toLowerCase()
  const existing = new Set(entries.map(key))
  for (let index = 1; ; index++) {
    const candidate =
      index === 1 ? name : name.slice(0, name.length - extension.length) + ' (' + index + ')' + extension
    if (!existing.has(key(candidate))) yield candidate
  }
}

// A different inode, timestamp, or link count invalidates cleanup authority.
// ctime also changes when someone edits and restores the original mtime.
export function fingerprint(info) {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.nlink].join('/')
}

export function* walk(directory, prefix = '', observe) {
  observe?.(directory)
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (/^\.|[\\:<>"|?*\x00-\x1f]/.test(entry.name) || !windowsComponent(entry.name)) continue
    const absolute = path.join(directory, entry.name)
    const relative = prefix + entry.name
    const info = fs.lstatSync(absolute, { throwIfNoEntry: false, bigint: true })
    if (info?.isDirectory()) yield* walk(absolute, relative + '/', observe)
    if (info?.isFile()) yield { relative, info }
  }
}
