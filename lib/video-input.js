import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { check, checkedPath, fingerprint, relativePath } from './storage-files.js'

const videoFormats = {
  '.mp4': 'mov',
  '.mov': 'mov',
  '.m4v': 'mov',
  '.mkv': 'matroska',
  '.webm': 'matroska'
}
const audioFormats = { ...videoFormats, '.m4a': 'mov', '.wav': 'wav', '.mp3': 'mp3', '.flac': 'flac' }
export const videoPath = z
  .string()
  .min(1)
  .max(2048)
  .refine((value) => {
    try {
      relativePath(value)
      return true
    } catch {
      return false
    }
  }, 'Use a portable project-relative path')
export const videoInputRef = z.strictObject({ path: videoPath, fingerprint: z.string().min(1).max(512) })

export function videoFormat(file, kind = 'audio') {
  const ext = path.extname(file).toLowerCase()
  const format = (kind === 'source' ? videoFormats : audioFormats)[ext]
  check(
    format,
    kind === 'source' ? 'Use an MP4, MOV, M4V, MKV or WebM source.' : 'Unsupported audio input format.'
  )
  return format
}

function inspect(folder, relative) {
  check(
    fs.lstatSync(folder, { throwIfNoEntry: false })?.isDirectory(),
    'Production folder unavailable',
    404
  )
  const target = checkedPath(folder, relative)
  const info = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false })
  check(info?.isFile(), 'Video input unavailable: ' + relative, 404)
  return { target, fingerprint: fingerprint(info) }
}

export function captureVideoInput(folder, relative, kind) {
  videoPath.parse(relative)
  if (kind === 'json') check(path.extname(relative).toLowerCase() === '.json', 'Use a JSON input file.')
  else if (kind === 'picture')
    check(path.extname(relative).toLowerCase() === '.png', 'Use a PNG picture.')
  else videoFormat(relative, kind)
  return { path: relative, fingerprint: inspect(folder, relative).fingerprint }
}

export function assertVideoInput(folder, input) {
  const file = inspect(folder, input.path)
  check(file.fingerprint === input.fingerprint, 'Video input changed: ' + input.path, 409)
  return file.target
}

export function openVideoInput(folder, input) {
  const file = assertVideoInput(folder, input)
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const info = fs.fstatSync(fd, { bigint: true })
    check(
      info.isFile() && fingerprint(info) === input.fingerprint,
      'Video input changed: ' + input.path,
      409
    )
    return { fd, size: Number(info.size) }
  } catch (error) {
    fs.closeSync(fd)
    throw error
  }
}

export function readVideoJSON(folder, input, maxBytes) {
  const { fd, size } = openVideoInput(folder, input)
  try {
    check(size <= maxBytes, 'Video JSON input is too large.')
    const data = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const read = fs.readSync(fd, data, offset, size - offset, null)
      check(read > 0, 'Video input changed: ' + input.path, 409)
      offset += read
    }
    assertVideoInput(folder, input)
    try {
      return JSON.parse(data.toString('utf8').replace(/^\uFEFF/, ''))
    } catch {
      throw new Error('Invalid video JSON: ' + input.path)
    }
  } finally {
    fs.closeSync(fd)
  }
}

export function videoPage(rows, { offset = 0, limit = 20 } = {}) {
  const items = []
  let length = 0
  for (const row of rows.slice(offset, offset + limit)) {
    length += JSON.stringify(row).length
    if (items.length && length > 9500) break
    items.push(row)
  }
  const next = offset + items.length
  return { items, total: rows.length, ...(next < rows.length && { nextOffset: next }) }
}
