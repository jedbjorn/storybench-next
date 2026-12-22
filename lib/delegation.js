import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { check } from './storage-files.js'
import { quotaBlock, threshold } from './provider-quota.js'
import { validModel, validEffort } from './chat-clients.js'

const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/)
const choice = z.strictObject({
  provider: key,
  model: z.string().refine(validModel),
  effort: z.string().refine(validEffort)
})
const labels = {
  lead: 'Main chat',
  design: 'Creative design',
  bulk: 'Edit assembly and technical checks',
  research: 'Briefs and story options',
  review: 'Output QA'
}
const role = z.strictObject({
  id: z.enum(Object.keys(labels)),
  label: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[^\x00-\x1f\x7f]+$/),
  // An omitted choice list uses live recommendations.
  choices: z.array(choice).max(12).optional()
})
const roles = z
  .array(role)
  .min(1)
  .max(Object.keys(labels).length)
  .refine((rows) => new Set(rows.map((r) => r.id)).size === rows.length)
const preset = z.enum(['balanced', 'eco', 'quality'])
const format = 2
const preferences = z.strictObject({
  format: z.literal(format),
  preset,
  edits: z.partialRecord(preset, roles)
})
const expected = z
  .string()
  .regex(/^[0-9a-f]{64}$/)
  .optional()
const revision = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const request = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('read'), refresh: z.boolean().optional() }),
  z.strictObject({ action: z.literal('select'), preset, compact: z.boolean().optional() }),
  z.strictObject({ action: z.literal('save'), preset, roles, expected }),
  z.strictObject({ action: z.literal('reset'), preset, expected })
])
// A worker request may name an agent, but only one the creator already listed
// in the active preset. Free-form provider, model and effort stay rejected.
export const agentSelector = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[^\x00-\x1f\x7f]+$/)
const selection = z.strictObject({ role: key, agent: agentSelector.optional() })

function validated(schema, value) {
  const result = schema.safeParse(value)
  check(result.success, 'Invalid delegation settings. Check the preset, role IDs and model choices.')
  return result.data
}

// Only desktop preferences control routing. Never load settings from a library.
function settings(home) {
  function file() {
    let dir = home
    for (const part of ['.local', 'state', 'storybench-next']) {
      dir = join(dir, part)
      const folder = lstatSync(dir, { throwIfNoEntry: false })
      check(!folder || folder.isDirectory(), 'Invalid Storybench settings directory')
    }
    const path = join(dir, 'delegation-presets-v' + format + '.json')
    const stat = lstatSync(path, { throwIfNoEntry: false })
    check(
      !stat || (stat.isFile() && stat.nlink === 1 && stat.size <= 1024 * 1024),
      'Invalid delegation settings file'
    )
    return { dir, path, stat }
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
      const { dir, path } = file()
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

const design = [
  ['Astra', 'high'],
  ['Fable', 'high'],
  ['Opus', 'high']
]
const standard = [
  ['Sonnet', 'high'],
  ['Sol', 'high']
]
const balanced = [['Opus', 'medium'], ...standard]
const finishing = [
  ['Opus', 'high'],
  ['Astra', 'medium']
]
const routes = {
  eco: {
    design: [
      ['Opus', 'medium'],
      ['Astra', 'medium'],
      ['Fable', 'medium']
    ],
    research: standard,
    bulk: standard,
    review: standard
  },
  balanced: {
    design,
    research: balanced,
    bulk: balanced,
    review: [
      ['Opus', 'medium'],
      ['Astra', 'high'],
      ['Fable', 'high']
    ]
  },
  quality: {
    design,
    research: [
      ['Fable', 'medium'],
      ['Astra', 'high']
    ],
    bulk: finishing,
    review: finishing
  }
}
const leadOrder = ['codex', 'claude', 'opencode']
const nativeClient = { Astra: 'codex', Sol: 'codex', Fable: 'claude', Opus: 'claude', Sonnet: 'claude' }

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

// Lead model selection stays independent of supported effort levels.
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

function leadDefault({ id }) {
  return { provider: id, model: '', effort: '' }
}

function leadDefaults(catalogs) {
  const withModels = catalogs.filter((catalog) => catalog.models.length)
  const empty = catalogs.filter((catalog) => !catalog.models.length)
  return [...withModels, ...empty].map(leadDefault)
}

function preferredLead(catalog) {
  const model = leadModel(catalog)
  if (!model) return
  const selected = catalog.models.find((m) => m.id === model)
  const effort = selected.efforts?.find((e) => e.toLowerCase() === 'high')
  return { provider: catalog.id, model, effort: effort || '' }
}

function orderedLead(clients) {
  return leadOrder.flatMap((id) => clients.find((client) => client.id === id) || [])
}

function presetRecommendations(catalogs, preset, role) {
  if (role === 'lead') {
    const available = orderedLead(catalogs).filter((catalog) => !catalog.signInRequired)
    const preferred = available.map(preferredLead).filter(Boolean)
    return (preferred.length ? preferred : leadDefaults(available)).map((choice) => ({ choice }))
  }
  return routes[preset][role].map(([family, effort]) => ({
    family,
    effort,
    ...familyChoice(catalogs, family, effort)
  }))
}

// Stored selectors are exact so a disappearing model cannot retarget a job.
function candidate(catalogs, row) {
  const { provider, model, effort } = row
  const catalog = catalogs.find((c) => c.id === provider)
  check(catalog, provider + ' is unavailable.')
  check(!catalog.signInRequired, catalog.name + ' is signed out. Sign in and refresh.')
  const found = catalog.models.find((m) => (model ? m.id === model : m.default))
  check(
    !model || found,
    'Model ' + model + ' is unavailable. Check the selected CLIs and refresh models.'
  )
  check(
    !effort || found?.efforts.includes(effort),
    (model || 'The CLI default model') +
      ' does not offer effort ' +
      effort +
      '. Choose an advertised effort or the CLI default.'
  )
  const block = quotaBlock(catalog.windows || [], [model, found?.name].join(' '))
  if (block)
    check(
      false,
      [catalog.name, block.model].filter(Boolean).join(' ') +
        ' usage has reached the ' +
        threshold +
        '% cutoff. Check Usage for reset times.',
      429
    )
  return row
}

function firstAvailable(catalogs, choices) {
  let failure
  for (const row of choices) {
    try {
      return { choice: candidate(catalogs, row) }
    } catch (error) {
      if (!failure || error.status === 429) failure = error
    }
  }
  return { failure }
}

export function delegationService({
  home = homedir(),
  discover,
  inspect,
  quota = async () => [],
  onChange = () => {}
}) {
  const desktop = settings(home)
  const preferences = () => desktop.load() || { format, preset: 'balanced', edits: {} }
  function read() {
    const { preset, edits } = preferences()
    return { preset, roles: edits[preset] }
  }
  function state() {
    const current = read()
    return { preset: current.preset, revision: revision(current) }
  }
  // The coordinator requests roles. Resolve models only when a worker is needed.
  function summary() {
    return { preset: read().preset, roles: Object.entries(labels).map(([id, label]) => ({ id, label })) }
  }
  const installed = () => discover().filter((c) => c.executable)
  async function catalog(client, refresh) {
    const { id, name } = client
    let info
    try {
      info = await inspect(client, refresh)
    } catch {
      /* a missing catalog must not hide other clients */
    }
    // Signed-out clients can still return a full built-in catalog.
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
      ...(info?.error && { error: info.error }),
      models
    }
  }
  async function liveCatalog(client, refresh) {
    const [info, windows] = await Promise.all([catalog(client, refresh), quota(client)])
    return { ...info, windows }
  }
  function checkCurrent(settings) {
    check(
      JSON.stringify(read()) === JSON.stringify(settings),
      'Delegation settings changed. Request the job again.',
      409
    )
  }
  async function action(data) {
    const input = validated(request, data)
    if (input.action !== 'read') {
      const { preset, edits } = preferences()
      // A role saved without choices still uses the recommendations.
      const choices = (name) =>
        JSON.stringify([
          name,
          Object.keys(labels).map((id) => edits[name]?.find((row) => row.id === id)?.choices ?? null)
        ])
      const before = choices(preset)
      if (input.expected)
        check(
          input.preset === preset && input.expected === revision({ preset, roles: edits[preset] }),
          'This preset changed in another window. Cancel to see the latest settings before editing again.',
          409
        )
      if (input.action === 'save')
        edits[input.preset] = input.roles.map((row) => ({ ...row, label: labels[row.id] }))
      if (input.action === 'reset') delete edits[input.preset]
      desktop.save({ format, preset: input.preset, edits })
      if (choices(input.preset) !== before)
        onChange({ action: input.action, preset: input.preset, roles: edits[input.preset] })
      if (input.compact) return state()
    }
    return plan(input.refresh)
  }
  async function plan(refresh = false) {
    const warnings = new Set()
    const catalogs = await Promise.all(installed().map((client) => catalog(client, refresh)))
    if (!catalogs.length) warnings.add('No coding CLI found. Install and sign in to a supported agent.')
    for (const c of catalogs)
      if (c.signInRequired) warnings.add(c.name + ' is signed out. Sign in and refresh.')
      else if (c.error) warnings.add(c.name + ': ' + c.error)
      else if (!c.models.length) warnings.add(c.name + ' returned no models. Check sign-in and refresh.')
    const { preset, edits } = preferences()
    const roles = edits[preset]
    const recommendations = {}
    const routes = Object.entries(labels).map(([id, label]) => {
      const choices = roles?.find((row) => row.id === id)?.choices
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
        warnings.add(
          role.id === 'lead'
            ? 'Main chat has no available choices. Check sign-in or open Edit presets.'
            : role.label + ' has no available choices. Main chat will handle this work.'
        )
    }
    return {
      preset,
      revision: revision({ preset, roles }),
      customized: Object.keys(edits),
      roles: routes,
      catalogs,
      recommendations,
      warnings: [...warnings]
    }
  }
  async function resolve(input, settings = read()) {
    const parsed = selection.safeParse(input)
    check(parsed.success, 'Choose only a worker role. Change model choices in Edit presets.')
    const { role } = parsed.data
    const { preset, roles } = settings
    check(
      role !== 'lead' && Object.hasOwn(labels, role),
      'Unknown delegation role. Choose a worker role in the active preset.'
    )
    const catalogs = await Promise.all(installed().map((client) => liveCatalog(client, false)))
    checkCurrent(settings)
    const configured = roles?.find((r) => r.id === role)?.choices
    const recommendations = configured ? [] : presetRecommendations(catalogs, preset, role)
    const own = configured || recommendations.flatMap(({ choice }) => (choice ? [choice] : []))
    if (parsed.data.agent) return approvedAgent(catalogs, settings, role, own, parsed.data.agent)
    const { choice, failure } = firstAvailable(catalogs, own)
    if (choice) return choice
    throw (
      failure ||
      Error(
        'No eligible choices for ' +
          labels[role] +
          '. ' +
          (recommendations.length
            ? recommendations
                .map(({ family, effort, unavailable }) =>
                  [family, effort, unavailable].filter(Boolean).join(' ')
                )
                .join(', ') + '.'
            : 'Edit this preset to add a model.')
      )
    )
  }
  // Every choice in the active preset is approved. The requested role's own
  // order comes first, then the other worker roles and Main chat.
  function approvedAgent(catalogs, { preset, roles }, role, own, agent) {
    const order = [role, ...Object.keys(labels).filter((id) => id !== role && id !== 'lead'), 'lead']
    const seen = new Set()
    const pool = order
      .flatMap((id) =>
        id === role
          ? own
          : roles?.find((r) => r.id === id)?.choices ||
            presetRecommendations(catalogs, preset, id).flatMap(({ choice }) => (choice ? [choice] : []))
      )
      .filter((row) => {
        const id = [row.provider, row.model, row.effort].join('\0')
        return !seen.has(id) && seen.add(id)
      })
    const describe = (row) => {
      const client = catalogs.find((c) => c.id === row.provider)
      const name = client?.models.find((m) => m.id === row.model)?.name
      return [row.provider, client?.name, row.model, name, row.effort].filter(Boolean).join(' ')
    }
    const words = agent
      .toLowerCase()
      .split(/[\s,·]+/)
      .filter(Boolean)
    const matches = pool.filter((row) => {
      const text = describe(row).toLowerCase()
      return words.every((word) => text.includes(word))
    })
    const { choice, failure } = firstAvailable(catalogs, matches)
    if (choice) return choice
    if (failure) throw failure
    const approved = pool.map((row) =>
      [row.model || row.provider + ' default', row.effort].filter(Boolean).join(' ')
    )
    throw Error(
      agent +
        ' is not in the ' +
        preset +
        ' preset. Approved agents: ' +
        (approved.join(', ') || 'none') +
        '. The creator can add it in Edit presets.'
    )
  }
  async function lead(refresh = false, override) {
    const settings = read()
    const { preset, roles } = settings
    // A chat can replace the lead list with one exact choice for this turn.
    // Never fall through to a preset when its provider, model or effort is gone.
    const configured =
      override === undefined
        ? roles?.find((row) => row.id === 'lead')?.choices
        : [validated(choice, override)]
    if (configured) {
      const providers = new Set(configured.map((row) => row.provider))
      const catalogs = await Promise.all(
        installed()
          .filter((client) => providers.has(client.id))
          .map((client) => liveCatalog(client, refresh))
      )
      checkCurrent(settings)
      const { choice, failure } = firstAvailable(catalogs, configured)
      check(
        choice,
        (override
          ? 'Choose another model or provider for this chat.'
          : 'Main chat has no available choices. Open Edit presets to update Main chat.') +
          (failure ? ' ' + failure.message : ''),
        failure?.status === 429 ? 429 : 409
      )
      return { preset, ...choice, automatic: false }
    }
    const available = []
    const signedOut = []
    for (const client of orderedLead(installed())) {
      const inspected = await liveCatalog(client, refresh)
      if (inspected.signInRequired) {
        signedOut.push(inspected.name)
        continue
      }
      const preferred = preferredLead(inspected)
      if (preferred && firstAvailable([inspected], [preferred]).choice) {
        checkCurrent(settings)
        return { preset, ...preferred, automatic: true }
      }
      available.push(inspected)
    }
    checkCurrent(settings)
    const { choice: fallback, failure } = firstAvailable(available, leadDefaults(available))
    if (!fallback && failure) throw failure
    check(
      fallback,
      signedOut.length
        ? 'Sign in to ' + signedOut.join(', ') + ' or open Edit presets to update Main chat.'
        : 'No coding CLI found. Install and sign in to a supported agent.',
      409
    )
    return { preset, ...fallback, automatic: true }
  }
  return { action, read, state, summary, plan, resolve, lead }
}
