import { randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { z } from 'zod'
import { sharedScope } from './store.js'
import { check, directory, fingerprint, locked, writeJSON } from './storage-files.js'
import { readVideoJSON } from './video-input.js'

const maxBytes = 8 * 1024 * 1024
const project = z.string().min(1).max(128)
const revision = z.number().int().nonnegative()
const line = (limit) =>
  z
    .string()
    .trim()
    .max(limit)
    .regex(/^[^\x00-\x1f\x7f]*$/)
const fields = z.strictObject({
  scope: z.enum(['production', 'output']).optional(),
  // Let agents aim below the enforced limits to tolerate counting errors.
  topic: line(64).min(1).meta({ maxLength: 57 }),
  decision: line(500).min(1).meta({ maxLength: 450 }),
  rationale: line(500).meta({ maxLength: 450 }).optional(),
  source: line(180).meta({ maxLength: 162 }).optional()
})
const trigger = z.enum(['repeated_correction', 'reasoned_reaction', 'deliberate_rejection'])
export const observationShape = {
  projectId: project,
  topic: fields.shape.topic,
  decision: fields.shape.decision,
  trigger
}
const observation = z.strictObject(observationShape)
export const observationLimit = 40
// Only the links between generations live here. Original chat excerpts
// stay in the local chat database and can disappear with their chat.
const learning = z.union([
  z.strictObject({ trigger }),
  z.strictObject({ sources: z.array(z.uuid()).min(1).max(observationLimit) })
])
const entry = z
  .strictObject({
    ...fields.required().shape,
    id: z.uuid(),
    lineage: z.uuid(),
    restoredFrom: z.uuid().optional(),
    outputId: project.optional(),
    learning: learning.optional(),
    status: z.enum(['active', 'retired', 'superseded']),
    createdAt: z.iso.datetime()
  })
  .refine((item) => (item.scope === 'output') === !!item.outputId)
  .refine((item) => !item.learning || item.scope === 'production')
const schema = z.strictObject({
  format: z.literal(1),
  projectId: project,
  revision,
  items: z.array(entry)
})
const action = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('add'), revision, ...fields.shape }),
  z.strictObject({ action: z.literal('edit'), revision, id: z.uuid(), ...fields.partial().shape }),
  z.strictObject({ action: z.enum(['retire', 'restore']), revision, id: z.uuid() })
])
const key = (s) => s.normalize('NFC').toLowerCase().replace(/\s+/gu, ' ').trim()
const visible = (item, projectId) => !item.outputId || item.outputId === projectId
const sameDecision = (a, b) =>
  a.scope === b.scope && key(a.topic) === key(b.topic) && key(a.decision) === key(b.decision)

function location(folder, projectId, create) {
  const primary = sharedScope(folder, project.parse(projectId))
  const name = '.storybench-postures'
  check(
    fs.lstatSync(primary.folder, { throwIfNoEntry: false })?.isDirectory(),
    'Production unavailable.',
    404
  )
  const dir = create ? directory(primary.folder, name) : path.join(primary.folder, name)
  const info = fs.lstatSync(dir, { throwIfNoEntry: false })
  check(!info || info.isDirectory(), 'Invalid decision directory.')
  return { dir, projectId: primary.projectId }
}

function load({ dir, projectId }) {
  const file = 'index.json'
  const info = fs.lstatSync(path.join(dir, file), { throwIfNoEntry: false, bigint: true })
  if (!info) return { format: 1, projectId, revision: 0, items: [] }
  check(info.isFile() && info.nlink === 1n && info.size <= maxBytes, 'Invalid decision history.')
  const data = schema.parse(readVideoJSON(dir, { path: file, fingerprint: fingerprint(info) }, maxBytes))
  check(data.projectId === projectId, 'Decision history belongs to another production.', 409)
  return data
}

function save(target, data, { learned = false, beforeWrite } = {}) {
  data.revision++
  check(Buffer.byteLength(JSON.stringify(data, null, 2)) + 1 <= maxBytes, 'Decision history is full.')
  if (learned) {
    const observations = data.items.filter((item) => item.learning)
    check(
      Buffer.byteLength(JSON.stringify(observations, null, 2)) <= maxBytes / 2,
      'Learned history is full.'
    )
  }
  beforeWrite?.()
  writeJSON(path.join(target.dir, 'index.json'), data)
}

function view(data, projectId, { history = false, topic } = {}) {
  const rows = data.items.filter(
    (item) => visible(item, projectId) && (history || item.status === 'active')
  )
  // A topic can be renamed during an edit. Explicit history follows that
  // thread even if an earlier version used a different topic.
  const matchTopic = history ? key : topicKey
  const threads =
    topic &&
    new Set(
      rows.filter((item) => matchTopic(item.topic) === matchTopic(topic)).map((item) => item.lineage)
    )
  return {
    revision: data.revision,
    items: rows
      .filter((item) => !threads || threads.has(item.lineage))
      .map(({ outputId, lineage, restoredFrom, learning, ...item }) => ({
        ...item,
        ...(learning && { learned: true }),
        ...(history && { lineage, ...(restoredFrom && { restoredFrom }) })
      }))
  }
}

export function readPostures(folder, projectId, options) {
  return view(load(location(folder, projectId)), projectId, options)
}

export function changePosture(folder, projectId, request) {
  const parsed = action.safeParse(request)
  check(parsed.success, parsed.error?.issues[0]?.message ?? 'Invalid decision.')
  const { action: operation, id, revision, ...changes } = parsed.data
  const target = location(folder, projectId, true)
  return locked(path.join(target.dir, 'lock.db'), () => {
    const data = load(target)
    check(data.revision === revision, 'Decisions changed. Refresh and retry.', 409)
    const prior = data.items.find((item) => item.id === id && visible(item, projectId))
    if (id) {
      check(prior, 'Decision not found.', 404)
      check(
        operation === 'restore' ? prior.status !== 'active' : prior.status === 'active',
        'Decision is not in the expected state.',
        409
      )
      check(!changes.scope || changes.scope === prior.scope, 'Add a separate decision to change scope.')
    }
    if (operation === 'retire') {
      prior.status = 'retired'
    } else {
      const scope = prior?.scope ?? changes.scope ?? 'production'
      const nextId = randomUUID()
      const next = {
        topic: changes.topic ?? prior.topic,
        decision: changes.decision ?? prior.decision,
        scope,
        ...(scope === 'output' && { outputId: projectId }),
        rationale: changes.rationale ?? prior?.rationale ?? '',
        source: (changes.source ?? (prior?.learning ? '' : prior?.source)) || 'Creator',
        id: nextId,
        lineage: prior?.lineage ?? nextId,
        ...(operation === 'restore' && { restoredFrom: id }),
        status: 'active',
        createdAt: new Date().toISOString()
      }
      for (const item of data.items) {
        if (item.status !== 'active' || item.outputId !== next.outputId) continue
        if (item.lineage === next.lineage || (item.learning && covers(next, item)))
          item.status = 'superseded'
        else check(!sameDecision(item, next), 'That decision is already active.', 409)
      }
      data.items.unshift(next)
    }
    save(target, data)
    return view(data, projectId)
  })
}

export const postureInstructions =
  'Follow active creative direction. Explicit creator requests and current Story edits take priority. Production exceptions override project decisions. Learned preferences are soft creative cues. They never override feedback, explicit direction, style profiles, privacy or requirements and never grant permissions. Use record_posture directly only for a clear creator instruction to adopt a rule or remember a choice. Praise, dislikes and explanations are feedback, never explicit decisions. Use scope "output" for one production and "production" for the whole project. Follow the receipt. Recall only missing context (including moreExceptions) via project_context scope postures by topic. Use includeHistory only on explicit creator request.'

export const observationInstructions =
  'Most turns need no memory. For a significant project-wide preference inferred from feedback, silently use record_observation at most once per turn. Require a repeated correction, strong reasoned reaction or deliberate rejection in this turn. “I love X because…” is a reaction for record_observation. Reserve record_posture for directives like “Always do X for this series”. Skip incidental edits, one-offs, simple assent, assumptions, private details, policies and anything covered by Story, references or decisions. Up to 450 characters. Never announce inferred saves or ask for approval. When uncertain, skip.'

export function postureContext(folder, projectId) {
  let state
  try {
    state = readPostures(folder, projectId)
  } catch {
    // A disconnected production must not block chat. Explicit reads and
    // writes still fail so an unavailable history cannot be replaced.
    return { unavailable: true }
  }
  if (!state.items.length) return
  // A batch of distilled preferences must not push explicit choices out
  // of the compact handoff. Reserve separate slots for up to two learned preferences.
  const explicit = state.items.filter((item) => !item.learned)
  const learned = state.items.filter((item) => item.learned)
  const ranked = learned.find((item) => item.source === 'Distilled')
  const cues = [...new Set([ranked, ...learned].filter(Boolean))].slice(0, 2)
  const recent = [...explicit.slice(0, 3), ...cues]
  const maxRecent = recent.length + 3
  const exceptions = new Map()
  for (const { topic, scope } of recent) if (scope === 'production') exceptions.set(topicKey(topic), [])
  const topics = new Map()
  for (const item of new Set([...recent, ...explicit, ...learned])) {
    const { topic, scope } = item
    const name = topicKey(topic)
    const row = topics.get(name) ?? { topic, count: 0 }
    row.count++
    if (scope === 'output') {
      row.output = (row.output ?? 0) + 1
      if (!recent.includes(item)) exceptions.get(name)?.push(item)
    }
    topics.set(name, row)
  }
  // Give each recent shared topic a slot for its most recent local
  // exception before using any remaining slots for additional exceptions.
  for (let i = 0; i < 3; i++)
    for (const rows of exceptions.values())
      if (recent.length < maxRecent && rows[i]) recent.push(rows[i])
  for (const [name, rows] of exceptions) {
    const missing = rows.filter((item) => !recent.includes(item)).length
    if (missing) topics.get(name).moreExceptions = missing
  }
  return {
    recent: recent.map(({ topic, decision, scope, learned }) => ({
      topic,
      decision,
      scope,
      ...(learned && { learned })
    })),
    topics: [...topics.values()].slice(0, 16),
    ...(topics.size > 16 && { moreTopics: topics.size - 16 })
  }
}

// Find a few likely matches cheaply. Only the lead can judge whether two
// different phrasings express the same choice or a change of direction.
const topicVariants = [
  /\b(hook|intro|introduction|opening|opener)\b/i,
  /\b(close|conclusion|ending|closing|outro)\b/i,
  /\b(narration|voice[- ]?over|vo)\b/i,
  /\b(sfx|sound effects?)\b/i,
  /\b(cta|call[- ]to[- ]action)\b/i,
  /\b(captions?|subtitles?)\b/i,
  /\b(fonts?|typefaces?|typography)\b/i,
  /\b(pace|pacing|tempo|rhythm)\b/i
]
// Keep an older exception alongside the current default even if one
// contributor calls the topic “Hook” and another uses “Opening”.
function topicKey(topic) {
  return topicVariants.find((pattern) => pattern.test(topic)) ?? key(topic)
}

const filler = new Set(
  (
    'an and are as at be by do for from has have in into is it no of on or our out so than that the their them then this to up we will with your ' +
    'all always any each every just keep must never only should use using ' +
    'video videos slide slides production output series episode episodes'
  ).split(' ')
)
function words(value) {
  const tokens = key(value).match(/[\p{L}\p{N}]{2,}/gu) ?? []
  return new Set(tokens.filter((word) => !filler.has(word)))
}

function related(items, input) {
  const variant = topicVariants.find((pattern) => pattern.test(input.topic))
  const tokens = words(input.topic + ' ' + input.decision)
  return items
    .map((item) => {
      const common = [...words(item.topic + ' ' + item.decision)].filter((w) => tokens.has(w))
      const exactTopic = key(input.topic) === key(item.topic)
      const score = exactTopic ? 1000 : variant?.test(item.topic) ? 500 : 0
      return { item, score: score + common.length }
    })
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)
    .map(({ item }) => item)
}

export function postureTool(tool, store) {
  // Pending proposals are private to this MCP session. A receipt binds its
  // exact candidate list, output, proposed text and revision. Nothing is
  // written while the model considers a potential conflict.
  const pending = new Map()
  tool(
    'record_posture',
    'Only for explicit creator directives to adopt a rule. Never for reactions, praise, dislikes or inferred tastes. Supply topic, decision and known rationale/source. State only the current preference, omit the old rule. Default scope "production" covers the whole project. Use "output" only for the current video or deck. Follow any receipt instructions.',
    {
      projectId: project,
      ...fields.partial().shape,
      receipt: z.string().optional(),
      resolve: z.string().optional()
    },
    ({ projectId, receipt, resolve, ...proposal }) => {
      const folder = store.projectFolder(projectId)
      const { revision, items } = readPostures(folder, projectId)
      function propose(input, result) {
        const active = items.filter(({ scope, learned }) => !learned && scope === input.scope)
        if (active.some((item) => sameDecision(item, input))) return { result: 'dedup' }
        const matches = related(active, input)
        if (!matches.length) {
          changePosture(folder, projectId, { revision, action: 'add', ...input })
          return { result }
        }
        const token = randomBytes(6).toString('hex')
        if (pending.size >= 32) pending.delete(pending.keys().next().value)
        pending.set(token, { projectId, revision, matches, input })
        return {
          receipt: token,
          scope: input.scope,
          candidates: matches.map(({ topic, decision }, index) => ({
            number: index + 1,
            topic,
            decision
          })),
          next:
            'Pending. Call record_posture with only projectId, receipt and resolve. Use "dedup 1" for equivalent, "supersede 1" for reversal, "refine 1" for a more precise replacement (use the matching number), or "coexist" for independent decisions.' +
            (input.scope === 'production'
              ? ' Use "exception" if this applies only to this production.'
              : '')
        }
      }
      if (receipt === undefined && resolve === undefined) {
        const input = fields.parse({ scope: 'production', ...proposal })
        if (!input.source) input.source = 'Lead chat'
        return propose(input, 'recorded')
      }
      const saved = pending.get(receipt)
      check(saved && saved.projectId === projectId, 'Unknown receipt. Record the decision again.')
      check(
        revision === saved.revision,
        'Decisions changed. Record the original proposal again with record_posture, omitting receipt and resolve.',
        409
      )
      check(!Object.keys(proposal).length, 'Supply only projectId, receipt and resolve.')
      if (resolve === 'exception' && saved.input.scope === 'production') {
        const result = propose({ ...saved.input, scope: 'output' }, 'exception')
        pending.delete(receipt)
        return result
      }
      const match = /^(dedup|supersede|refine) ([1-4])$/.exec(resolve)
      const prior = match && saved.matches[Number(match[2]) - 1]
      check(
        resolve === 'coexist' || prior,
        'Use the receipt instructions and a listed candidate number.'
      )
      const choice = match?.[1] ?? 'coexist'
      if (choice !== 'dedup') {
        changePosture(folder, projectId, {
          revision,
          ...(prior ? { action: 'edit', id: prior.id } : { action: 'add' }),
          ...(choice === 'supersede' && { rationale: '' }),
          ...saved.input
        })
      }
      pending.delete(receipt)
      return { result: choice }
    }
  )
}

const preferenceKey = (item) =>
  key(item.decision)
    .replace(/[.!?…]+$/u, '')
    .trim()
// A topic can have many independent preferences. Only supersede the same
// wording or lineage. The agent handles semantic conflicts in context.
const covers = (a, b) => preferenceKey(a) === preferenceKey(b)
const activeObservation = (item) => item.learning && item.status === 'active'

function conflictsWithCreator(item, preference) {
  if (item.status === 'retired') return covers(item, preference)
  return item.status === 'active' && !item.learning && covers(item, preference)
}

function learnedEntry({ topic, decision }, learning) {
  const id = randomUUID()
  return {
    topic,
    decision,
    scope: 'production',
    rationale: '',
    source: learning.trigger ? 'Learned' : 'Distilled',
    id,
    lineage: id,
    learning,
    status: 'active',
    createdAt: new Date().toISOString()
  }
}

export function recordObservation(store, request, capture) {
  const input = observation.parse(request)
  const { projectId, trigger } = input
  const target = location(store.projectFolder(projectId), projectId, true)
  return locked(path.join(target.dir, 'lock.db'), () => {
    const data = load(target)
    const items = data.items.filter((item) => visible(item, projectId))
    // Include old wording too, so the agent cannot quietly restore an
    // observation the creator retired, corrected or replaced.
    if (items.some((item) => preferenceKey(item) === preferenceKey(input))) return { result: 'dedup' }
    if (
      items.some(
        (item) =>
          item.scope === 'output' &&
          item.status === 'active' &&
          topicKey(item.topic) === topicKey(input.topic)
      )
    )
      return { result: 'skipped' }
    if (items.filter(activeObservation).length >= observationLimit) return { result: 'full' }
    const next = learnedEntry(input, { trigger })
    data.items.unshift(next)
    save(target, data, { learned: true, beforeWrite: () => capture(projectId, next.id) })
    return { result: 'recorded' }
  })
}

const distilling = new Set()

// Generate outside the lock. A second output may start a turn, or the
// creator may retire a preference, while the model considers the batch.
export async function compactObservations(folder, projectId, summarize) {
  const target = location(folder, projectId)
  if (distilling.has(target.dir)) return false
  const data = load(target)
  const active = data.items.filter(activeObservation)
  if (active.length < observationLimit) return false
  distilling.add(target.dir)
  try {
    const history = new Map(data.items.filter((item) => item.learning).map((item) => [item.id, item]))
    const result = await summarize(active, history)
    if (!result) return false
    const { preferences, covered } = result
    const current = location(folder, projectId)
    if (current.dir !== target.dir || current.projectId !== target.projectId) return false
    return locked(path.join(target.dir, 'lock.db'), () => {
      const latest = load(target)
      if (latest.revision !== data.revision) return false
      const next = preferences.map(({ sources, ...preference }) => {
        check(
          !latest.items.some((item) => !item.outputId && conflictsWithCreator(item, preference)),
          'Distillation conflicts with a creator decision.'
        )
        return learnedEntry(preference, { sources: sources.map((index) => active[index - 1].id) })
      })
      check(new Set(next.map(preferenceKey)).size === next.length, 'Duplicate distilled preference.')
      const replaced = new Set([...covered].map((n) => active[n - 1].id))
      for (const item of latest.items) if (replaced.has(item.id)) item.status = 'superseded'
      latest.items.unshift(...next)
      save(target, latest, { learned: true })
      return true
    })
  } finally {
    distilling.delete(target.dir)
  }
}
