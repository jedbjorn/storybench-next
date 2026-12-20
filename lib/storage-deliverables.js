import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { check } from './storage-files.js'
import { normalizeEditUrl, object, string } from './storage-data.js'
import { address } from './storage-style.js'

const common = ['title', 'format', 'tags']
const publishing = ['titles', 'description', 'thumbnailIds', 'canvaUrl']
const video = [...publishing, 'thumbnailId', 'captionId']
const draft = ['previousId']
const release = ['consumed', 'consumedAt', 'url']
const generated = ['sourceId', 'titlesId', 'descriptionId']
const editable = ['retired', ...common, ...video, ...draft, ...release]
const image = /\.(png|jpe?g|webp|svg|avif|gif)$/i
const caption = /\.(vtt|srt)$/i
export const movie = /\.(mp4|mov|webm|mkv|m4v)$/i

function list(value, label, count, limit) {
  check(Array.isArray(value) && value.length <= count, 'Choose up to ' + count + ' ' + label)
  const values = value.map((s) => string(s, label, limit, true))
  check(new Set(values).size === values.length, 'Duplicate ' + label)
  return values
}

function date(value) {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN
  check(Number.isFinite(ms), 'Invalid publication date')
  const iso = new Date(ms).toISOString()
  check(value === iso || value === iso.slice(0, 10), 'Invalid publication date')
  return value
}

function checkAttachment(files, file, id, type, message) {
  const item = files.get(id)
  check(
    item &&
      type.test(item.name) &&
      ((item.kind === 'asset' && item.path.startsWith('Assets/')) ||
        (file.kind === 'release' &&
          file.path &&
          (file.sourceId || file.packaged) &&
          path.posix.dirname(item.path) === path.posix.dirname(file.path))),
    message
  )
}

function apply(files, file, patch) {
  check(['draft', 'release'].includes(file.kind) && file.mode, 'Choose a draft or release')
  const isDraft = file.kind === 'draft'
  for (const [key, value] of Object.entries(object(patch, 'deliverable changes'))) {
    check(
      key === 'retired' ||
        common.includes(key) ||
        (isDraft ? draft : release).includes(key) ||
        (video.includes(key) && file.mode === 'video' && movie.test(file.name)),
      'Unsupported deliverable field ' + key
    )
    switch (key) {
      case 'title':
        file.title = string(value, 'Title', 300).trim()
        break
      case 'format':
        check(
          file.mode === 'slides' ? value === 'presentation' : ['long', 'short'].includes(value),
          'Choose a compatible format'
        )
        file.format = value
        break
      case 'tags':
        file.tags = list(value, 'tags', 30, 80)
        break
      case 'titles':
        file.titles = list(value, 'titles', 3, 300)
        break
      case 'description':
        file.description = string(value, 'Description', 16000)
        break
      case 'canvaUrl': {
        check(!isDraft, 'Add a Canva link in Release')
        const url = string(value, 'Canva URL', 2048).trim().split(/[?#]/, 1)[0]
        if (value === '') file.canvaUrl = ''
        else if (/^https:\/\/canva\.link\/[a-zA-Z0-9_-]+\/?$/.test(url)) file.canvaUrl = url
        else file.canvaUrl = normalizeEditUrl(url)
        break
      }
      case 'thumbnailIds':
        file.thumbnailIds = list(value, 'thumbnails', 3, 128)
        for (const id of file.thumbnailIds)
          checkAttachment(files, file, id, image, 'Choose an image asset')
        break
      case 'thumbnailId':
        file.thumbnailId = value
        break
      case 'captionId':
        if (value !== null) checkAttachment(files, file, value, caption, 'Choose an SRT or VTT asset')
        file.captionId = value
        break
      case 'retired':
      case 'consumed':
        check(typeof value === 'boolean', 'Invalid ' + key + ' status')
        file[key] = value
        break
      case 'previousId': {
        const previous = files.get(value)
        check(
          previous?.kind === 'draft' && previous.mode === file.mode && previous.id !== file.id,
          'Choose a different draft in this mode'
        )
        check(!file.previousId || file.previousId === value, 'This draft already has a predecessor')
        file.previousId = value
        break
      }
      case 'consumedAt':
        file.consumedAt = value === null || value === '' ? null : date(value)
        break
      case 'url':
        file.url = value === '' ? '' : string(address(value), 'URL', 2048)
        break
    }
  }
  if (
    file.thumbnailId !== undefined &&
    file.thumbnailId !== null &&
    !file.thumbnailIds?.includes(file.thumbnailId)
  ) {
    check(!Object.hasOwn(patch, 'thumbnailId'), 'Choose a selected thumbnail from the list')
    file.thumbnailId = null
  }
  check(!file.retired || !file.consumed, 'Move a consumed release back to staged before retiring it')
  if (patch.consumed === false) file.consumedAt = null
  if (patch.consumed === true && !file.consumedAt) file.consumedAt = new Date().toISOString()
  check(!file.consumed || file.consumedAt, 'Choose a date or move the release back to staged')
  check(!file.consumedAt || file.consumed, 'Mark the release used before setting a date')
}

function pick(file, keys) {
  return Object.fromEntries(
    keys.filter((key) => Object.hasOwn(file, key)).map((key) => [key, file[key]])
  )
}

export function releaseInfo(file) {
  if (file?.kind !== 'release' || file.missing) return
  const deck = file.mode === 'slides'
  if (!deck && (file.mode !== 'video' || !movie.test(file.name))) return
  return {
    format: deck ? 'presentation' : (file.format ?? 'unclassified'),
    releaseState: file.retired ? 'retired' : file.consumed ? 'consumed' : 'staged'
  }
}

// Agents can classify staged releases and prepare video publishing materials.
// The creator controls staging, status, chosen title and chosen thumbnail.
export function editRelease(files, file, patch, videoOnly) {
  check(
    releaseInfo(file)?.releaseState === 'staged' && (!videoOnly || file.mode === 'video'),
    videoOnly ? 'Choose a staged video release' : 'Choose a staged release'
  )
  const keys = Object.keys(object(patch, 'release changes'))
  check(
    keys.length &&
      keys.every(
        (key) =>
          key === 'format' ||
          key === 'tags' ||
          (file.mode === 'video' && (publishing.includes(key) || key === 'captionId'))
      ),
    'Only format, tags and video publishing details can be updated by an agent'
  )
  if (file.thumbnailId && Object.hasOwn(patch, 'thumbnailIds'))
    check(
      Array.isArray(patch.thumbnailIds) && patch.thumbnailIds.includes(file.thumbnailId),
      'Keep the selected thumbnail'
    )
  apply(files, file, patch)
}

export function draftFormat(project, file) {
  if (file.format || file.mode !== 'video') return file.format
  const formats = new Set()
  for (const f of project.files)
    if (f.kind === 'release' && f.sourceId === file.id && !f.retired && !f.missing && f.format)
      formats.add(f.format)
  if (formats.size === 1) return [...formats][0]
}

export function checkSuccessor(project, previous, except) {
  const next = project.files.find((f) => f !== except && f.previousId === previous.id)
  check(!next, previous.name + ' was already replaced by ' + next?.name, 409)
}

// Only an explicit link supersedes a draft. The chain is independent of
// filenames, registration order and whether the creator later restores a cut.
export function editDeliverable(project, file, patch) {
  const files = new Map(project.files.map((item) => [item.id, item]))
  // Still read 2.1.0 draft metadata and carry it forward when staging.
  if (file.kind === 'draft')
    check(
      !Object.keys(object(patch, 'draft changes')).some(
        (key) => publishing.includes(key) || key === 'thumbnailId'
      ),
      'Add publishing details in Release'
    )
  const old = file.previousId
  apply(files, file, patch)
  if (file.kind === 'draft') file.retired ??= false
  if (file.previousId && file.previousId !== old) {
    const previous = files.get(file.previousId)
    for (let item = previous; item; item = files.get(item.previousId))
      check(item !== file, 'A draft cannot replace itself')
    check(!file.retired, 'Choose an active successor')
    checkSuccessor(project, previous, file)
    const format = draftFormat(project, previous)
    if (format) file.format ??= format
    previous.retired = true
    // Keep the original anchor and note ID through successive replacements.
    for (const note of project.notes) {
      if (note.fileId !== previous.id || note.resolved) continue
      note.fromFileId ??= previous.id
      note.fileId = file.id
    }
    return 'Replaced ' + previous.name + ' with ' + file.name
  }
  if (Object.hasOwn(patch, 'retired')) return (file.retired ? 'Retired ' : 'Restored ') + file.name
  if (Object.hasOwn(patch, 'consumed'))
    return (file.consumed ? 'Marked consumed · ' : 'Moved to staged · ') + file.name
  return 'Updated ' + file.kind + ' · ' + file.name
}

export function prepareRelease(project, original, patch) {
  check(original.kind === 'draft' && original.mode && !original.retired, 'Choose an active draft')
  const file = {
    kind: 'release',
    mode: original.mode,
    name: original.name,
    sourceId: original.id,
    ...pick(original, [...common, ...video])
  }
  apply(new Map(project.files.map((item) => [item.id, item])), file, patch)
  return file
}

export function validateDeliverables(project) {
  const files = new Map(project.files.map((item) => [item.id, item]))
  const visited = new Set()
  for (const file of project.files) {
    for (const [field, type] of [
      ['thumbnailSourceId', image],
      ['captionSourceId', caption]
    ]) {
      if (!Object.hasOwn(file, field)) continue
      const source = files.get(file[field])
      check(
        file.kind === 'release' &&
          file.mode === 'video' &&
          type.test(file.name) &&
          typeof file[field] === 'string' &&
          /^[a-zA-Z0-9_-]{1,128}$/.test(file[field]) &&
          (!source || (source.kind === 'asset' && type.test(source.name))),
        field === 'thumbnailSourceId' ? 'Invalid thumbnail source' : 'Invalid caption source'
      )
    }
    if (Object.hasOwn(file, 'packaged'))
      check(
        file.packaged === true &&
          !file.sourceId &&
          file.kind === 'release' &&
          file.mode === 'video' &&
          movie.test(file.name) &&
          file.path.split('/').length === 4,
        'Invalid video package'
      )
    const patch = pick(file, editable)
    if (Object.keys(patch).length) {
      const normalized = { ...file }
      apply(files, normalized, patch)
      check(isDeepStrictEqual(normalized, file), 'Invalid deliverable metadata')
    }
    for (const key of generated) {
      if (!Object.hasOwn(file, key)) continue
      if (file.mode === 'video' && movie.test(file.name)) {
        check(file.path.split('/').length === 4, 'Invalid video package folder')
      }
      const item = files.get(file[key])
      check(
        file.kind === 'release' &&
          (key === 'sourceId'
            ? typeof file[key] === 'string' &&
              /^[a-zA-Z0-9_-]{1,128}$/.test(file[key]) &&
              (!item || (item.kind === 'draft' && item.mode === file.mode))
            : (file.sourceId || file.packaged) &&
              item?.kind === 'release' &&
              item.name === key.slice(0, -2) + '.txt' &&
              path.posix.dirname(item.path) === path.posix.dirname(file.path)),
        'Invalid release attachment'
      )
    }
    if (!file.previousId || visited.has(file.id)) continue
    const chain = new Set()
    for (let item = file; item && !visited.has(item.id); item = files.get(item.previousId)) {
      check(!chain.has(item.id), 'Circular draft history')
      chain.add(item.id)
    }
    for (const id of chain) visited.add(id)
  }
}

export function unlinkMissing(file, ids) {
  for (const key of ['previousId', 'titlesId', 'descriptionId', 'captionId', 'thumbnailId']) {
    if (file[key] && !ids.has(file[key])) delete file[key]
  }
  if (file.thumbnailIds) file.thumbnailIds = file.thumbnailIds.filter((id) => ids.has(id))
}
