import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { check, fingerprint } from './storage-files.js'
import { mountPoints } from './project-retirement.js'

// Hidden caches are never part of ordinary retention. Only recognize the
// exact layouts written by screen_text.py and segmentCache.
const screen =
  /^\.pipeline\/Video\/[^/]+\/content\/\d{4}-(?:0[1-9]|1[0-2])-[^/]+\/privacy\/work\/[^/]+\/(masked\/)?screen-text-([^/]+)\.json$/
const segment = /^\.storybench-video\/render-parts\/[0-9a-f]{64}\.mov$/
const changed = 'Pipeline files changed. Review cleanup again.'

// OCR dumps can be hundreds of MB. Read only the generator's header and
// closing marker. Never parse recognized words or send them to the UI.
function metadata(root, file, ocr) {
  const fd = fs.openSync(
    path.join(root, file.path),
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)
  )
  try {
    check(fingerprint(fs.fstatSync(fd, { bigint: true })) === file.stamp, changed, 409)
    const head = Buffer.alloc(Math.min(file.bytes, 16384))
    if (fs.readSync(fd, head, 0, head.length, 0) !== head.length) return
    let text = head.toString()
    if (ocr) {
      const index = text.indexOf(',"frames":[{"t":')
      const tail = Buffer.alloc(3)
      if (index < 0 || fs.readSync(fd, tail, 0, 3, file.bytes - 3) !== 3 || tail.toString() !== '}]}')
        return
      text = text.slice(0, index) + '}'
    }
    try {
      return JSON.parse(text)
    } catch {
      return
    }
  } finally {
    fs.closeSync(fd)
  }
}

export async function reviewCaches(root, files, digest, signal) {
  const byPath = new Map(files.map((f) => [f.path, f]))
  const sources = new Map()
  for (const f of files) {
    if (!f.relative.startsWith('Source/')) continue
    const key = f.member + '/' + path.basename(f.path)
    sources.set(key, sources.has(key) ? null : f)
  }
  const items = []
  function add(label, targets, input) {
    items.push({
      id: randomUUID(),
      label,
      targets,
      input,
      bytes: targets.reduce((sum, f) => sum + f.bytes, 0)
    })
  }
  for (const file of files) {
    signal?.throwIfAborted()
    if (segment.test(file.relative)) {
      const seal = byPath.get(file.path.slice(0, -4) + '.json')
      if (!seal || seal.bytes > 1024) continue
      const info = metadata(root, seal, false)
      if (
        info?.size === file.bytes &&
        /^[a-f0-9]{64}$/.test(info.sha256) &&
        info.sha256 === (await digest(root, file, signal))
      )
        add('Render segment', [file, seal])
      continue
    }
    const match = screen.exec(file.relative)
    if (!match) continue
    const info = metadata(root, file, true)
    if (
      !info ||
      typeof info.video !== 'string' ||
      !/^[^/\\]+\.(?:mp4|mov|mkv|webm|m4v)$/i.test(info.video) ||
      path.parse(info.video).name !== match[2] ||
      !Array.isArray(info.ignore) ||
      ![info.width, info.height, info.fps, info.duration, info.stats?.sampled].every(
        (v) => Number.isFinite(v) && v > 0
      )
    )
      continue
    const input = match[1]
      ? info.video === 'source-masked.mp4' &&
        byPath.get(path.posix.dirname(path.posix.dirname(file.path)) + '/source-masked.mp4')
      : sources.get(file.member + '/' + info.video)
    if (input && input.mtime <= file.mtime) add('Screen text scan', [file], input)
  }
  return items.sort((a, b) => b.bytes - a.bytes)
}

// Called inside the workspace lock. The browser only supplies opaque IDs.
// Check the entire selection before unlinking, then check each path again.
export function clearCaches(root, members, review, selected) {
  check(review && Array.isArray(selected) && selected.length, 'Review pipeline cleanup first.', 409)
  const wanted = new Set(selected)
  const items = review.filter((item) => wanted.has(item.id))
  check(items.length === selected.length, changed, 409)
  const active = new Map(members.filter((p) => !p.retired).map((p) => [p.id, p.folder]))
  const mounts = mountPoints()
  const device = fs.statSync(root, { bigint: true }).dev
  function verify(file) {
    const parts = file.path.split('/')
    check(active.get(file.member) === parts[0], changed, 409)
    let target = root
    for (const [index, part] of parts.entries()) {
      target = path.join(target, part)
      const info = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false })
      check(info?.dev === device && !mounts.has(target), changed, 409)
      if (index === parts.length - 1)
        check(info.isFile() && info.nlink === 1n && fingerprint(info) === file.stamp, changed, 409)
      else {
        check(info.isDirectory(), changed, 409)
        if (index)
          check(
            !fs.existsSync(path.join(target, '.storybench.json')) &&
              !fs.existsSync(path.join(target, '.storybench')),
            changed,
            409
          )
      }
    }
    return target
  }
  for (const { input, targets } of items) {
    if (input) verify(input)
    targets.forEach(verify)
  }
  let bytes = 0
  for (const { input, targets } of items) {
    if (input) verify(input)
    for (const file of targets) {
      fs.unlinkSync(verify(file))
      bytes += file.bytes
    }
  }
  return { bytes, removed: items.length }
}
