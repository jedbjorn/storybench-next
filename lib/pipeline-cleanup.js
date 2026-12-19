import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { check, fingerprint } from './storage-files.js'
import { mountPoints } from './project-retirement.js'
import { protectedFiles } from './release-cleanup.js'

// Hidden caches are never part of ordinary retention. Only recognize the
// exact layouts written by screen_text.py and segmentCache.
// Earlier workspaces keep video pipeline work in a hidden .pipeline folder.
// pipeline_skill now uses the visible Pipeline folder. Both layouts qualify.
const screen =
  /^(?:\.pipeline|Pipeline)\/Video\/[^/]+\/content\/\d{4}-(?:0[1-9]|1[0-2])-[^/]+\/privacy\/work\/[^/]+\/(masked\/)?screen-text-([^/]+)\.json$/
const segment = /^\.storybench-video\/render-parts\/[0-9a-f]{64}\.mov$/
const episode = /^((?:\.pipeline|Pipeline)\/Video\/[^/]+\/content\/\d{4}-(?:0[1-9]|1[0-2])-[^/]+)\//
const privacyWork =
  /^(?:\.pipeline|Pipeline)\/Video\/[^/]+\/content\/\d{4}-(?:0[1-9]|1[0-2])-[^/]+\/privacy\/work\/[^/]+$/
// The cut skill keeps everything that can be made again under work/. Masked
// masters and privacy evidence stay, and so do transcripts and edit specs.
const episodeWork =
  /^(?:\.pipeline|Pipeline)\/Video\/[^/]+\/content\/\d{4}-(?:0[1-9]|1[0-2])-[^/]+\/(?:(?!privacy\/)[^/]+\/)?work\/(?:[^/]+\/)*([^/]+)$/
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
  function add(label, targets, input, keep = input && 'Keep recording', note, release, evidence = []) {
    items.push({
      id: randomUUID(),
      label,
      targets,
      input,
      keep,
      note,
      release,
      evidence,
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
  const guard = protection(root, members)
  originals(root, files, members, byPath, sources, approved, releases, guard, add)
  const work = new Map()
  for (const file of files) {
    const name = episodeWork.exec(file.relative)?.[1]
    if (!name || !(workMedia.test(name) || /^screen-text-.+\.json$/.test(name))) continue
    if (/(?:^|\/)masked\/|source-masked/.test(file.relative)) continue
    const key = file.member + '/' + episode.exec(file.relative)[1]
    const release = approved.get(key)
    // Work after the approval may belong to the next cut or a Short.
    if (!release || file.mtime > release.created || guard.holds(file)) continue
    if (!work.has(key)) work.set(key, [])
    work.get(key).push(file)
  }
  for (const [key, targets] of work) {
    const release = approved.get(key)
    add('Episode work files', targets, release.file, 'Approved release', undefined, release.ref)
  }
  return items.sort((a, b) => b.bytes - a.bytes)
}

// Files the creator or an edit still relies on: pins, story beats, notes,
// references, thumbnails and every input a saved video timeline binds by path.
// Recomputed from fresh manifests at deletion, because none of these change
// the files themselves.
function protection(root, members) {
  const held = new Map()
  const live = new Set()
  for (const member of members) {
    const paths = new Set()
    held.set(member.id, paths)
    if (member.retired) continue
    const ids = protectedFiles({
      beats: [],
      notes: [],
      references: [],
      options: [],
      files: [],
      ...member
    })
    for (const record of member.files || []) {
      if (record.pinned || ids.has(record.id)) paths.add(record.path)
      if (record.kind === 'release' && record.mode === 'video' && !record.retired && !record.missing)
        live.add(member.id + '/' + record.id)
    }
    const bound = timelineInputs(path.join(root, member.folder))
    // An unreadable timeline revision could bind anything in its folder.
    if (!bound) held.set(member.id, null)
    else for (const relative of bound) paths.add(relative)
  }
  return {
    holds: (file) => {
      const paths = held.get(file.member)
      return paths === undefined || paths === null || paths.has(file.relative)
    },
    live: (ref) => live.has(ref.member + '/' + ref.record)
  }
}

function timelineInputs(folder) {
  const found = []
  const base = path.join(folder, '.storybench-video', 'timelines')
  const visit = (value) => {
    if (Array.isArray(value)) value.forEach(visit)
    else if (value && typeof value === 'object') {
      if (typeof value.path === 'string' && typeof value.fingerprint === 'string') found.push(value.path)
      Object.values(value).forEach(visit)
    }
  }
  let names = []
  try {
    names = fs.readdirSync(base, { withFileTypes: true })
  } catch (error) {
    return error.code === 'ENOENT' ? found : null
  }
  for (const entry of names) {
    if (!entry.isDirectory()) continue
    const dir = path.join(base, entry.name)
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name)
      const info = fs.lstatSync(file, { throwIfNoEntry: false })
      if (!name.endsWith('.json')) continue
      if (!info?.isFile() || info.size > 4 * 1024 * 1024) return null
      try {
        visit(JSON.parse(fs.readFileSync(file, 'utf8')))
      } catch {
        return null
      }
    }
  }
  return found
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
      const release = {
        file,
        created: BigInt(created) * 1000000n,
        ref: { member: member.id, record: record.id }
      }
      releases.push(release)
      if (!bySize.has(file.bytes)) bySize.set(file.bytes, [])
      bySize.get(file.bytes).push(release)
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
      if ((await hash(file)) === (await hash(release.file))) {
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

// screen_text.py audit ends its private listing with the verdict. Read only
// the tail. Older listings carry no verdict and never qualify.
function cleanAudit(root, file) {
  if (!file || file.bytes < 8) return false
  const fd = fs.openSync(
    path.join(root, file.path),
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)
  )
  try {
    check(fingerprint(fs.fstatSync(fd, { bigint: true })) === file.stamp, changed, 409)
    const tail = Buffer.alloc(Math.min(file.bytes, 512))
    fs.readSync(fd, tail, 0, tail.length, file.bytes - tail.length)
    const lines = tail.toString().trimEnd().split('\n')
    return /^RESULT\s+CLEAN:/.test(lines[lines.length - 1])
  } finally {
    fs.closeSync(fd)
  }
}

// After the cut is approved the masked copy is the master. Offer the original
// recording, and the scans that hold its unredacted screen text, only when
// mask.py sealed a complete copy (every audio track, the full duration), a
// newer scan and a clean audit of the masked copy exist, and a video release
// matches the episode or followed the masking. Episodes often share one series
// of masks and cuts can be rendered elsewhere, so the review names the release
// and the creator decides per recording.
function originals(root, files, members, byPath, sources, approved, releases, guard, add) {
  for (const master of files) {
    if (path.posix.basename(master.relative) !== 'source-masked.mp4') continue
    const dir = path.posix.dirname(master.relative)
    if (!privacyWork.test(dir)) continue
    const linked = approved.get(master.member + '/' + episode.exec(dir)[1])
    const later = releases
      .filter((release) => release.created > master.mtime)
      .sort((a, b) => (a.created < b.created ? -1 : 1))[0]
    const release = linked || later
    if (!release) continue
    const base = path.posix.dirname(master.path)
    const seal = byPath.get(master.path + '.json')
    const sealed = seal && seal.bytes <= 4096 && metadata(root, seal, false)
    if (
      sealed?.tool !== 'mask.py' ||
      !(sealed.version >= 2) ||
      sealed.masked !== 'source-masked.mp4' ||
      sealed.maskedBytes !== master.bytes ||
      typeof sealed.source !== 'string' ||
      !Number.isFinite(sealed.duration) ||
      !Number.isInteger(sealed.bytes) ||
      !Number.isInteger(sealed.audioTracks)
    )
      continue
    const maskedScan = byPath.get(base + '/masked/screen-text-source-masked.json')
    if (!maskedScan || maskedScan.mtime < master.mtime) continue
    const audit = [base + '/masked/audit-source-masked.txt', base + '/audit-source-masked.txt']
      .map((key) => byPath.get(key))
      .find((file) => file && file.mtime >= master.mtime)
    if (!cleanAudit(root, audit)) continue
    const masked = metadata(root, maskedScan, true)
    if (!validScan(masked) || masked.video !== 'source-masked.mp4') continue
    if (!(Math.abs(masked.duration - sealed.duration) <= 1)) continue
    const original = sources.get(master.member + '/' + sealed.source)
    if (!original || original.bytes !== sealed.bytes || master.mtime < original.mtime) continue
    if (guard.holds(original)) continue
    // Every scan of this recording holds its unredacted screen text.
    const unredacted = files.filter((file) => {
      if (path.posix.dirname(file.path) !== base) return false
      const stem = /^screen-text-(.+)\.json$/.exec(path.posix.basename(file.path))?.[1]
      if (!stem || stem === 'source-masked') return false
      const info = metadata(root, file, true)
      return validScan(info) && info.video === sealed.source && path.parse(info.video).name === stem
    })
    add(
      'Original recording',
      [original, ...unredacted],
      master,
      'Keep masked master',
      (linked ? 'Approved cut · ' : 'Released after masking · ') + release.file.path,
      release.ref,
      [seal, maskedScan, audit]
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
  // Pins, story links, timelines and release state live in manifests and can
  // change while the review is open. Check them again before any unlink.
  const guard = protection(root, members)
  for (const item of items) {
    if (!item.release) continue
    check(guard.live(item.release), changed, 409)
    for (const file of item.targets) check(!guard.holds(file), changed, 409)
  }
  // Items can share a file, such as a recording's scan. Remove each path once.
  // A kept input stays unless another selected item explicitly removes it.
  const inputs = new Map()
  const targets = new Map()
  for (const item of items) {
    if (item.input) inputs.set(item.input.path, item.input)
    // The seal, masked scan and audit that justified an original must be unchanged.
    for (const file of item.evidence || []) inputs.set(file.path, file)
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
