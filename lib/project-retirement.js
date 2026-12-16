import fs from 'node:fs'
import path from 'node:path'
import { createHmac } from 'node:crypto'
import { check, checkedPath, fingerprint } from './storage-files.js'
import { referenceFolder } from './storage-style.js'

const manifest = '.storybench.json'

// A Linux bind mount can point outside the library on the same device.
export function mountPoints() {
  if (process.platform !== 'linux') return new Set()
  const paths = fs.readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n')
  return new Set(
    paths.map((line) =>
      line.split(' ')[4].replace(/\\([0-7]{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8)))
    )
  )
}

export function retiredIds(projects) {
  const ids = new Set()
  const byId = new Map(projects.map((p) => [p.id, p]))
  for (const owner of projects) {
    if (!owner.retired) continue
    ids.add(owner.id)
    for (const id of owner.outputIds || []) if (byId.get(id)?.productionId === owner.id) ids.add(id)
  }
  return ids
}

// A project is a set of sibling directories. Never infer membership from a
// folder name, a one-way link, or the disposable search index.
export function projectMembers(owner, projects) {
  const members = projects.filter((p) => p.productionId === owner.id)
  const expected = new Set(owner.outputIds)
  check(
    !owner.productionId && members.length === expected.size && members.every((p) => expected.has(p.id)),
    'Reconnect all productions before retiring this project.',
    409
  )
  return [owner, ...members.sort((a, b) => a.id.localeCompare(b.id))]
}

// Unlike media discovery this includes hidden files, unmanaged originals,
// archived productions and pins. Links are leaves, never traversal targets.
// Bind approval to the complete inventory without reading large media files.
export function retirementPlan(root, members, key, dueAt) {
  const hash = createHmac('sha256', key)
  const record = (value) => hash.update(JSON.stringify(value) + '\n')
  const device = fs.statSync(root, { bigint: true }).dev
  const mounts = mountPoints()
  const directories = new Map()
  const files = []
  const folders = []
  const manifests = []
  const stat = (file) => fs.lstatSync(file, { bigint: true })
  function visit(folder, project) {
    const dir = stat(folder)
    check(
      dir.isDirectory() && dir.dev === device && !mounts.has(folder),
      'Cannot retire a mounted or linked folder.'
    )
    directories.set(folder, dir)
    record([dir.dev.toString(), dir.ino.toString(), dir.birthtimeNs.toString()])
    for (const name of fs.readdirSync(folder).sort()) {
      const file = path.join(folder, name)
      const info = stat(file)
      check(!mounts.has(file), 'Move mounted files before retiring this project.')
      check(project || name !== manifest, 'Move the nested project before retiring this project.')
      record(name)
      if (project && name === manifest) {
        check(info.isFile() && info.nlink === 1n, 'Invalid project manifest')
        manifests.push({ file, info })
        // The owner manifest is replaced when the approval is saved.
        if (project === members[0]) {
          const { retirement, ...owner } = project
          record(owner)
        } else record(fingerprint(info))
      } else if (info.isDirectory()) {
        check(name !== '.storybench', 'Move the nested library before retiring this project.')
        visit(file)
      } else {
        check(info.isFile() || info.isSymbolicLink(), 'Unsupported project file')
        record(fingerprint(info))
        files.push({ file, info })
      }
    }
    if (!project) folders.push(folder)
  }
  record([members[0].productionId ? 'retire-production' : 'retire-project', dueAt])
  for (const p of members) {
    check(
      p.id !== 'library' && p.folder.toLowerCase() !== referenceFolder.toLowerCase(),
      'Reserved project'
    )
    record([p.id, p.folder, p.revision])
    visit(checkedPath(root, p.folder), p)
  }
  check(manifests.length === members.length, 'Missing project manifest')
  // Verify every ancestor again before deletion. Another application can
  // replace a directory with a link while Storybench holds its own lock.
  function verifyDirectory(folder) {
    if (folder === root) return
    verifyDirectory(path.dirname(folder))
    const expected = directories.get(folder)
    const actual = stat(folder)
    check(
      actual.isDirectory() && actual.dev === expected.dev && actual.ino === expected.ino,
      'Project folder changed during cleanup.'
    )
  }
  function unlink({ file, info }) {
    verifyDirectory(path.dirname(file))
    const current = stat(file)
    check(
      fingerprint(current) === fingerprint(info) ||
        (info.nlink > 1n &&
          current.dev === info.dev &&
          current.ino === info.ino &&
          current.mtimeNs === info.mtimeNs &&
          current.size === info.size &&
          current.nlink < info.nlink),
      'Project file changed during cleanup.'
    )
    fs.unlinkSync(file)
  }
  return {
    signature: hash.digest('hex'),
    remove(purge) {
      // Only remove enumerated entries. A new file prevents rmdir, and an
      // interrupted sweep leaves the project manifests available until last.
      for (const folder of directories.keys()) fs.accessSync(folder, fs.constants.W_OK)
      for (const entry of files) unlink(entry)
      for (const folder of folders) {
        verifyDirectory(folder)
        fs.rmdirSync(folder)
      }
      purge?.(members.map((p) => p.id))
      for (const entry of manifests.reverse()) {
        unlink(entry)
        fs.rmdirSync(path.dirname(entry.file))
      }
    }
  }
}
