import { randomUUID } from 'node:crypto'
import { fields, templates } from './templates.js'
import { check } from './storage-files.js'

const styleFields = Object.keys(fields)

function object(value, label) {
  check(value && typeof value === 'object' && !Array.isArray(value), 'Expected ' + label)
  return value
}

function string(value, label, max, required = false) {
  check(
    typeof value === 'string' && value.length <= max && (!required || value.trim()),
    label + ' must be ' + (required ? '1' : '0') + '–' + max + ' characters'
  )
  return required ? value.trim() : value
}

export function style(value) {
  const result = {}
  for (const [key, text] of Object.entries(object(value, 'style'))) {
    check(styleFields.includes(key), 'Unknown style field ' + key)
    result[key] = string(text, key, 16000)
  }
  return result
}

export function policy(value) {
  const { workDays, draftDays, automatic } = object(value, 'retention settings')
  for (const days of [workDays, draftDays]) {
    check(Number.isInteger(days) && days >= 0 && days <= 3650, 'Retention must be 0–3650 whole days')
  }
  check(typeof automatic === 'boolean', 'Choose whether automatic cleanup is enabled')
  return { workDays, draftDays, automatic }
}

export function mode(value) {
  check(value === 'video' || value === 'slides', 'Choose video or slides')
  return value
}

function rows(array, label, map) {
  check(Array.isArray(array), 'Expected an array of ' + label)
  const ids = new Set()
  return array.map((row) => {
    object(row, label)
    const id = row.id ?? randomUUID()
    check(
      typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id) && !ids.has(id),
      'Invalid or duplicate ID in ' + label
    )
    ids.add(id)
    return { id, ...map(row) }
  })
}

function notes(array, project) {
  const existing = new Map(project.notes.map((note) => [note.id, note]))
  const files = new Set(project.files.map((file) => file.id))
  return rows(array, 'notes', (row) => {
    const old = existing.get(row.id)
    check(old ? old.fileId === row.fileId : files.has(row.fileId), 'Missing or changed review target')
    const note = {
      fileId: row.fileId,
      text: string(row.text, 'Comment', 4000, true),
      createdAt: old?.createdAt ?? new Date().toISOString(),
      resolved: row.resolved ?? false
    }
    check(typeof note.resolved === 'boolean', 'Invalid review status')
    if (row.time != null) {
      check(Number.isFinite(row.time) && row.time >= 0, 'Invalid start time')
      note.time = row.time
    }
    if (row.end != null) {
      check(Number.isFinite(row.end) && row.end >= note.time, 'Invalid end time')
      note.end = row.end
    }
    if (row.slide != null) {
      check(Number.isSafeInteger(row.slide) && row.slide > 0, 'Invalid slide')
      note.slide = row.slide
    }
    if (row.box != null) {
      const { x, y, w, h } = row.box
      check(
        [x, y, w, h].every(Number.isFinite) &&
          x >= 0 &&
          y >= 0 &&
          w > 0 &&
          h > 0 &&
          x + w <= 1.000011 &&
          y + h <= 1.000011,
        'Annotation must fit inside the frame'
      )
      note.box = { x, y, w, h }
    }
    return note
  })
}

function beats(array, project) {
  const fileIds = new Set(project.files.map((file) => file.id))
  return rows(array, 'beats', (row) => {
    const assets = row.assets ?? []
    check(Array.isArray(assets) && assets.every((id) => fileIds.has(id)), 'Missing beat attachment')
    return {
      title: string(row.title, 'Beat title', 300, true),
      body: string(row.body ?? '', 'Beat text', 100000),
      assets: [...new Set(assets)]
    }
  })
}

export function patchProject(project, patch) {
  for (const [key, value] of Object.entries(object(patch, 'project changes'))) {
    switch (key) {
      case 'name':
        project.name = string(value, 'Name', 140, true)
        break
      case 'brief':
        project.brief = string(value, 'Brief', 100000)
        break
      case 'mode':
        project.mode = mode(value)
        break
      case 'style':
        project.style = style(value)
        break
      case 'beats':
        project.beats = beats(value, project)
        break
      case 'notes':
        project.notes = notes(value, project)
        break
      case 'template':
        check(typeof value === 'string' && Object.hasOwn(templates, value), 'Unknown template')
        project.template = value
        break
      default:
        check(false, 'Unknown project field ' + key)
    }
  }
}

export function newProject({ name, template = 'blank', mode, brief = '' }) {
  const project = {
    id: randomUUID(),
    revision: 0,
    files: [],
    style: {},
    notes: [],
    history: []
  }
  patchProject(project, { name, template, brief })
  const preset = templates[template]
  patchProject(project, {
    mode: mode ?? preset.mode,
    beats: preset.beats.map((title) => ({ title }))
  })
  return project
}

export function summarize(patch, before, after) {
  const labels = Object.keys(patch).map((key) => {
    if (key === 'notes') {
      const old = new Map(before.notes.map((note) => [note.id, note.resolved]))
      const added = after.notes.filter((note) => !old.has(note.id))
      if (added.length === 1)
        return 'comment on ' + after.files.find((file) => file.id === added[0].fileId)?.name
      if (added.length) return added.length + ' comments'
      if (after.notes.length < before.notes.length) return 'feedback list'
      if (after.notes.some((note) => note.resolved !== old.get(note.id))) return 'review status'
      return 'feedback'
    }
    if (key === 'mode') return after.mode + ' view'
    if (key === 'beats') return 'story (' + after.beats.length + ' beats)'
    return key
  })
  return 'Updated ' + labels.join(', ')
}
