import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { check, checkedPath } from './storage-files.js'
import { pluginCheckout, pluginDirectory, pluginName } from './agents.js'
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
const policyShape = z.strictObject({
  mode: z.enum(['ask', 'auto', 'off']),
  limit: z.number().int().min(1).max(6),
  allowed: z
    .array(key)
    .max(32)
    .refine((ids) => new Set(ids).size === ids.length),
  fallback: z.enum(['ask', 'self']),
  roles: z
    .array(role)
    .max(24)
    .refine((rows) => new Set(rows.map((r) => r.id)).size === rows.length)
})
const selection = choice.partial().extend({ role: key })
const profiles = { video: 'Pipeline/Video/channel.json', slides: 'Pipeline/Slides/presentations.json' }
const nativeKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,159}$/)
const nativeAgents = z.object({
  delegate: z.boolean().default(false),
  design: z.array(nativeKey).max(12).default([]),
  bulk: z.array(nativeKey).max(12).default([]),
  effort: nativeKey.max(64).optional()
})

function policy(value) {
  const result = policyShape.safeParse(value)
  check(
    result.success,
    'Invalid delegation settings. Check the limit, unique role IDs, provider names and model choices.'
  )
  return result.data
}

// Each scope is a single private, atomically replaced file. A production or an
// imported bundle can never enable delegation by supplying a settings file.
function settings(home, root) {
  const id = createHash('sha256').update(root).digest('hex')
  const dir = join(home, '.local/state/storybench-next')
  function file(projectId) {
    const folder = lstatSync(dir, { throwIfNoEntry: false })
    check(!folder || folder.isDirectory(), 'Invalid Storybench settings directory')
    const name = join(dir, 'delegation-' + id + '-' + (projectId || 'library') + '.json')
    const stat = lstatSync(name, { throwIfNoEntry: false })
    check(
      !stat || (stat.isFile() && stat.nlink === 1 && stat.size <= 1024 * 1024),
      'Invalid delegation settings file'
    )
    return { name, stat }
  }
  return {
    load(projectId) {
      const { name, stat } = file(projectId)
      if (!stat) return
      try {
        return policy(JSON.parse(readFileSync(name, 'utf8')))
      } catch {
        throw Error('Unreadable delegation settings. Reset this scope to continue.')
      }
    },
    save(projectId, value) {
      const { name } = file(projectId)
      if (!value) return rmSync(name, { force: true })
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      const temp = name + '.' + randomUUID()
      try {
        writeFileSync(temp, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx', flush: true })
        renameSync(temp, name)
      } finally {
        rmSync(temp, { force: true })
      }
    }
  }
}

// The pipeline supplies family preferences. Only a live, unambiguous match
// can become a recommendation. No template can authorize workers.
function recommendations(checkout, mode) {
  if (!checkout) return
  const slides = mode === 'slides'
  const file = join(
    pluginDirectory(checkout),
    pluginName(slides ? 'presentation-pipeline' : 'video-pipeline'),
    'templates',
    slides ? 'presentations.json' : 'channel.json'
  )
  try {
    const stat = lstatSync(file)
    if (!stat.isFile() || stat.size > 1024 * 1024) return
    return nativeAgents.parse(JSON.parse(readFileSync(file, 'utf8')).working.agents)
  } catch {
    return
  }
}

function starter(catalogs, preset = 'balanced', hints) {
  check(['balanced', 'economical', 'quality'].includes(preset), 'Unknown delegation preset.')
  const roles = ['design', 'bulk', 'research', 'review'].map((id) => {
    const lighter =
      preset === 'economical' || (preset === 'balanced' && ['bulk', 'research'].includes(id))
    const choices = []
    function offer(provider, model) {
      if (choices.length >= 12 || choices.some((c) => c.provider === provider && c.model === model?.id))
        return
      const effort =
        preset === 'quality' ? model?.efforts.at(-1) : lighter ? model?.efforts[0] : model?.defaultEffort
      choices.push({ provider, model: model?.id || '', effort: effort || '' })
    }
    const tier = lighter ? 'bulk' : 'design'
    for (const family of hints?.[tier] || []) {
      let found
      try {
        found = match(catalogs, family, true)
      } catch {
        continue
      }
      offer(found.provider, found.model)
    }
    for (const { id, models } of catalogs) {
      if (!choices.some((c) => c.provider === id)) offer(id, models.find((m) => m.default) || models[0])
    }
    return { id, label: id[0].toUpperCase() + id.slice(1), choices }
  })
  return {
    mode: 'ask',
    limit: { economical: 1, balanced: 2, quality: 3 }[preset],
    fallback: 'ask',
    allowed: catalogs.map((c) => c.id),
    roles
  }
}

// Prefer the exact selector. A family like "opus" may match one whole token
// of a model name. Never break ties by guessing the newest version or vendor.
function match(catalogs, name, aliases) {
  const rows = catalogs.flatMap((c) => c.models.map((model) => ({ provider: c.id, model })))
  let hits = rows.filter((r) => r.model.id === name)
  if (aliases && !hits.length) hits = rows.filter((r) => r.model.id.toLowerCase() === name.toLowerCase())
  if (aliases && !hits.length) hits = rows.filter((r) => r.provider + '/' + r.model.id === name)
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

export function delegationService({
  store,
  home = homedir(),
  discover,
  inspect,
  checkout = pluginCheckout
}) {
  const state = settings(home, store.root)
  async function production(projectId) {
    if (projectId == null) return
    check(z.uuid().safeParse(projectId).success, 'Invalid production ID.')
    return store.get(projectId)
  }
  function current(projectId) {
    const local = state.load(projectId)
    const saved = local || (projectId && state.load())
    return {
      configured: !!saved,
      inherited: !!projectId && !!saved && !local,
      policy: saved || { ...starter([]), mode: 'off' }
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
    if (!catalogs.length) warnings.add('No coding CLI found. Install and sign in to a supported agent.')
    for (const c of catalogs)
      if (!c.models.length) warnings.add(c.name + ' returned no models. Check sign-in and refresh.')
    return catalogs
  }
  async function action(data) {
    const { action, projectId, refresh = false } = data || {}
    check(
      ['read', 'save', 'reset', 'import', 'preset'].includes(action) && typeof refresh === 'boolean',
      'Invalid delegation action.'
    )
    const project = await production(projectId)
    if (action === 'save') state.save(projectId, policy(data.policy))
    if (action === 'reset') state.save(projectId, null)
    const warnings = new Set()
    const catalogs = await available(refresh, warnings)
    const result = current(projectId)
    if (action === 'import') result.policy = imported(store.root, project, data.mode, catalogs, warnings)
    else if (action === 'preset' || !result.configured) {
      const hints = recommendations(checkout(), project?.mode)
      result.policy = starter(catalogs, action === 'preset' ? data.preset : 'balanced', hints)
      warnings.add(
        (hints
          ? 'Matched ' +
            (project?.mode === 'slides' ? 'slide' : 'video') +
            ' pipeline preferences where available. '
          : '') +
          'Presets use CLI defaults and advertised effort order. Check actual quality and cost with your provider.'
      )
    }
    const p = result.policy
    const enabled = catalogs.filter((c) => p.allowed.includes(c.id))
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
  async function resolve(projectId, input) {
    const parsed = selection.safeParse(input)
    check(parsed.success, 'Choose a role and valid provider, model and effort.')
    const { role, provider, model, effort } = parsed.data
    const { policy: p, configured } = await read(projectId)
    check(configured && p.mode !== 'off', 'Delegation is off. Configure delegation in Storybench first.')
    const selected = p.roles.find((r) => r.id === role)
    check(selected, 'Unknown delegation role. Choose a configured role.')
    check(!provider || p.allowed.includes(provider), 'That CLI is disabled in this delegation policy.')
    const catalogs = await available(false, new Set(), provider ? [provider] : p.allowed)
    check(
      JSON.stringify(current(projectId).policy) === JSON.stringify(p),
      'Delegation settings changed. Request the job again.',
      409
    )
    if (model !== undefined) {
      const target = candidate(catalogs, { provider, model, effort }, true)
      if (effort === undefined && model) {
        const configured = selected.choices.find(
          (c) => c.provider === target.provider && c.model === target.model
        )
        if (configured) return candidate(catalogs, configured)
      }
      return target
    }
    let failure
    for (const row of selected.choices) {
      if (provider && row.provider !== provider) continue
      try {
        return candidate(catalogs, { ...row, effort: effort ?? row.effort })
      } catch (error) {
        failure ??= error
      }
    }
    throw (
      failure ||
      Error(
        'No eligible choices for ' + selected.label + '. Add a model or choose an explicit override.'
      )
    )
  }
  return {
    action,
    read,
    plan: (projectId, refresh = false) => action({ action: 'read', projectId, refresh }),
    resolve
  }
}
