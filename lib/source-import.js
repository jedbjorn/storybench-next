import fs from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { check, directory, fileName, fingerprint, relativePath, walk } from './storage-files.js'

const maxFiles = 500

const inside = (parent, child) => {
  const relative = path.relative(parent, child)
  return relative === '' || (!!relative && !relative.startsWith('..') && !path.isAbsolute(relative))
}

function sourceFile(root, absolute, info, sub) {
  check(!inside(root, fs.realpathSync.native(absolute)), 'Choose files outside the workspace.')
  check(info.isFile(), 'Import regular files or folders only · ' + absolute)
  // A second hard link means another name still holds the data. Removing ours
  // would free nothing and could break someone else's file.
  check(info.nlink === 1n, 'File has other hard links · ' + absolute)
  if (process.getuid) check(Number(info.uid) === process.getuid(), 'You do not own ' + absolute)
  relativePath(sub)
  fileName(path.posix.basename(sub))
  return { source: absolute, sub, size: Number(info.size), stamp: fingerprint(info), dev: info.dev }
}

// Resolve the selection before any file moves. A folder contributes its
// visible files and keeps its own name and layout below the destination.
export function planImport(root, paths) {
  check(Array.isArray(paths) && paths.length, 'Choose files to import.')
  const items = []
  const folders = []
  const seen = new Set()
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
    const name = path.basename(absolute)
    if (info.isDirectory()) {
      const real = fs.realpathSync.native(absolute)
      check(!inside(root, real) && !inside(real, root), 'Choose a folder outside the workspace.')
      check(!inside(real, homedir()), 'Choose a specific folder, not your home folder.')
      const dirs = []
      for (const { relative, info: entry } of walk(absolute, '', (dir) => dirs.push(dir)))
        items.push(sourceFile(root, path.join(absolute, relative), entry, name + '/' + relative))
      folders.push(...dirs.reverse())
    } else items.push(sourceFile(root, absolute, info, name))
    check(items.length <= maxFiles, `Import up to ${maxFiles} files at a time.`)
  }
  for (const item of items) {
    check(!seen.has(item.source), 'Choose each file once.')
    seen.add(item.source)
  }
  check(items.length, 'The selected folders have no files to import.')
  return { items, folders }
}

async function digest(file) {
  const hash = createHash('sha256')
  await pipeline(fs.createReadStream(file), hash)
  return hash.digest('hex')
}

function syncFile(file) {
  const fd = fs.openSync(file, 'r')
  try {
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

function unchanged(item) {
  const info = fs.lstatSync(item.source, { bigint: true, throwIfNoEntry: false })
  return info?.isFile() && fingerprint(info) === item.stamp
}

// Stage each file under a hidden name in its target folder. Discovery and
// cleanup ignore hidden names, so a partial copy never looks like a source.
// On the same filesystem the stage is a second link to the original inode.
export async function stageImport(base, plan, { copyOnly = false, afterCopy } = {}) {
  const staged = []
  try {
    for (const item of plan.items) {
      const parts = item.sub.split('/')
      const dir = parts.slice(0, -1).reduce(directory, base)
      const tmp = path.join(dir, '.' + randomUUID() + '.part')
      check(unchanged(item), 'File changed during import · ' + item.source, 409)
      const row = { ...item, dir, tmp, name: parts.at(-1), method: 'moved' }
      staged.push(row)
      let linked = false
      if (!copyOnly && item.dev === fs.statSync(dir, { bigint: true }).dev) {
        try {
          fs.linkSync(item.source, tmp)
          linked = true
        } catch (error) {
          if (!['EXDEV', 'EPERM', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error
        }
      }
      if (linked) continue
      row.method = 'copied'
      fs.copyFileSync(item.source, tmp, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE)
      syncFile(tmp)
      await afterCopy?.(tmp)
      const copied = fs.statSync(tmp).size
      check(copied === item.size, 'Copy is incomplete · ' + item.source, 409)
      check(
        (await digest(tmp)) === (await digest(item.source)) && unchanged(item),
        'Copy does not match the original · ' + item.source,
        409
      )
    }
    return staged
  } catch (error) {
    discard(staged)
    throw error
  }
}

export function discard(staged) {
  for (const row of staged) if (row.tmp) fs.rmSync(row.tmp, { force: true })
}

// Called inside the workspace lock. Publish under a fresh visible name, then
// remove the original so exactly one copy remains.
export function publishImport(row, publish) {
  const name = publish(row.tmp, row.dir, row.name)
  row.tmp = ''
  const target = path.join(row.dir, name)
  let removed = false
  let warning = ''
  try {
    if (row.method === 'moved') {
      const a = fs.lstatSync(row.source, { bigint: true, throwIfNoEntry: false })
      const b = fs.lstatSync(target, { bigint: true })
      check(a && a.dev === b.dev && a.ino === b.ino, 'Original changed during import')
    } else check(unchanged(row), 'Original changed during import')
    fs.unlinkSync(row.source)
    removed = true
  } catch (error) {
    warning = 'Original kept · ' + error.message
  }
  return { target, removed, warning }
}

// Folders emptied by the import go too. Anything left inside keeps its folder.
export function removeEmpty(folders) {
  for (const dir of folders) {
    try {
      fs.rmdirSync(dir)
    } catch {
      // Not empty or not ours to remove.
    }
  }
}
