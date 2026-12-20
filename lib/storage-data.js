import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { fields, templates } from './templates.js'
import { check } from './storage-files.js'

export function object(value, label) {
  check(value && typeof value === 'object' && !Array.isArray(value), 'Expected ' + label)
  return value
}

export function string(value, label, max, required = false) {
  check(
    typeof value === 'string' && value.length <= max && (!required || value.trim()),
    label + ' must be ' + (required ? '1' : '0') + '–' + max + ' characters'
  )
  return required ? value.trim() : value
}

export function style(value) {
  const result = {}
  for (const [key, text] of Object.entries(object(value, 'style'))) {
    check(Object.hasOwn(fields, key), 'Unknown style field ' + key)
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
  const retired = new Set(project.files.filter((file) => file.retired).map((file) => file.id))
  const result = rows(array, 'notes', (row) => {
    const old = existing.get(row.id)
    check(old ? old.fileId === row.fileId : files.has(row.fileId), 'Missing or changed review target')
    check(old || !retired.has(row.fileId), 'Restore the draft before commenting')
    const note = {
      fileId: row.fileId,
      ...(old?.fromFileId && { fromFileId: old.fromFileId }),
      text: string(row.text, 'Comment', 4000, true),
      createdAt: old?.createdAt ?? new Date().toISOString(),
      resolved: row.resolved ?? false
    }
    check(typeof note.resolved === 'boolean', 'Invalid review status')
    const addressed = Object.hasOwn(row, 'addressed') ? row.addressed : old?.addressed
    if (addressed !== undefined) {
      check(typeof addressed === 'boolean', 'Invalid feedback status')
      note.addressed = addressed
    }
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
    if (row.slideKey != null) {
      check(note.slide && !/\s/.test(row.slideKey), 'Choose a deck slide')
      note.slideKey = string(row.slideKey, 'Slide identifier', 300, true)
    }
    if (row.stage != null) {
      check(note.slideKey && Number.isSafeInteger(row.stage) && row.stage > 0, 'Invalid slide stage')
      note.stage = row.stage
    }
    if (row.stageLabel != null) {
      check(note.stage, 'Choose a stage')
      note.stageLabel = string(row.stageLabel, 'Stage label', 500)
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
  const byId = new Map(result.map((note) => [note.id, note]))
  for (const note of project.notes) {
    if (retired.has(note.fileId)) {
      check(isDeepStrictEqual(note, byId.get(note.id)), 'Restore the draft before changing feedback')
    }
  }
  return result
}

function beats(array, project, key = 'beats') {
  const fileIds = new Set(project.files.map((file) => file.id))
  const previous = new Map(project[key]?.map((row) => [row.id, row]))
  return rows(array, 'beats', (row) => {
    const assets = row.assets ?? []
    check(Array.isArray(assets) && assets.every((id) => fileIds.has(id)), 'Missing beat attachment')
    const result = {
      title: string(row.title, 'Beat title', 300, true),
      body: string(row.body ?? '', 'Beat text', 100000),
      assets: [...new Set(assets)]
    }
    const episode = Object.hasOwn(row, 'episode') ? row.episode : previous.get(row.id)?.episode
    if (episode !== undefined) {
      check(Number.isSafeInteger(episode) && episode > 0, 'Invalid episode number')
      result.episode = episode
    }
    // Older clients do not know these optional fields. Preserve them on edits by ID.
    for (const [key, label, max] of [
      ['speakerNotes', 'Speaker notes', 16000],
      ['visualIdea', 'Visual idea', 4000]
    ]) {
      const value = Object.hasOwn(row, key) ? row[key] : previous.get(row.id)?.[key]
      if (value !== undefined && string(value, label, max).trim()) result[key] = value
    }
    return result
  })
}

// Keep the canonical design link only. Share parameters and fragments can
// contain credentials and never belong in the manifest or its history.
export function normalizeEditUrl(value) {
  const clean = typeof value === 'string' ? value.trim().split(/[?#]/, 1)[0] : ''
  check(
    /^https:\/\/www\.canva\.com\/(?:design\/(?:[a-zA-Z0-9_-]+\/){1,2}edit|d\/[a-zA-Z0-9_-]+)\/?$/.test(
      clean
    ),
    'Use a Canva design edit URL on https://www.canva.com'
  )
  return new URL(clean).href.replace(/\/$/, '')
}

function graphicOptions(array, project) {
  check(Array.isArray(array), 'Expected graphic options')
  const files = new Map(project.files.map((file) => [file.id, file]))
  const seen = new Set()
  return array.map((row) => {
    const { fileId, title, source = 'local', editUrl, page } = object(row, 'graphic option')
    const file = files.get(fileId)
    check(
      file?.kind === 'asset' && /\.(?:png|jpe?g|webp|svg)$/i.test(file.name),
      'Choose an image asset'
    )
    check(!seen.has(fileId), 'Duplicate graphic option')
    seen.add(fileId)
    check(source === 'local' || source === 'canva', 'Unknown graphic source')
    const option = { fileId, title: string(title, 'Graphic title', 140, true), source }
    if (editUrl !== undefined) option.editUrl = normalizeEditUrl(editUrl)
    if (page !== undefined) {
      check(Number.isSafeInteger(page) && page > 0, 'Invalid graphic page')
      option.page = page
    }
    return option
  })
}

export function patchProject(project, patch) {
  for (const [key, value] of Object.entries(object(patch, 'project changes'))) {
    switch (key) {
      case 'name':
        project.name = string(value, 'Name', 140, true)
        if (project.projectOnly) project.productionName = project.name
        break
      case 'archived':
        check(typeof value === 'boolean', 'Invalid archive status')
        project.archived = value
        break
      case 'brief':
        project.brief = string(value, 'Brief', 100000)
        break
      case 'mode':
        check(!project.fixedMode || project.mode === value, 'A production’s format is fixed')
        project.mode = mode(value)
        break
      case 'style':
        project.style = style(value)
        break
      case 'beats':
        project.beats = beats(value, project)
        break
      case 'shortBeats':
        check(
          !project.projectOnly &&
            (project.mode === 'video' || (!project.fixedMode && project.shortBeats !== undefined)),
          'Choose a video production'
        )
        project.shortBeats = beats(value, project, key)
        break
      case 'options':
        project.options = graphicOptions(value, project)
        break
      case 'choice':
        project.choice = value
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
  // Validate against the final option set regardless of the patch key order.
  if (project.choice !== null && !project.options.some((row) => row.fileId === project.choice)) {
    check(!Object.hasOwn(patch, 'choice'), 'Choose an existing graphic option')
    project.choice = null
  }
}

export function newProject({ name, template = 'blank', mode, brief = '' }) {
  const project = {
    id: randomUUID(),
    revision: 0,
    files: [],
    style: {},
    notes: [],
    options: [],
    choice: null,
    references: [],
    proposal: null,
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
    if (key === 'options') return 'graphic options (' + after.options.length + ')'
    if (key === 'choice') {
      const file = after.files.find((file) => file.id === (after.choice ?? before.choice))
      return (
        (after.choice ? 'graphic choice' : 'cleared graphic choice') + (file ? ' · ' + file.name : '')
      )
    }
    if (key === 'mode') return after.mode + ' view'
    if (key === 'archived') return after.archived ? 'archived' : 'restored from archive'
    if (key === 'shortBeats') return 'shorts (' + after.shortBeats.length + ' beats)'
    if (key === 'beats') return 'story (' + after.beats.length + ' beats)'
    return key
  })
  if (before.choice && !after.choice && !Object.hasOwn(patch, 'choice')) {
    labels.push(
      'cleared graphic choice · ' + before.files.find((file) => file.id === before.choice).name
    )
  }
  return 'Updated ' + labels.join(', ')
}
