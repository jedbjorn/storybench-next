import { constants, existsSync } from 'node:fs'
import { lstat, open, readdir, statfs } from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { check, fingerprint } from './storage-files.js'
import { mountPoints } from './project-retirement.js'
import { reviewCaches } from './pipeline-cleanup.js'

const categories = new Map([
  ['Source', 'Source'],
  ['Assets', 'Assets'],
  ['Drafts', 'Drafts'],
  ['Release', 'Releases'],
  ['Work', 'Work'],
  ['.pipeline', 'Video pipeline'],
  ['Pipeline', 'Video pipeline'],
  ['.storybench-video', 'Video editing']
])
const stat = (file) => lstat(file, { bigint: true })
const changed = 'Files changed during the scan. Scan again.'

// Keep large reads out of the workspace lock. A hash is only a way to
// find matches. The filesystem verifies every byte before sharing blocks.
async function digest(root, file, signal) {
  const handle = await open(path.join(root, file.path), constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
  try {
    const verify = async () =>
      check(fingerprint(await handle.stat({ bigint: true })) === file.stamp, changed, 409)
    await verify()
    const hash = createHash('sha256')
    for await (const chunk of handle.createReadStream({ autoClose: false, signal })) hash.update(chunk)
    await verify()
    return hash.digest('hex')
  } finally {
    await handle.close()
  }
}

export async function inspectStorage(root, members, action, signal) {
  const mounts = mountPoints()
  const device = (await stat(root)).dev
  const filesForReview = []
  const bySize = new Map()
  const totals = {}
  const folders = []
  let skipped = 0
  for (const member of members) {
    const row = { folder: member.folder, bytes: 0, files: 0, retired: !!member.retired }
    folders.push(row)
    async function visit(relative, category) {
      signal?.throwIfAborted()
      const target = path.join(root, relative)
      const info = await stat(target)
      if (info.dev !== device || mounts.has(target) || info.isSymbolicLink()) {
        skipped++
        return
      }
      if (info.isDirectory()) {
        const entries = await readdir(target)
        if (category && (entries.includes('.storybench.json') || entries.includes('.storybench'))) {
          skipped++
          return
        }
        for (const name of entries)
          await visit(relative + '/' + name, category || categories.get(name) || 'Other')
      } else if (info.isFile()) {
        const bytes = Number(info.size)
        row.bytes += bytes
        row.files++
        totals[category] = (totals[category] || 0) + bytes
        if (row.retired || category === 'Other' || !bytes || info.nlink !== 1n) return
        if (action === 'review-cache')
          filesForReview.push({
            path: relative,
            relative: relative.slice(member.folder.length + 1),
            stamp: fingerprint(info),
            member: member.id,
            bytes,
            mtime: info.mtimeNs
          })
        if (action !== 'scan' || category === 'Video editing') return
        if (!bySize.has(bytes)) bySize.set(bytes, [])
        bySize.get(bytes).push({ path: relative, stamp: fingerprint(info), member: member.id })
      }
    }
    await visit(member.folder)
  }
  if (action === 'review-cache') return reviewCaches(root, filesForReview, digest, signal, members)
  const groups = []
  for (const [bytes, files] of bySize) {
    if (files.length < 2) continue
    const matches = new Map()
    for (const file of files) {
      signal?.throwIfAborted()
      const key = await digest(root, file, signal)
      if (!matches.has(key)) matches.set(key, [])
      matches.get(key).push(file)
    }
    for (const copies of matches.values()) {
      if (copies.length < 2) continue
      groups.push({ id: randomUUID(), bytes: bytes * (copies.length - 1), copies })
    }
  }
  groups.sort((a, b) => b.bytes - a.bytes)
  const supported =
    process.platform === 'linux' &&
    existsSync('/usr/bin/python3') &&
    (await statfs(root, { bigint: true })).type === 0x9123683en // Btrfs
  return { folders, totals, skipped, supported, groups }
}

// Linux FIDEDUPERANGE preserves names, file identities and independent
// edits. Never fall back to hard links, replacing files or unlinking copies.
export async function shareBlocks(root, groups) {
  const script = fileURLToPath(new URL('./share-blocks.py', import.meta.url))
  const result = await new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/python3', ['-I', '-B', script], { cwd: root }, (error, stdout) => {
      if (error) reject(Error('Could not share storage. Check disk permissions and scan again.'))
      else resolve(stdout)
    })
    child.stdin.on('error', reject)
    child.stdin.end(JSON.stringify(groups.map((group) => group.copies)))
  })
  return JSON.parse(result)
}
