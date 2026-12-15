import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { checkedPath, fingerprint, locked, writeText } from './storage-files.js'
import { assertVideoInput, openVideoInput, readVideoJSON } from './video-input.js'
import { videoMetadata } from './video-timeline.js'

const maxParts = 768
const maxBytes = 4 * 1024 ** 3
const partName = /^([a-f0-9]{64})\.mov$/
const stagingName = /^\.[a-f0-9-]{36}\.tmp$/
const sha256 = /^[a-f0-9]{64}$/

function regular(folder, relative) {
  const stat = fs.lstatSync(checkedPath(folder, relative), { throwIfNoEntry: false, bigint: true })
  if (!stat?.isFile() || stat.nlink !== 1n) throw new Error('Invalid render cache file.')
  return { path: relative, fingerprint: fingerprint(stat), size: Number(stat.size) }
}

async function copyAndHash(folder, ref, destination, signal) {
  signal?.throwIfAborted()
  const { fd } = openVideoInput(folder, ref)
  const digest = createHash('sha256')
  await pipeline(
    fs.createReadStream(null, { fd }),
    new Transform({
      transform(chunk, _, callback) {
        digest.update(chunk)
        callback(null, chunk)
      }
    }),
    fs.createWriteStream(destination, { flags: 'wx', mode: 0o600 }),
    { signal }
  )
  assertVideoInput(folder, ref)
  return digest.digest('hex')
}

function prune(folder) {
  const entries = fs.readdirSync(folder, { withFileTypes: true })
  const parts = []
  for (const entry of entries) {
    const match = partName.exec(entry.name)
    const temporary = stagingName.test(entry.name)
    if ((!match && !temporary) || !entry.isFile()) continue
    const info = fs.lstatSync(path.join(folder, entry.name), { throwIfNoEntry: false })
    if (!info?.isFile() || info.nlink !== 1) continue
    if (match) parts.push({ key: match[1], info })
    else if (Date.now() - info.mtimeMs > 24 * 3600000)
      fs.rmSync(path.join(folder, entry.name), { force: true })
  }
  parts.sort((left, right) => right.info.mtimeMs - left.info.mtimeMs)
  let bytes = 0
  for (const [index, { key, info }] of parts.entries()) {
    bytes += info.size
    if (index < maxParts && bytes <= maxBytes) continue
    fs.rmSync(path.join(folder, key + '.mov'), { force: true })
    fs.rmSync(path.join(folder, key + '.json'), { force: true })
  }
}

export function segmentCache(folder) {
  let base
  let identity
  try {
    base = videoMetadata(folder, 'render-parts', true)
    identity = fs.lstatSync(base, { bigint: true })
  } catch {
    // Rendering remains available when an optional cache is unavailable.
    return null
  }
  function current() {
    try {
      if (videoMetadata(folder, 'render-parts') !== base) return false
      const info = fs.lstatSync(base, { bigint: true })
      return info.isDirectory() && info.dev === identity.dev && info.ino === identity.ino
    } catch {
      return false
    }
  }
  return {
    async restore(key, destination, signal) {
      if (!current()) return false
      let attempted = false
      let reusable = false
      try {
        signal?.throwIfAborted()
        const part = regular(base, key + '.mov')
        const seal = readVideoJSON(base, regular(base, key + '.json'), 1024)
        if (!sha256.test(seal.sha256) || seal.size !== part.size) return false
        attempted = true
        const digest = await copyAndHash(base, part, destination, signal)
        reusable = digest === seal.sha256 && current()
      } catch {
        signal?.throwIfAborted()
      } finally {
        if (attempted && !reusable) fs.rmSync(destination, { force: true })
      }
      return reusable
    },
    async save(key, folder, relative, signal) {
      if (!current()) return
      const staging = path.join(base, '.' + randomUUID() + '.tmp')
      try {
        signal?.throwIfAborted()
        const part = regular(folder, relative)
        if (part.size > maxBytes) return
        const digest = await copyAndHash(folder, part, staging, signal)
        if (!current()) return
        locked(path.join(base, 'lock.db'), () => {
          signal?.throwIfAborted()
          const target = checkedPath(base, key + '.mov')
          const seal = checkedPath(base, key + '.json')
          fs.renameSync(staging, target)
          writeText(seal, JSON.stringify({ sha256: digest, size: part.size }) + '\n')
          prune(base)
        })
      } catch {
        signal?.throwIfAborted()
      } finally {
        if (current())
          try {
            fs.rmSync(staging, { force: true })
          } catch {
            // A later cache write can remove an abandoned cache temporary.
          }
      }
    }
  }
}
