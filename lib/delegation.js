import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { check } from './storage-files.js'
import { validModel, validEffort } from './chat-clients.js'

const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)
const choice = z.strictObject({
  provider: key,
  model: z.string().refine(validModel),
  effort: z.string().refine(validEffort)
})
const role = z
  .strictObject({
    id: key,
    label: z
      .string()
      .trim()
      .min(1)
      .max(100)
      .regex(/^[^\x00-\x1f\x7f]+$/),
    // Unedited roles still resolve their model families from the live catalogs.
    choices: z.array(choice).max(12).optional()
  })
  .refine((row) => row.choices !== undefined || Object.hasOwn(balanced, row.id))
const roles = z
  .array(role)
  .min(1)
  .max(24)
  .refine((rows) => new Set(rows.map((r) => r.id)).size === rows.length)
const preset = z.enum(['balanced', 'eco', 'quality', 'iteration'])
const preferences = z.strictObject({ preset, edits: z.partialRecord(preset, roles) })
const request = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('read'), refresh: z.boolean().optional() }),
  z.strictObject({ action: z.literal('select'), preset }),
  z.strictObject({ action: z.literal('save'), preset, roles }),
  z.strictObject({ action: z.literal('reset'), preset })
])
const selection = choice.partial().extend({ role: key })

function validated(schema, value) {
  const result = schema.safeParse(value)
  check(result.success, 'Invalid delegation settings. Check the preset, role IDs and model choices.')
  return result.data
}

// Only desktop preferences control routing. Never load settings from a library.
function settings(home) {
  const dir = join(home, '.local/state/storybench-next')
  function file() {
    const folder = lstatSync(dir, { throwIfNoEntry: false })
    check(!folder || folder.isDirectory(), 'Invalid Storybench settings directory')
    const path = join(dir, 'delegation-presets.json')
    const stat = lstatSync(path, { throwIfNoEntry: false })
    check(
      !stat || (stat.isFile() && stat.nlink === 1 && stat.size <= 1024 * 1024),
      'Invalid delegation settings file'
    )
    return { path, stat }
  }
  return {
    load() {
      const { path, stat } = file()
      if (!stat) return
      try {
        return validated(preferences, JSON.parse(readFileSync(path, 'utf8')))
      } catch {
        throw Error('Unreadable delegation settings. Check ' + path + '.')
      }
    },
    save(value) {
      const { path } = file()
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const temp = path + '.' + randomUUID()
      try {
        writeFileSync(temp, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx', flush: true })
        renameSync(temp, path)
      } finally {
        rmSync(temp, { force: true })
      }
    }
  }
}

const balanced = {
  design: [
    ['Astra', 'high'],
    ['Fable', 'high'],
    ['Opus', 'high']
  ],
  bulk: [
    ['Sonnet', 'high'],
    ['Sol', 'high']
  ],
  research: [
    ['Sonnet', 'high'],
    ['Sol', 'high']
  ],
  review: [
    ['Opus', 'medium'],
    ['Sol', 'high']
  ]
}
const iterationLabels = {
  design: 'Creative design',
  bulk: 'Edit assembly and technical checks',
  research: 'Briefs and story arcs',
  review: 'Output QA'
}
const nativeClient = { Astra: 'codex', Sol: 'codex', Fable: 'claude', Opus: 'claude', Sonnet: 'claude' }
const standardRoles = (preset) =>
  Object.keys(balanced).map((id) => ({
    id,
    label: preset === 'iteration' ? iterationLabels[id] : id[0].toUpperCase() + id.slice(1)
  }))

function familyVersion(model, family) {
  const before = new RegExp(
    '(?:^|[^a-z0-9])(\\d{1,2}(?:[. _-]\\d{1,2}){0,2})[ ._-]+' + family + '\\b',
    'i'
  )
  const after = new RegExp('\\b' + family + '[ ._-]+(\\d{1,2}(?:[. _-]\\d{1,2}){0,2})(?!\\d)', 'i')
  const parts = [model.name, model.id.split('/').at(-1)]
  for (const value of parts) {
    const found = (value.match(before) || value.match(after))?.[1]
    if (found)
      return found.split(/[^0-9]+/).reduce((n, part, index) => n + Number(part) * 100 ** (2 - index), 0)
  }
  return 0
}

function familyChoice(catalogs, family, effort) {
  const word = new RegExp('\\b' + family + '\\b', 'i')
  const specialized = /\b(pro|healthcare|mini|nano|fast|thinking|preview|beta|retired)\b/i
  const matches = catalogs.flatMap(({ id: provider, models }) =>
    models
      .filter((model) => {
        const name = model.id.split('/').at(-1) + ' ' + model.name.replace(/\([^)]*\)/g, '')
        return model.id !== 'default' && word.test(name) && !specialized.test(name)
      })
      .map((model) => ({
        provider,
        model,
        version: familyVersion(model, family),
        effort: effort ? model.efforts.find((e) => e.toLowerCase() === effort.toLowerCase()) : ''
      }))
  )
  const best = matches
    .filter((row) => row.effort !== undefined)
    .sort(
      (a, b) =>
        b.version - a.version ||
        Number(b.provider === nativeClient[family]) - Number(a.provider === nativeClient[family]) ||
        Number(b.model.id.toLowerCase() === family.toLowerCase()) -
          Number(a.model.id.toLowerCase() === family.toLowerCase()) ||
        a.provider.localeCompare(b.provider) ||
        a.model.id.localeCompare(b.model.id)
    )[0]
  return best
    ? { choice: { provider: best.provider, model: best.model.id, effort: best.effort } }
    : { unavailable: matches.length ? 'Effort unavailable' : 'Model unavailable' }
}

// Leads use the client's own effort. A valid lead need not support the
// particular effort levels required by a worker preset.
export function leadModel(catalog) {
  if (catalog?.signInRequired || !catalog?.models?.length) return ''
  const { id, models } = catalog
  const families = { codex: ['Sol'], claude: ['Sonnet'], opencode: ['Sol', 'Sonnet'] }[id]
  // OpenCode can connect several accounts, including local-only providers.
  // Keep the configured account and only choose among its models.
  let eligible = models
  if (id === 'opencode') {
    const preferred = models.find((m) => m.default)
    if (!preferred && new Set(models.map((m) => m.id.split('/')[0])).size !== 1) return ''
    const prefix = (preferred || models[0]).id.split('/')[0] + '/'
    eligible = models.filter((m) => m.id.startsWith(prefix))
  }
  for (const family of families || []) {
    const { choice } = familyChoice([{ id, models: eligible }], family)
    if (choice) return choice.model
  }
  return ''
}

function presetRecommendations(catalogs, preset, role, overrideEffort) {
  const defaults = preset === 'iteration' && role === 'review' ? balanced.design : balanced[role]
  return defaults.map(([family, effort], index) => {
    if (preset === 'quality') {
      effort = 'high'
      if (role === 'review' && index === 1) family = 'Astra'
    }
    if (preset === 'eco') effort = effort === 'high' ? 'medium' : 'low'
    effort = overrideEffort ?? effort
    return { family, effort, ...familyChoice(catalogs, family, effort) }
  })
}

// Prefer the exact selector. A family like "opus" may match one whole token
// of a model name. Never break ties by guessing the newest version or vendor.
function match(catalogs, name, aliases) {
  const rows = catalogs.flatMap((c) => c.models.map((model) => ({ provider: c.id, model })))
  let hits = rows.filter((r) => r.model.id === name)
  if (aliases && !hits.length) hits = rows.filter((r) => r.model.id.toLowerCase() === name.toLowerCase())
  if (aliases && !hits.length) hits = rows.filter((r) => r.provider + '/' + r.model.id === name)
  if (aliases && !hits.length)
    hits = rows.filter((r) => r.model.name.toLowerCase() === name.toLowerCase())
  if (aliases && !hits.length && /^[a-z0-9]+$/i.test(name)) {
    hits = rows.filter(({ model }) =>
      [model.id.split('/').at(-1), model.name].some((s) =>
        s
          .toLowerCase()
          .split(/[^a-z0-9]+/)
          .includes(name.toLowerCase())
      )
    )
  }
  check(
    hits.length !== 0,
    'Model ' + name + ' is unavailable. Check the selected CLIs and refresh models.'
  )
  check(hits.length === 1, 'Model ' + name + ' is ambiguous. Choose the exact CLI and model.')
  return hits[0]
}

// One-time model names may be aliases. Saved choices always
// refer to exact selectors so a disappearing model cannot retarget a job.
function candidate(catalogs, { provider, model, effort }, aliases = false) {
  const eligible = provider ? catalogs.filter((c) => c.id === provider) : catalogs
  check(eligible.length, provider ? provider + ' is unavailable.' : 'No coding CLI is installed.')
  if (!model) {
    check(provider, 'Choose a CLI to use its default model.')
    const preferred = eligible[0].models.find((m) => m.default)
    check(
      !effort || preferred?.efforts.includes(effort),
      'The CLI default model does not advertise effort ' + effort + '. Choose a model or reset effort.'
    )
    return { provider, model: '', effort: effort || '' }
  }
  const found = match(eligible, model, aliases)
  check(
    !effort || found.model.efforts.includes(effort),
    found.model.id +
      ' does not offer effort ' +
      effort +
      '. Choose an advertised effort or the CLI default.'
  )
  return { provider: found.provider, model: found.model.id, effort: effort || '' }
}

export function delegationService({ home = homedir(), discover, inspect }) {
  const desktop = settings(home)
  const preferences = () => desktop.load() || { preset: 'iteration', edits: {} }
  function read() {
    const { preset, edits } = preferences()
    return { preset, roles: edits[preset] }
  }
  async function available(refresh, warnings, provider) {
    const installed = discover().filter((c) => c.executable && (!provider || provider === c.id))
    const catalogs = await Promise.all(
      installed.map(async (client) => {
        const { id, name } = client
        let info
        try {
          info = await inspect(client, refresh)
        } catch {
          /* a missing catalog must not hide other clients */
        }
        // Signed-out clients can still return a full built-in catalog.
        // Keep them out of automatic worker routes until sign-in.
        const models = (info?.signInRequired ? [] : info?.models || [])
          .filter((m) => m.id && validModel(m.id))
          .map((m) => {
            const efforts = (m.efforts || []).filter((e) => e && validEffort(e))
            return {
              id: m.id,
              name: m.name || m.id,
              efforts,
              ...(m.default && { default: true }),
              ...(efforts.includes(m.defaultEffort) && { defaultEffort: m.defaultEffort })
            }
          })
        return {
          id,
          name,
          ...(info?.version && { version: info.version }),
          ...(info?.signInRequired && { signInRequired: true }),
          models
        }
      })
    )
    if (!catalogs.length) warnings.add('No coding CLI found. Install and sign in to a supported agent.')
    for (const c of catalogs)
      if (c.signInRequired) warnings.add(c.name + ' is signed out. Sign in and refresh.')
      else if (!c.models.length) warnings.add(c.name + ' returned no models. Check sign-in and refresh.')
    return catalogs
  }
  async function action(data) {
    const input = validated(request, data)
    if (input.action !== 'read') {
      const { edits } = preferences()
      if (input.action === 'save') edits[input.preset] = input.roles
      if (input.action === 'reset') delete edits[input.preset]
      desktop.save({ preset: input.preset, edits })
    }
    return plan(input.refresh)
  }
  async function plan(refresh = false) {
    const warnings = new Set()
    const catalogs = await available(refresh, warnings)
    const { preset, edits } = preferences()
    const roles = edits[preset]
    const recommendations = {}
    const routes = (roles || standardRoles(preset)).map(({ id, label, choices }) => {
      if (choices) return { id, label, choices }
      const rows = presetRecommendations(catalogs, preset, id)
      recommendations[id] = rows
      return { id, label, choices: rows.flatMap(({ choice }) => (choice ? [choice] : [])) }
    })
    for (const role of routes) {
      let available = false
      for (const row of role.choices) {
        try {
          candidate(catalogs, row)
          available = true
        } catch (error) {
          warnings.add(role.label + ' · ' + error.message)
        }
      }
      if (!available)
        warnings.add(role.label + ' has no available choices. The lead will handle this work.')
    }
    return {
      preset,
      customized: Object.keys(edits),
      roles: routes,
      catalogs,
      recommendations,
      warnings: [...warnings]
    }
  }
  async function resolve(input, settings = read()) {
    const parsed = selection.safeParse(input)
    check(parsed.success, 'Choose a role and valid provider, model and effort.')
    const { role, provider, model, effort } = parsed.data
    const { preset, roles } = settings
    const selected = (roles || standardRoles(preset)).find((r) => r.id === role)
    check(selected, 'Unknown delegation role. Choose a role in the active preset.')
    const catalogs = await available(false, new Set(), provider)
    check(
      JSON.stringify(read()) === JSON.stringify(settings),
      'Delegation settings changed. Request the job again.',
      409
    )
    const recommendations = !selected.choices && presetRecommendations(catalogs, preset, role, effort)
    const choices = recommendations
      ? recommendations.flatMap(({ choice }) => (choice ? [choice] : []))
      : selected.choices
    if (model !== undefined) {
      const target = candidate(catalogs, { provider, model, effort }, true)
      if (effort === undefined && model) {
        const configured = choices.find(
          (c) => c.provider === target.provider && c.model === target.model
        )
        if (configured) return candidate(catalogs, configured)
      }
      return target
    }
    let failure
    for (const row of choices) {
      if (provider && row.provider !== provider) continue
      try {
        return candidate(catalogs, {
          ...row,
          effort: recommendations ? row.effort : (effort ?? row.effort)
        })
      } catch (error) {
        failure ??= error
      }
    }
    throw (
      failure ||
      Error(
        'No eligible choices for ' +
          selected.label +
          '. ' +
          (recommendations
            ? recommendations
                .map(({ family, effort, unavailable }) =>
                  [family, effort, unavailable].filter(Boolean).join(' ')
                )
                .join(', ') + '.'
            : 'Edit this preset to add a model.')
      )
    )
  }
  return {
    action,
    read,
    plan,
    resolve
  }
}
