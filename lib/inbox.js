import fs from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { pipeline } from 'node:stream/promises'
import { check, directory, fileName, fingerprint } from './storage-files.js'

const uuid = (id) => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)
const lifetime = 24 * 60 * 60 * 1000
const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK

// Only opaque IDs become filenames. The original filename is display metadata
// until the store chooses an unoccupied destination in Assets or Source.
function inbox(store, scopeId) {
  check(scopeId === 'library' || uuid(scopeId), 'Invalid inbox scope.')
  if (scopeId !== 'library') store.projectFolder(scopeId)
  const dir = directory(directory(store.root, '.storybench'), 'inbox')
  const ids = new Set()
  const cutoff = Date.now() - lifetime
  for (const name of fs.readdirSync(dir)) {
    const [id, ext, extra] = name.split('.')
    if (!uuid(id) || extra !== undefined || !['json', 'data'].includes(ext)) continue
    const path = join(dir, name)
    const stat = fs.lstatSync(path, { throwIfNoEntry: false })
    if (!stat?.isFile() || stat.nlink !== 1) continue
    if (stat.mtimeMs <= cutoff) {
      // Expired or abandoned uploads are never importable, even if a busy
      // file on Windows has to wait until the next sweep for deletion.
      try {
        fs.unlinkSync(path)
      } catch {}
    } else if (ext === 'json') ids.add(id)
  }
  return { dir, ids, cutoff }
}

function lookup({ dir, cutoff, ids }, scopeId, id) {
  check(uuid(id), 'Invalid upload ID.')
  if (!ids.has(id)) return
  try {
    const fd = fs.openSync(join(dir, id + '.json'), flags)
    try {
      const info = fs.fstatSync(fd)
      if (!info.isFile() || info.nlink !== 1 || info.size > 4096 || info.mtimeMs <= cutoff) return
      const entry = JSON.parse(fs.readFileSync(fd, 'utf8'))
      if (entry.id !== id || entry.scopeId !== scopeId || !/^[a-f0-9]{64}$/.test(entry.hash)) return
      fileName(entry.name)
      const path = join(dir, id + '.data')
      const data = fs.lstatSync(path, { bigint: true })
      if (data.isFile() && data.nlink === 1n && fingerprint(data) === entry.stamp)
        return {
          id,
          name: entry.name,
          size: Number(data.size),
          path,
          stamp: entry.stamp,
          hash: entry.hash,
          time: info.mtimeMs
        }
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    // An invalid, replaced or unavailable upload is indistinguishable from
    // an ID belonging to another scope.
  }
}

export async function stageInbox(store, scopeId, name, readable) {
  fileName(name)
  check(typeof readable?.pipe === 'function', 'Select a file to upload.')
  const { dir } = inbox(store, scopeId)
  const id = randomUUID()
  const path = join(dir, id + '.data')
  const metadata = join(dir, id + '.json')
  const hash = createHash('sha256')
  const output = fs.createWriteStream(path, { flags: 'wx', mode: 0o600, flush: true })
  try {
    await pipeline(
      readable,
      async function* (chunks) {
        for await (const chunk of chunks) {
          hash.update(chunk)
          yield chunk
        }
      },
      output
    )
    const info = fs.lstatSync(path, { bigint: true })
    check(info.isFile() && info.nlink === 1n, 'Invalid upload.')
    // Publish the receipt only after the last byte reached disk.
    fs.writeFileSync(
      metadata,
      JSON.stringify({
        id,
        scopeId,
        name,
        hash: hash.digest('hex'),
        stamp: fingerprint(info)
      }),
      { flag: 'wx', mode: 0o600, flush: true }
    )
    return { id, name, size: Number(info.size) }
  } catch (error) {
    // An interrupted input can reject pipeline while the exclusive open is
    // still pending. Wait for the writer before removing its partial upload.
    output.destroy()
    if (!output.closed) await new Promise((resolve) => output.once('close', resolve))
    fs.rmSync(path, { force: true })
    fs.rmSync(metadata, { force: true })
    throw error
  }
}

export function purgeInbox(store, scopes) {
  const state = inbox(store, 'library')
  for (const id of state.ids) {
    for (const scope of scopes) {
      const entry = lookup(state, scope, id)
      if (!entry) continue
      fs.unlinkSync(entry.path)
      fs.unlinkSync(join(state.dir, id + '.json'))
      break
    }
  }
}

export async function listInbox(store, scopeId, { offset = 0, limit = 20 } = {}) {
  check(
    Number.isSafeInteger(offset) && offset >= 0 && Number.isInteger(limit) && limit >= 1 && limit <= 100,
    'Invalid inbox page.'
  )
  const state = inbox(store, scopeId)
  const rows = Array.from(state.ids, (id) => lookup(state, scopeId, id)).filter(Boolean)
  rows.sort((a, b) => b.time - a.time || a.id.localeCompare(b.id))
  const items = rows.slice(offset, offset + limit).map(({ id, name, size }) => ({ id, name, size }))
  const next = offset + items.length
  return { items, total: rows.length, ...(next < rows.length && { nextOffset: next }) }
}

async function destination(store, scopeId, productionId) {
  const child = scopeId !== 'library' && scopeId !== productionId
  if (child) {
    const project = await store.get(scopeId)
    check(
      project.projectOnly && project.outputIds.includes(productionId),
      'Choose a production in this project.'
    )
  }
  const target = await store.get(productionId)
  check(
    !target.disconnected && (!child || target.productionId === scopeId),
    'Choose a connected production.'
  )
  return target
}

// Keep the bytes pinned to the original upload. A change before EOF aborts
// the store's hidden partial file before it can become a visible asset.
async function* uploadedBytes(entry) {
  const input = await fs.promises.open(entry.path, flags)
  const verify = async () => {
    check(
      fingerprint(await input.stat({ bigint: true })) === entry.stamp,
      'Upload changed. Select the file again.'
    )
  }
  try {
    await verify()
    yield* input.createReadStream({ autoClose: false })
    await verify()
  } finally {
    await input.close()
  }
}

// Compare only same-size assets and sources in this destination. Cache a
// digest by filesystem identity so a changed file can never reuse it.
async function duplicate(store, target, entry, hashes) {
  for (const file of target.files) {
    if (file.size !== entry.size || !['asset', 'source'].includes(file.kind)) continue
    const path = await store.path(target.id, file.id)
    const info = fs.lstatSync(path, { bigint: true })
    check(info.isFile(), 'File changed during import.')
    const stamp = fingerprint(info)
    if (!hashes.has(stamp)) {
      const handle = await fs.promises.open(path, flags)
      try {
        check(fingerprint(await handle.stat({ bigint: true })) === stamp, 'File changed during import.')
        const hash = createHash('sha256')
        for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk)
        check(fingerprint(await handle.stat({ bigint: true })) === stamp, 'File changed during import.')
        hashes.set(stamp, hash.digest('hex'))
      } finally {
        await handle.close()
      }
    }
    if (hashes.get(stamp) === entry.hash) return file
  }
}

export async function importInbox(store, scopeId, items) {
  check(Array.isArray(items) && items.length >= 1 && items.length <= 100, 'Choose 1–100 uploads.')
  const state = inbox(store, scopeId)
  const targets = new Map()
  const hashes = new Map()
  const result = { items: [], imported: 0, duplicates: 0, failed: 0 }
  for (const item of items) {
    const { id, productionId, kind } = item ?? {}
    const ref = { ...(uuid(id) && { id }), ...(uuid(productionId) && { productionId }) }
    try {
      check(
        uuid(productionId) && ['asset', 'source'].includes(kind),
        'Choose a production and source or asset.'
      )
      check(
        Object.keys(item).every((key) => ['id', 'productionId', 'kind'].includes(key)),
        'Use an upload ID, production ID and kind only.'
      )
      const entry = lookup(state, scopeId, id)
      check(entry, 'Upload unavailable. Select the file again.')
      if (!targets.has(productionId))
        targets.set(productionId, await destination(store, scopeId, productionId))
      const target = targets.get(productionId)
      check(!target.projectOnly || kind === 'asset', 'Choose an asset for a shared project file.')
      const existing = await duplicate(store, target, entry, hashes)
      if (existing) {
        result.duplicates++
        result.items.push({ ...ref, status: 'duplicate', fileId: existing.id, path: existing.path })
        continue
      }
      const file = await store.addFile(
        productionId,
        { name: entry.name, kind },
        uploadedBytes(entry),
        'agent'
      )
      target.files.push(file)
      const info = fs.lstatSync(await store.path(productionId, file.id), { bigint: true })
      hashes.set(fingerprint(info), entry.hash)
      result.imported++
      result.items.push({ ...ref, status: 'imported', fileId: file.id, path: file.path })
    } catch (error) {
      result.failed++
      result.items.push({
        ...ref,
        status: 'failed',
        error:
          error.status && !error.message.includes(store.root)
            ? error.message
            : 'File unavailable. Retry the import.'
      })
    }
  }
  return result
}
