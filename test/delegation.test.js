import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { delegationService, leadModel } from '../lib/delegation.js'
import { directoryLink, windows } from './test-platform.js'

const alpha = { provider: 'alpha', model: 'a-v4', effort: 'focus' }
const beta = { provider: 'beta', model: 'vendor/b-v3', effort: 'fast' }

test('new chats prefer the newest standard Sol or Sonnet at the client’s effort', () => {
  const pick = (id, models) =>
    leadModel({ id, models: models.map((m) => (typeof m === 'string' ? { id: m, name: m } : m)) })
  const codex = [
    { id: 'gpt-6.3-astra', name: 'GPT-6.3-Astra', default: true },
    'gpt-6.20-sol-pro',
    'gpt-6.21-sol-mini',
    'gpt-6.22-sol-preview',
    'gpt-6.30-solar',
    'gpt-6.32-sol-fast',
    'gpt-6.31-sol-healthcare',
    'sonnet'
  ]
  assert.equal(pick('codex', codex), '')
  assert.equal(pick('codex', [...codex, 'gpt-6.2-sol', 'gpt-6.10-sol']), 'gpt-6.10-sol')
  assert.equal(
    pick('claude', [
      { id: 'default', name: 'Default (recommended) · claude-sonnet-5-6', default: true },
      { id: 'sonnet', name: 'Sonnet 5.5 · claude-sonnet-5-5' },
      'claude-sonnet-5',
      'claude-sonnet-5-5',
      'claude-opus-5-5'
    ]),
    'sonnet'
  )
  assert.equal(pick('claude', ['opus', 'sonnet-preview', 'sol']), '')
  assert.equal(
    pick('opencode', [
      { id: 'chosen/opus', name: 'Opus', default: true },
      'chosen/claude-sonnet-5-5',
      'other/gpt-6.2-sol'
    ]),
    'chosen/claude-sonnet-5-5'
  )
  assert.equal(
    pick('opencode', [{ id: 'local/llm', name: 'Personal', default: true }, 'other/gpt-6.2-sol']),
    ''
  )
  assert.equal(pick('opencode', ['local/llm', 'personal/sonnet']), '')
  assert.equal(
    pick('opencode', ['gateway/openai/gpt-6.2-sol', 'gateway/anthropic/claude-sonnet-5-5']),
    'gateway/openai/gpt-6.2-sol'
  )
  assert.equal(pick('codex', []), '')
  assert.equal(leadModel(), '')
})
const design = { id: 'design', label: 'Creative design', choices: [alpha, beta] }
const bulk = { id: 'bulk', label: 'Edit assembly and technical checks', choices: [beta] }
const choices = (plan, id) => plan.roles.find((row) => row.id === id).choices
const settingsFile = 'delegation-presets-v2.json'
const model = (id, name, efforts = ['low', 'medium', 'high']) => ({ id, name, efforts })

async function fixture(t) {
  const temp = await mkdtemp(join(tmpdir(), 'storybench-delegation-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const home = join(temp, 'home')
  const catalogs = {
    alpha: [
      { id: 'early', name: 'Other', efforts: [] },
      {
        id: 'a-v4',
        name: 'Astra 4',
        default: true,
        efforts: ['brief', 'focus', 'long'],
        defaultEffort: 'focus'
      }
    ],
    beta: [{ id: 'vendor/b-v3', name: 'Opus 3', efforts: ['fast', 'focus'] }]
  }
  const inspected = []
  const discover = () => [
    { id: 'alpha', name: 'Alpha', executable: '/alpha' },
    { id: 'beta', name: 'Beta', executable: '/beta' },
    { id: 'missing', name: 'Missing' }
  ]
  async function inspect(client, refresh) {
    inspected.push([client.id, refresh])
    return { ...client, stamp: 'private', version: '8.1', models: catalogs[client.id] }
  }
  const service = (overrides = {}) => delegationService({ home, discover, inspect, ...overrides })
  const api = service()
  return { api, service, home, temp, catalogs, inspected }
}

test('fresh versioned choices are private, independent and shared by every library on this desktop', async (t) => {
  const { api, service, home, temp, inspected } = await fixture(t)
  const dir = join(home, '.local/state/storybench-next')
  await mkdir(dir, { recursive: true })
  const legacy = [
    ['delegation-preferences.json', '{"preset":"quality"}'],
    ['delegation-presets.json', JSON.stringify({ preset: 'iteration', edits: { balanced: [bulk] } })]
  ]
  for (const [file, contents] of legacy) await writeFile(join(dir, file), contents)
  assert.deepEqual(api.read(), { preset: 'balanced', roles: undefined })
  assert.deepEqual(inspected, [])
  await api.action({
    action: 'save',
    preset: 'balanced',
    roles: [{ ...design, label: 'A renamed role' }]
  })
  await api.action({ action: 'select', preset: 'eco' })
  assert.equal(service().read().preset, 'eco')
  assert.equal(service({ home: join(temp, 'other') }).read().preset, 'balanced')
  await service().action({ action: 'save', preset: 'eco', roles: [bulk] })
  const balanced = await api.action({ action: 'select', preset: 'balanced' })
  assert.deepEqual(
    balanced.roles.find((row) => row.id === 'design'),
    design
  )
  assert.deepEqual((await api.action({ action: 'reset', preset: 'balanced' })).customized, ['eco'])
  const eco = await api.action({ action: 'select', preset: 'eco' })
  assert.deepEqual(
    eco.roles.find((row) => row.id === 'bulk'),
    bulk
  )
  for (const [file, contents] of legacy) assert.equal(await readFile(join(dir, file), 'utf8'), contents)
  assert.deepEqual((await readdir(dir)).sort(), [
    'delegation-preferences.json',
    settingsFile,
    'delegation-presets.json'
  ])
  const path = join(dir, settingsFile)
  if (!windows) assert.equal((await stat(path)).mode & 0o077, 0)
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), {
    format: 2,
    preset: 'eco',
    edits: { eco: [bulk] }
  })
})

test('Balanced routes editorial work immediately and Eco and Quality retain their intended priorities', async (t) => {
  const { api, inspected, catalogs } = await fixture(t)
  catalogs.alpha.push(
    model('gpt-6.2-astra', 'GPT-6.2 Astra'),
    model('gpt-6.10-astra', 'GPT-6.10 Astra'),
    model('gpt-6.11-astra-healthcare', 'GPT-6.11 Astra Healthcare'),
    model('gpt-6.2-sol', 'GPT-6.2 Sol')
  )
  catalogs.beta.push(
    model('vendor/claude-fable-5-2', 'Claude Fable 5.2', ['high']),
    model('vendor/claude-opus-5-5', 'Claude Opus 5.5'),
    model('vendor/claude-sonnet-5', 'Claude Sonnet 5')
  )
  const initial = await api.plan(true)
  assert.deepEqual(inspected, [
    ['alpha', true],
    ['beta', true]
  ])
  assert.equal(initial.preset, 'balanced')
  assert.deepEqual(
    initial.roles.map(({ id, label }) => [id, label]),
    [
      ['lead', 'Main chat'],
      ['design', 'Creative design'],
      ['bulk', 'Edit assembly and technical checks'],
      ['research', 'Briefs and story options'],
      ['review', 'Output QA']
    ]
  )
  assert.deepEqual(await api.resolve({ role: 'design' }), choices(initial, 'design')[0])
  assert.deepEqual(
    choices(initial, 'design').map((x) => [x.model, x.effort]),
    [
      ['gpt-6.10-astra', 'high'],
      ['vendor/claude-fable-5-2', 'high'],
      ['vendor/claude-opus-5-5', 'high']
    ]
  )
  assert.equal(choices(initial, 'review')[0].effort, 'medium')
  assert.deepEqual(
    choices(initial, 'bulk').map((x) => [x.model, x.effort]),
    [
      ['vendor/claude-opus-5-5', 'medium'],
      ['vendor/claude-sonnet-5', 'high'],
      ['gpt-6.2-sol', 'high']
    ]
  )
  assert.deepEqual(choices(initial, 'research'), choices(initial, 'bulk'))
  assert.doesNotMatch(JSON.stringify(initial.catalogs), /executable|stamp/)
  const eco = await api.action({ action: 'select', preset: 'eco' })
  assert.deepEqual(
    eco.recommendations.design.map((x) => [x.family, x.effort, x.unavailable]),
    [
      ['Opus', 'medium', undefined],
      ['Astra', 'medium', undefined],
      ['Fable', 'medium', 'Effort unavailable']
    ]
  )
  assert.deepEqual(
    choices(eco, 'review').map((x) => [x.model, x.effort]),
    [
      ['vendor/claude-sonnet-5', 'high'],
      ['gpt-6.2-sol', 'high']
    ]
  )
  for (const role of ['research', 'bulk']) assert.deepEqual(choices(eco, role), choices(eco, 'review'))
  const quality = await api.action({ action: 'select', preset: 'quality' })
  assert.deepEqual(
    choices(quality, 'review').map((x) => [x.model, x.effort]),
    [
      ['vendor/claude-opus-5-5', 'high'],
      ['gpt-6.10-astra', 'medium']
    ]
  )
  assert.deepEqual(await api.resolve({ role: 'review' }), choices(quality, 'review')[0])
  assert.equal((await api.plan()).preset, 'quality')
})

test('editing one role keeps untouched roles on live recommendations', async (t) => {
  const { api, catalogs } = await fixture(t)
  const plan = await api.action({ action: 'save', preset: 'balanced', roles: [design] })
  assert.deepEqual(choices(plan, 'review'), [])
  assert.equal(plan.roles[0].id, 'lead')
  catalogs.beta.push(model('opus-6', 'Opus 6'))
  assert.equal((await api.resolve({ role: 'review' })).model, 'opus-6')
  assert.deepEqual(await api.resolve({ role: 'design' }), alpha)
})

test('built-in worker roles skip unavailable models and keep their own fallback orders', async (t) => {
  const { api, catalogs } = await fixture(t)
  const astra = model('gpt-6.3-astra', 'GPT-6.3 Astra')
  const sol = model('gpt-6.2-sol', 'GPT-6.2 Sol')
  const fable = model('claude-fable-5', 'Claude Fable 5')
  const opus = model('claude-opus-5', 'Claude Opus 5')
  const sonnet = model('claude-sonnet-5', 'Claude Sonnet 5')
  catalogs.alpha = [astra, sol]
  catalogs.beta = [fable, opus, sonnet]
  assert.equal((await api.resolve({ role: 'review' })).model, opus.id)
  catalogs.beta = [fable, sonnet]
  assert.equal((await api.resolve({ role: 'review' })).model, astra.id)
  catalogs.alpha = [sol]
  assert.equal((await api.resolve({ role: 'review' })).model, fable.id)
  catalogs.beta = [opus, sonnet]
  assert.equal((await api.resolve({ role: 'review' })).model, opus.id)
  assert.equal((await api.resolve({ role: 'bulk' })).model, opus.id)
  catalogs.beta = [sonnet]
  assert.equal((await api.resolve({ role: 'bulk' })).model, sonnet.id)
  catalogs.beta = []
  assert.equal((await api.resolve({ role: 'bulk' })).model, sol.id)
  catalogs.alpha = []
  await assert.rejects(api.resolve({ role: 'bulk' }), /No eligible choices/)
})

test('worker resolution uses preset priority and rejects per-task selectors', async (t) => {
  const { api, catalogs, inspected } = await fixture(t)
  await api.action({ action: 'save', preset: 'eco', roles: [design, bulk] })
  const resolve = (overrides) => api.resolve({ role: 'design', ...overrides })
  assert.deepEqual(await resolve(), alpha)
  inspected.length = 0
  for (const override of [{ model: 'opus' }, { provider: 'beta' }, { effort: '' }])
    await assert.rejects(resolve(override), /Choose only a worker role/)
  for (const role of ['nobody', 'lead'])
    await assert.rejects(resolve({ role }), /Unknown delegation role/)
  assert.deepEqual(inspected, [])
  catalogs.alpha = []
  assert.deepEqual(await resolve(), beta)
  assert.match((await api.plan()).warnings.join(' '), /unavailable/)
})

test('a creator-named agent can use any choice in the active preset without reordering it', async (t) => {
  const { api, catalogs } = await fixture(t)
  const lead = { id: 'lead', label: 'Main chat', choices: [alpha] }
  await api.action({ action: 'save', preset: 'quality', roles: [lead, design, bulk] })
  // The role's first choice stays the default.
  assert.deepEqual(await api.resolve({ role: 'design' }), alpha)
  // Later choices in the same role, by family, display name, provider or exact id.
  for (const agent of ['opus', 'Opus 3', 'beta', 'vendor/b-v3', ' opus fast '])
    assert.deepEqual(await api.resolve({ role: 'design', agent }), beta)
  // Another role's choice, including Main chat, is approved too.
  assert.deepEqual(await api.resolve({ role: 'bulk', agent: 'astra' }), alpha)
  // A model outside the preset is refused, with the approved list.
  catalogs.beta.push(model('sonnet-9', 'Sonnet 9'))
  await assert.rejects(
    api.resolve({ role: 'design', agent: 'sonnet' }),
    /sonnet is not in the quality preset\. Approved agents: a-v4 focus, vendor\/b-v3 fast/
  )
  await assert.rejects(api.resolve({ role: 'design', agent: 'opus focus' }), /not in the quality preset/)
  // An approved but unavailable agent reports why instead of silently substituting.
  catalogs.beta = []
  await assert.rejects(
    api.resolve({ role: 'design', agent: 'b-v3' }),
    /Model vendor\/b-v3 is unavailable/
  )
  for (const agent of ['', 'a\u0000b', 'x'.repeat(121)])
    await assert.rejects(api.resolve({ role: 'design', agent }), /Choose only a worker role/)
})

test('a creator-named agent can come from live recommendations in another role', async (t) => {
  const { api, catalogs } = await fixture(t)
  const fable = model('claude-fable-5', 'Claude Fable 5')
  const opus = model('claude-opus-5', 'Claude Opus 5')
  const astra = model('gpt-6.3-astra', 'GPT-6.3 Astra')
  catalogs.alpha = [astra]
  catalogs.beta = [fable, opus]
  await api.action({ action: 'select', preset: 'quality' })
  assert.equal((await api.resolve({ role: 'research' })).model, fable.id)
  // Quality research lists Fable then Astra; Opus comes from bulk and review.
  assert.deepEqual(await api.resolve({ role: 'research', agent: 'opus' }), {
    provider: 'beta',
    model: opus.id,
    effort: 'high'
  })
  assert.deepEqual(await api.resolve({ role: 'research', agent: 'astra' }), {
    provider: 'alpha',
    model: astra.id,
    effort: 'high'
  })
})

test('rejects scoped actions, malformed presets, imports and unsafe settings files', async (t) => {
  const { api, home, temp } = await fixture(t)
  const save = { action: 'save', preset: 'eco', roles: [design] }
  for (const invalid of [
    { ...save, roles: [design, design] },
    { ...save, roles: [] },
    { ...save, roles: [{ ...design, id: 'new-role' }] },
    { ...save, roles: [{ ...design, choices: [{ ...alpha, model: '--bad' }] }] },
    { ...save, mode: 'off' },
    { ...save, scope: 'user' },
    { ...save, projectId: 'production' },
    { action: 'select', preset: 'unknown' },
    { action: 'select', preset: 'iteration' },
    { action: 'reset', preset: 'eco', projectId: 'production' },
    { action: 'import', mode: 'video' }
  ])
    await assert.rejects(api.action(invalid), /Invalid delegation/)
  assert.equal(api.read().preset, 'balanced')
  const dir = join(home, '.local/state/storybench-next')
  await mkdir(dir, { recursive: true })
  const file = join(dir, settingsFile)
  await writeFile(file, JSON.stringify({ format: 1, preset: 'quality', edits: {} }))
  await assert.rejects(api.action(save), /Unreadable delegation settings/)
  await rm(file)
  await symlink(temp, file, directoryLink)
  await assert.rejects(api.action(save), /Invalid delegation settings file/)
  await rm(join(home, '.local'), { recursive: true })
  await symlink(temp, join(home, '.local'), directoryLink)
  await assert.rejects(api.action(save), /Invalid Storybench settings directory/)
})

test('saved selectors stay exact and CLI-native defaults respect available effort', async (t) => {
  const { api } = await fixture(t)
  const save = (choices) =>
    api.action({ action: 'save', preset: 'eco', roles: [{ ...design, choices }] })
  await save([{ ...alpha, model: 'astra' }, beta])
  assert.deepEqual(await api.resolve({ role: 'design' }), beta)
  const current = { ...alpha, model: '', effort: 'brief' }
  await save([current, beta])
  assert.deepEqual(await api.resolve({ role: 'design' }), current)
  await save([{ ...current, effort: 'unsupported' }])
  await assert.rejects(api.resolve({ role: 'design' }), /does not offer effort/)
})

function leadFixture(service) {
  const catalogs = {
    codex: [model('gpt-6.2-sol', 'GPT-6.2 Sol')],
    claude: [model('claude-sonnet-5', 'Sonnet 5')],
    opencode: [
      { ...model('local/private', 'Local default'), default: true },
      model('local/gpt-6.2-sol', 'GPT-6.2 Sol'),
      model('other/gpt-6.10-sol', 'GPT-6.10 Sol')
    ]
  }
  const inspected = []
  const signedOut = new Set()
  const api = service({
    discover: () =>
      ['opencode', 'claude', 'codex'].map((id) => ({
        id,
        name: id,
        executable: '/' + id
      })),
    inspect: async ({ id }, refresh) => {
      inspected.push([id, refresh])
      return { models: catalogs[id], signInRequired: signedOut.has(id) }
    }
  })
  return { api, catalogs, inspected, signedOut }
}

test('Quality routes story to Fable, design to Astra and assembly and review to Opus', async (t) => {
  const { service } = await fixture(t)
  const { api, catalogs, signedOut } = leadFixture(service)
  catalogs.claude.push(model('opus', 'Opus'), model('fable', 'Fable'))
  catalogs.codex.push(model('gpt-6.3-astra', 'Astra'))
  const plan = await api.action({ action: 'select', preset: 'quality' })
  assert.equal(choices(plan, 'lead')[0].effort, 'high')
  assert.equal((await api.lead()).effort, 'high')
  const astra = { provider: 'codex', model: 'gpt-6.3-astra', effort: 'high' }
  assert.deepEqual(await api.resolve({ role: 'design' }), astra)
  assert.deepEqual(await api.resolve({ role: 'research' }), {
    provider: 'claude',
    model: 'fable',
    effort: 'medium'
  })
  for (const role of ['review', 'bulk'])
    assert.deepEqual(await api.resolve({ role }), { provider: 'claude', model: 'opus', effort: 'high' })
  signedOut.add('claude')
  assert.deepEqual(await api.resolve({ role: 'research' }), astra)
  for (const role of ['review', 'bulk'])
    assert.deepEqual(await api.resolve({ role }), { ...astra, effort: 'medium' })
  catalogs.codex[0].efforts = []
  assert.equal((await api.lead()).effort, '')
})

test('Main chat prefers supported provider defaults in order and skips sign-in requirements', async (t) => {
  const { service } = await fixture(t)
  const { api, catalogs, inspected, signedOut } = leadFixture(service)
  const lead = (provider, model) => ({
    preset: 'balanced',
    provider,
    model,
    effort: model ? 'high' : '',
    automatic: true
  })
  assert.deepEqual(await api.lead(true), lead('codex', 'gpt-6.2-sol'))
  assert.deepEqual(inspected, [['codex', true]])
  assert.deepEqual(
    choices(await api.plan(), 'lead').map(({ provider, model }) => [provider, model]),
    [
      ['codex', 'gpt-6.2-sol'],
      ['claude', 'claude-sonnet-5'],
      ['opencode', 'local/gpt-6.2-sol']
    ]
  )
  catalogs.codex = []
  assert.deepEqual(await api.lead(), lead('claude', 'claude-sonnet-5'))
  signedOut.add('claude')
  assert.deepEqual(await api.lead(), lead('opencode', 'local/gpt-6.2-sol'))
  catalogs.opencode = [catalogs.opencode[0], catalogs.opencode[2]]
  assert.deepEqual(await api.lead(), lead('opencode', ''))
  assert.deepEqual(
    choices(await api.plan(), 'lead').map(({ provider, model }) => [provider, model]),
    [
      ['opencode', ''],
      ['codex', '']
    ]
  )
  catalogs.opencode = []
  assert.deepEqual(await api.lead(), lead('codex', ''))
  assert.deepEqual(choices(await api.plan(), 'lead')[0], {
    provider: 'codex',
    model: '',
    effort: ''
  })
  signedOut.add('codex')
  assert.deepEqual(await api.lead(), lead('opencode', ''))
  signedOut.add('opencode')
  await assert.rejects(api.lead(), /Sign in to codex, claude, opencode/)
  await assert.rejects(service({ discover: () => [] }).lead(), /No coding CLI found/)
})

test('a chat override inspects only its provider and leaves preset and worker routes intact', async (t) => {
  const { service } = await fixture(t)
  const { api, inspected } = leadFixture(service)
  const override = { provider: 'opencode', model: 'other/gpt-6.10-sol', effort: 'medium' }
  const before = api.state()
  const worker = await api.resolve({ role: 'bulk' })
  inspected.length = 0
  assert.deepEqual(await api.lead(true, override), { preset: 'balanced', ...override, automatic: false })
  assert.deepEqual(inspected, [['opencode', true]])
  assert.deepEqual(api.state(), before)
  assert.equal((await api.lead()).provider, 'codex')
  assert.deepEqual(await api.resolve({ role: 'bulk' }), worker)
  await assert.rejects(api.resolve({ role: 'bulk', override }), /only a worker role/)
})

test('custom Main chat follows exact saved choices without falling back to automatic routing', async (t) => {
  const { service } = await fixture(t)
  const { api, catalogs, signedOut } = leadFixture(service)
  const local = { provider: 'opencode', model: 'local/private', effort: 'medium' }
  const selected = { provider: 'claude', model: 'claude-sonnet-5', effort: 'high' }
  const save = (choices) =>
    api.action({
      action: 'save',
      preset: 'quality',
      roles: [{ id: 'lead', label: 'Main chat', choices }]
    })
  await save([local, selected])
  assert.deepEqual(await api.lead(), { preset: 'quality', ...local, automatic: false })
  signedOut.add('opencode')
  assert.deepEqual(await api.lead(), { preset: 'quality', ...selected, automatic: false })
  await save([{ provider: 'opencode', model: '', effort: '' }, selected])
  assert.equal((await api.lead()).provider, 'claude')
  catalogs.claude = [model('claude-sonnet-6', 'Sonnet 6')]
  await assert.rejects(api.lead(), /Edit presets/)
  assert.match((await api.plan()).warnings.join(' '), /Main chat has no available choices/)
  await save([])
  await assert.rejects(api.lead(), /Edit presets/)
  await api.action({ action: 'reset', preset: 'quality' })
  assert.equal((await api.lead()).automatic, true)
})

test('in-flight catalog lookups cannot route a worker or main chat with stale settings', async (t) => {
  const { api, service, catalogs } = await fixture(t)
  const roles = [design, { id: 'lead', label: 'Main chat', choices: [alpha] }]
  const activateBalanced = () => api.action({ action: 'save', preset: 'balanced', roles })
  await activateBalanced()
  const delayed = service({
    inspect: async ({ id }) => {
      if (id === 'alpha') await api.action({ action: 'select', preset: 'eco' })
      return { models: catalogs[id] }
    }
  })
  await assert.rejects(delayed.resolve({ role: 'design' }), /settings changed/)
  await activateBalanced()
  await assert.rejects(delayed.lead(), /settings changed/)
})

test('a stale preset editor cannot overwrite another window and the sidebar switches without probing clients', async (t) => {
  const { api, service, inspected } = await fixture(t)
  const { revision } = await api.plan()
  await service().action({ action: 'save', preset: 'balanced', roles: [bulk], expected: revision })
  for (const action of [{ action: 'save', roles: [design] }, { action: 'reset' }])
    await assert.rejects(api.action({ ...action, preset: 'balanced', expected: revision }), {
      status: 409
    })
  assert.deepEqual(api.read().roles, [bulk])
  inspected.length = 0
  assert.deepEqual(await api.action({ action: 'select', preset: 'eco', compact: true }), api.state())
  assert.equal(api.summary().preset, 'eco')
  assert.deepEqual(inspected, [])
})
