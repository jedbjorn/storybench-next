import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { check, checkedPath } from './storage-files.js'
import { validModel, validEffort } from './chat-clients.js'

const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)
const choice = z.strictObject({
  provider: key,
  model: z.string().refine(validModel),
  effort: z.string().refine(validEffort)
})
const role = z.strictObject({
  id: key,
  label: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[^\x00-\x1f\x7f]+$/),
  choices: z.array(choice).max(12)
})
const roles = z
  .array(role)
  .max(24)
  .refine((rows) => new Set(rows.map((r) => r.id)).size === rows.length)
const permissions = z.strictObject({
  mode: z.enum(['ask', 'auto', 'off']),
  limit: z.number().int().min(1).max(6),
  allowed: z
    .array(key)
    .max(32)
    .refine((ids) => new Set(ids).size === ids.length),
  fallback: z.enum(['ask', 'self'])
})
const policyShape = permissions.extend({ roles })
const storedPolicy = permissions.extend({ roles: roles.optional() })
const presetName = z.enum(['balanced', 'eco', 'quality'])
const preferencesShape = z.union([z.strictObject({ preset: presetName }), z.strictObject({ roles })])
const selection = choice.partial().extend({ role: key })
const profiles = { video: 'Pipeline/Video/channel.json', slides: 'Pipeline/Slides/presentations.json' }
const nativeKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,159}$/)
const nativeAgents = z.object({
  delegate: z.boolean().default(false),
  design: z.array(nativeKey).max(12).default([]),
  bulk: z.array(nativeKey).max(12).default([]),
  effort: nativeKey.max(64).optional()
})

function validated(schema, value) {
  const result = schema.safeParse(value)
  check(
    result.success,
    'Invalid delegation settings. Check the limit, unique role IDs, provider names and model choices.'
  )
  return result.data
}

// Each scope is a single private, atomically replaced file. A production or an
// imported bundle can never enable delegation by supplying a settings file.
function settings(home, name, schema) {
  const dir = join(home, '.local/state/storybench-next')
  function file() {
    const folder = lstatSync(dir, { throwIfNoEntry: false })
    check(!folder || folder.isDirectory(), 'Invalid Storybench settings directory')
    const path = join(dir, name)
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
        return validated(schema, JSON.parse(readFileSync(path, 'utf8')))
      } catch {
        throw Error('Unreadable delegation settings. Reset this scope to continue.')
      }
    },
    save(value) {
      const { path } = file()
      if (!value) return rmSync(path, { force: true })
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
const nativeClient = { Astra: 'codex', Sol: 'codex', Fable: 'claude', Opus: 'claude', Sonnet: 'claude' }
const standardRoles = () =>
  Object.keys(balanced).map((id) => ({
    id,
    label: id[0].toUpperCase() + id.slice(1),
    choices: []
  }))

function starter(catalogs) {
  return {
    mode: 'ask',
    limit: 2,
    fallback: 'ask',
    allowed: catalogs.map((c) => c.id),
    roles: standardRoles()
  }
}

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

function presetRecommendations(catalogs, preset, role, overrideEffort) {
  return balanced[role].map(([family, effort], index) => {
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

// Imported and one-time model names may be aliases. Saved choices always
// refer to exact selectors so a disappearing model cannot retarget a job.
function candidate(catalogs, { provider, model, effort }, aliases = false) {
  const eligible = provider ? catalogs.filter((c) => c.id === provider) : catalogs
  check(
    eligible.length,
    provider ? provider + ' is unavailable or disabled.' : 'No allowed CLI is installed.'
  )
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

function imported(root, project, mode, catalogs, warnings) {
  check(
    project && Object.hasOwn(profiles, mode),
    'Choose a production and either Video or Slides to import a profile.'
  )
  const path = checkedPath(root, project.folder + '/' + profiles[mode])
  const stat = lstatSync(path, { throwIfNoEntry: false })
  check(
    stat?.isFile() && stat.nlink === 1 && stat.size <= 2 * 1024 * 1024,
    'Expected a local profile at ' + profiles[mode] + '. Run pipeline setup first.'
  )
  let agents
  try {
    agents = nativeAgents.parse(JSON.parse(readFileSync(path, 'utf8')).working.agents)
  } catch {
    throw Error('Check working.agents, model names and effort in ' + profiles[mode] + '.')
  }
  const result = starter(catalogs)
  result.mode = agents.delegate ? 'ask' : 'off'
  result.roles = result.roles.slice(0, 2)
  for (const role of result.roles) {
    role.choices = []
    for (const model of agents[role.id]) {
      try {
        role.choices.push(candidate(catalogs, { model, effort: agents.effort }, true))
      } catch (e) {
        warnings.add(role.label + ' · Skipped ' + model + '. ' + e.message)
      }
    }
  }
  return result
}

export function delegationService({ store, home = homedir(), discover, inspect }) {
  const id = createHash('sha256').update(store.root).digest('hex')
  const state = (projectId) =>
    settings(home, 'delegation-' + id + '-' + (projectId || 'library') + '.json', storedPolicy)
  const desktop = settings(home, 'delegation-preferences.json', preferencesShape)
  const defaults = () => desktop.load() || { preset: 'balanced' }
  async function production(projectId) {
    if (projectId == null) return
    check(z.uuid().safeParse(projectId).success, 'Invalid production ID.')
    return store.get(projectId)
  }
  function current(projectId) {
    const local = state(projectId).load()
    const library = projectId && !local?.roles ? state().load() : local
    const saved = local || library
    const override = local?.roles ?? library?.roles
    const roleSource = override ? (projectId && local?.roles ? 'production' : 'library') : 'user'
    const { roles, preset } = override ? { roles: override } : defaults()
    return {
      configured: !!saved,
      inherited: !!projectId && !!saved && !local,
      roleSource,
      ...(preset && { preset }),
      policy: { ...(saved || { ...starter([]), mode: 'off' }), roles: roles || standardRoles() }
    }
  }
  async function read(projectId) {
    await production(projectId)
    return current(projectId)
  }
  async function available(refresh, warnings, allowed) {
    const installed = discover().filter((c) => c.executable && (!allowed || allowed.includes(c.id)))
    const catalogs = await Promise.all(
      installed.map(async (client) => {
        const { id, name } = client
        let info
        try {
          info = await inspect(client, refresh)
        } catch {
          /* a missing catalog must not hide other clients */
        }
        const models = (info?.models || [])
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
        return { id, name, ...(info?.version && { version: info.version }), models }
      })
    )
    if (!catalogs.length) {
      warnings.add(
        allowed
          ? 'No permitted coding CLI is available.'
          : 'No coding CLI found. Install and sign in to a supported agent.'
      )
    }
    for (const c of catalogs)
      if (!c.models.length) warnings.add(c.name + ' returned no models. Check sign-in and refresh.')
    return catalogs
  }
  async function action(data) {
    const { action, projectId, scope, refresh = false } = data || {}
    check(
      ['read', 'save', 'reset', 'import', 'preset'].includes(action) &&
        typeof refresh === 'boolean' &&
        [undefined, 'user', 'permissions'].includes(scope) &&
        (scope !== 'user' || (!projectId && action !== 'import')),
      'Invalid delegation action.'
    )
    const project = await production(projectId)
    const user = scope === 'user'
    if (action === 'save') {
      if (user) desktop.save(validated(preferencesShape, data.preference))
      else
        state(projectId).save(
          validated(scope === 'permissions' ? storedPolicy : policyShape, data.policy)
        )
    }
    if (action === 'reset') (user ? desktop : state(projectId)).save(null)
    const warnings = new Set()
    const catalogs = await available(refresh, warnings)
    let result
    if (user) {
      const saved = desktop.load()
      const { preset, roles } = saved || { preset: 'balanced' }
      result = {
        configured: !!saved,
        inherited: false,
        roleSource: 'user',
        ...(preset && { preset }),
        policy: { ...starter(catalogs), roles: roles || standardRoles() }
      }
    } else {
      result = current(projectId)
      if (!result.configured) result.policy = { ...starter(catalogs), roles: result.policy.roles }
    }
    if (action === 'preset') {
      const name = data.preset === 'economical' ? 'eco' : data.preset
      check(presetName.safeParse(name).success, 'Unknown delegation preset.')
      result.preset = name
    }
    if (action === 'import') {
      result.policy = imported(store.root, project, data.mode, catalogs, warnings)
      result.roleSource = 'production'
      delete result.preset
    }
    return withChoices(result, catalogs, warnings)
  }
  function withChoices(result, catalogs, warnings) {
    const p = result.policy
    const enabled = catalogs.filter((c) => p.allowed.includes(c.id))
    if (result.preset) {
      const routes = standardRoles().map((role) => ({
        ...role,
        recommendations: presetRecommendations(enabled, result.preset, role.id)
      }))
      for (const { recommendations } of routes) {
        for (const { family, effort, unavailable } of recommendations) {
          if (unavailable)
            warnings.add(family + ' · ' + effort + ' · ' + unavailable + ' for permitted clients.')
        }
      }
      result.recommendations = Object.fromEntries(
        routes.map(({ id, recommendations }) => [id, recommendations])
      )
      p.roles = routes.map(({ id, label, recommendations }) => ({
        id,
        label,
        choices: recommendations.flatMap(({ choice }) => (choice ? [choice] : []))
      }))
    }
    for (const role of p.roles) {
      if (!role.choices.length)
        warnings.add(role.label + ' has no choices. Add a model or use a task override.')
      for (const row of role.choices) {
        try {
          candidate(enabled, row)
        } catch (error) {
          warnings.add(role.label + ' · ' + error.message)
        }
      }
    }
    return { ...result, catalogs, warnings: [...warnings] }
  }
  async function plan(projectId, refresh = false) {
    const result = await read(projectId)
    const warnings = new Set()
    const catalogs = await available(
      refresh,
      warnings,
      result.configured ? result.policy.allowed : undefined
    )
    check(
      JSON.stringify(current(projectId)) === JSON.stringify(result),
      'Delegation settings changed. Request the plan again.',
      409
    )
    if (!result.configured) result.policy = { ...starter(catalogs), roles: result.policy.roles }
    return withChoices(result, catalogs, warnings)
  }
  async function resolve(projectId, input) {
    const parsed = selection.safeParse(input)
    check(parsed.success, 'Choose a role and valid provider, model and effort.')
    const { role, provider, model, effort } = parsed.data
    const currentSettings = await read(projectId)
    const { policy: p, configured, preset } = currentSettings
    check(configured && p.mode !== 'off', 'Delegation is off. Configure delegation in Storybench first.')
    const selected = p.roles.find((r) => r.id === role)
    check(selected, 'Unknown delegation role. Choose a configured role.')
    check(!provider || p.allowed.includes(provider), 'That CLI is disabled in this delegation policy.')
    const catalogs = await available(false, new Set(), provider ? [provider] : p.allowed)
    check(
      JSON.stringify(current(projectId)) === JSON.stringify(currentSettings),
      'Delegation settings changed. Request the job again.',
      409
    )
    const recommendations = preset && presetRecommendations(catalogs, preset, role, effort)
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
        return candidate(catalogs, { ...row, effort: preset ? row.effort : (effort ?? row.effort) })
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
            : 'Add a model or choose an explicit override.')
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
