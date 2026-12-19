import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { check, fingerprint } from './storage-files.js'
import { mountPoints } from './project-retirement.js'
import { protectedFiles } from './release-cleanup.js'

// Hidden caches are never part of ordinary retention. Only recognize the
// exact layouts written by screen_text.py and segmentCache.
const screen =
  /^\.pipeline\/Video\/[^/]+\/content\/\d{4}-(?:0[1-9]|1[0-2])-[^/]+\/privacy\/work\/[^/]+\/(masked\/)?screen-text-([^/]+)\.json$/
const segment = /^\.storybench-video\/render-parts\/[0-9a-f]{64}\.mov$/
const episode = /^(\.pipeline\/Video\/[^/]+\/content\/\d{4}-(?:0[1-9]|1[0-2])-[^/]+)\//
const privacyWork =
  /^\.pipeline\/Video\/[^/]+\/content\/\d{4}-(?:0[1-9]|1[0-2])-[^/]+\/privacy\/work\/[^/]+$/
// The cut skill keeps everything that can be made again under work/. Masked
// masters and privacy evidence stay, and so do transcripts and edit specs.
const episodeWork =
  /^\.pipeline\/Video\/[^/]+\/content\/\d{4}-(?:0[1-9]|1[0-2])-[^/]+\/(?:(?!privacy\/)[^/]+\/)?work\/(?:[^/]+\/)*([^/]+)$/
const workMedia = /\.(?:mp4|mov|mkv|webm|m4v|wav|f32|m4a|aac|flac)$/i
const movie = /\.(?:mp4|mov|mkv|webm|m4v)$/i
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

export async function reviewCaches(root, files, digest, signal, members = []) {
  const byPath = new Map(files.map((f) => [f.path, f]))
  const sources = new Map()
  for (const f of files) {
    if (!f.relative.startsWith('Source/')) continue
    const key = f.member + '/' + path.basename(f.path)
    sources.set(key, sources.has(key) ? null : f)
  }
  const items = []
  function add(label, targets, input, keep = input && 'Keep recording', note) {
    items.push({
      id: randomUUID(),
      label,
      targets,
      input,
      keep,
      note,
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
  const { approved, releases } = await approvedEpisodes(root, files, members, byPath, digest, signal)
  originals(root, files, members, byPath, sources, approved, releases, add)
  const work = new Map()
  for (const file of files) {
    const name = episodeWork.exec(file.relative)?.[1]
    if (!name || !(workMedia.test(name) || /^screen-text-.+\.json$/.test(name))) continue
    if (/(?:^|\/)masked\/|source-masked/.test(file.relative)) continue
    const key = file.member + '/' + episode.exec(file.relative)[1]
    if (!approved.has(key)) continue
    if (!work.has(key)) work.set(key, [])
    work.get(key).push(file)
  }
  for (const [key, targets] of work)
    add('Episode work files', targets, approved.get(key), 'Approved release')
  return items.sort((a, b) => b.bytes - a.bytes)
}

// A cut is approved once a render at the top of its episode folder is
// byte-identical to a video release that has not been retired. Sizes narrow
// the candidates. Hashes prove the match.
async function approvedEpisodes(root, files, members, byPath, digest, signal) {
  const releases = []
  const bySize = new Map()
  for (const member of members) {
    if (member.retired) continue
    for (const record of member.files || []) {
      if (record.kind !== 'release' || record.mode !== 'video' || record.retired || record.missing)
        continue
      const file = byPath.get(member.folder + '/' + record.path)
      const created = Date.parse(record.createdAt)
      if (!file || !movie.test(file.path) || !Number.isFinite(created)) continue
      releases.push({ file, created: BigInt(created) * 1000000n })
      if (!bySize.has(file.bytes)) bySize.set(file.bytes, [])
      bySize.get(file.bytes).push(file)
    }
  }
  const hashes = new Map()
  const hash = async (file) => {
    if (!hashes.has(file.path)) hashes.set(file.path, await digest(root, file, signal))
    return hashes.get(file.path)
  }
  const approved = new Map()
  for (const file of files) {
    signal?.throwIfAborted()
    const folder = episode.exec(file.relative)?.[1]
    if (!folder || file.relative.slice(folder.length + 1).includes('/') || !movie.test(file.path))
      continue
    const key = file.member + '/' + folder
    if (approved.has(key)) continue
    for (const release of bySize.get(file.bytes) || []) {
      if ((await hash(file)) === (await hash(release))) {
        approved.set(key, release)
        break
      }
    }
  }
  return { approved, releases }
}

function validScan(info) {
  return (
    info &&
    typeof info.video === 'string' &&
    /^[^/\\]+\.(?:mp4|mov|mkv|webm|m4v)$/i.test(info.video) &&
    Array.isArray(info.ignore) &&
    [info.width, info.height, info.fps, info.duration, info.stats?.sampled].every(
      (v) => Number.isFinite(v) && v > 0
    )
  )
}

// After the cut is approved the masked copy is the master. Offer the original
// recording, and the scans that hold its unredacted screen text, only when the
// masked copy is newer, covers the whole recording and was scanned and audited.
// Episodes often share one series of masks and cuts can be rendered outside the
// episode folder, so a video release made after masking also counts. The
// review names that release and the creator decides per recording.
function originals(root, files, members, byPath, sources, approved, releases, add) {
  const byId = new Map(members.map((member) => [member.id, member]))
  const kept = new Map()
  for (const master of files) {
    if (path.posix.basename(master.relative) !== 'source-masked.mp4') continue
    const dir = path.posix.dirname(master.relative)
    if (!privacyWork.test(dir)) continue
    const linked = approved.get(master.member + '/' + episode.exec(dir)[1])
    const later = releases
      .filter((release) => release.created > master.mtime)
      .sort((a, b) => (a.created < b.created ? -1 : 1))[0]?.file
    const release = linked || later
    if (!release) continue
    const base = path.posix.dirname(master.path)
    const beside = files.filter((file) => path.posix.dirname(file.path) === base)
    const maskedScan = byPath.get(base + '/masked/screen-text-source-masked.json')
    if (!maskedScan || maskedScan.mtime < master.mtime) continue
    if (!beside.some((file) => /^audit-.+\.txt$/.test(path.posix.basename(file.path)))) continue
    const masked = metadata(root, maskedScan, true)
    if (!validScan(masked) || masked.video !== 'source-masked.mp4') continue
    const scans = []
    for (const file of beside) {
      const stem = /^screen-text-(.+)\.json$/.exec(path.posix.basename(file.path))?.[1]
      if (!stem) continue
      const info = metadata(root, file, true)
      if (validScan(info) && path.parse(info.video).name === stem) scans.push({ file, info })
    }
    let name, duration, bytes
    const seal = byPath.get(master.path + '.json')
    const sealed = seal && seal.bytes <= 4096 && metadata(root, seal, false)
    if (
      sealed?.tool === 'mask.py' &&
      sealed.masked === 'source-masked.mp4' &&
      sealed.maskedBytes === master.bytes &&
      typeof sealed.source === 'string' &&
      Number.isFinite(sealed.duration)
    ) {
      ;({ source: name, duration, bytes } = sealed)
    } else {
      // Earlier masks carry no seal. The scan of the recording names it.
      const names = new Set(scans.map((scan) => scan.info.video))
      if (names.size !== 1) continue
      name = [...names][0]
      duration = scans[0].info.duration
    }
    const original = sources.get(master.member + '/' + name)
    if (!original || (bytes !== undefined && original.bytes !== bytes) || master.mtime < original.mtime)
      continue
    if (!(Math.abs(masked.duration - duration) <= 1)) continue
    const member = byId.get(master.member)
    if (!member) continue
    if (!kept.has(member.id))
      kept.set(
        member.id,
        protectedFiles({ beats: [], notes: [], references: [], options: [], files: [], ...member })
      )
    const record = (member.files || []).find((file) => member.folder + '/' + file.path === original.path)
    if (record && (record.pinned || kept.get(member.id).has(record.id))) continue
    const unredacted = scans
      .filter((scan) => scan.info.video === name && scan.file.mtime >= original.mtime)
      .map((scan) => scan.file)
    add(
      'Original recording',
      [original, ...unredacted],
      master,
      'Keep masked master',
      (linked ? 'Approved cut · ' : 'Released after masking · ') + release.path
    )
  }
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
  // Items can share a file, such as a recording's scan. Remove each path once.
  // A kept input stays unless another selected item explicitly removes it.
  const inputs = new Map()
  const targets = new Map()
  for (const item of items) {
    if (item.input) inputs.set(item.input.path, item.input)
    for (const file of item.targets) targets.set(file.path, file)
  }
  for (const key of targets.keys()) inputs.delete(key)
  inputs.forEach(verify)
  targets.forEach(verify)
  let bytes = 0
  inputs.forEach(verify)
  for (const file of targets.values()) {
    fs.unlinkSync(verify(file))
    bytes += file.bytes
  }
  return { bytes, removed: items.length }
}
