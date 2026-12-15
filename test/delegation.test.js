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
const roles = [
  { id: 'design', label: 'Story direction', choices: [alpha, beta] },
  { id: 'new-role', label: 'Production notes', choices: [beta] }
]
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

test('preset edits are private, independent and shared by every library on this desktop', async (t) => {
  const { api, service, home, temp, inspected } = await fixture(t)
  const dir = join(home, '.local/state/storybench-next')
  await mkdir(dir, { recursive: true })
  const previous = join(dir, 'delegation-preferences.json')
  await writeFile(previous, '{"preset":"quality"}')
  assert.equal(api.read().preset, 'iteration')
  assert.deepEqual(inspected, [])
  await api.action({ action: 'save', preset: 'balanced', roles })
  await api.action({ action: 'select', preset: 'eco' })
  assert.equal(service().read().preset, 'eco')
  assert.equal(service({ home: join(temp, 'other') }).read().preset, 'iteration')
  await service().action({ action: 'save', preset: 'eco', roles: roles.slice(1) })
  assert.deepEqual((await api.action({ action: 'select', preset: 'balanced' })).roles, roles)
  assert.deepEqual((await api.action({ action: 'reset', preset: 'balanced' })).customized, ['eco'])
  assert.deepEqual((await api.action({ action: 'select', preset: 'eco' })).roles, roles.slice(1))
  assert.equal(await readFile(previous, 'utf8'), '{"preset":"quality"}')
  assert.equal((await readdir(dir)).length, 2)
  if (!windows) assert.equal((await stat(join(dir, 'delegation-presets.json'))).mode & 0o077, 0)
})

test('Balanced routes immediately and each preset resolves against refreshed installed models', async (t) => {
  const { api, inspected, catalogs } = await fixture(t)
  const model = (id, name, efforts = ['low', 'medium', 'high']) => ({ id, name, efforts })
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
  await api.action({ action: 'select', preset: 'balanced' })
  inspected.length = 0
  const initial = await api.plan(true)
  assert.deepEqual(inspected, [
    ['alpha', true],
    ['beta', true]
  ])
  assert.equal(initial.preset, 'balanced')
  assert.deepEqual(await api.resolve({ role: 'design' }), initial.roles[0].choices[0])
  assert.deepEqual(
    initial.roles[0].choices.map((x) => [x.model, x.effort]),
    [
      ['gpt-6.10-astra', 'high'],
      ['vendor/claude-fable-5-2', 'high'],
      ['vendor/claude-opus-5-5', 'high']
    ]
  )
  assert.deepEqual(
    initial.roles[1].choices.map((x) => [x.model, x.effort]),
    [
      ['vendor/claude-sonnet-5', 'high'],
      ['gpt-6.2-sol', 'high']
    ]
  )
  assert.deepEqual(initial.roles[2].choices, initial.roles[1].choices)
  assert.deepEqual(
    initial.roles[3].choices.map((x) => [x.model, x.effort]),
    [
      ['vendor/claude-opus-5-5', 'medium'],
      ['gpt-6.2-sol', 'high']
    ]
  )
  assert.doesNotMatch(JSON.stringify(initial.catalogs), /executable|stamp/)
  const eco = await api.action({ action: 'select', preset: 'eco' })
  assert.deepEqual(
    eco.recommendations.design.map((x) => [x.family, x.effort, x.unavailable]),
    [
      ['Astra', 'medium', undefined],
      ['Fable', 'medium', 'Effort unavailable'],
      ['Opus', 'medium', undefined]
    ]
  )
  assert.deepEqual(
    eco.roles[3].choices.map((x) => x.effort),
    ['low', 'medium']
  )
  const quality = await api.action({ action: 'select', preset: 'quality' })
  assert.deepEqual(
    quality.roles[3].choices.map((x) => [x.model, x.effort]),
    [
      ['vendor/claude-opus-5-5', 'high'],
      ['gpt-6.10-astra', 'high']
    ]
  )
  assert.deepEqual(await api.resolve({ role: 'review' }), quality.roles[3].choices[0])
  assert.equal((await api.plan()).preset, 'quality')
})

test('editing one role keeps untouched roles on live recommendations', async (t) => {
  const { api, catalogs } = await fixture(t)
  const review = { id: 'review', label: 'Review' }
  const plan = await api.action({ action: 'save', preset: 'balanced', roles: [roles[0], review] })
  assert.deepEqual(plan.roles[1].choices, [])
  catalogs.beta.push({ id: 'opus-6', name: 'Opus 6', efforts: ['medium'] })
  assert.equal((await api.resolve({ role: 'review' })).model, 'opus-6')
  assert.deepEqual(await api.resolve({ role: 'design' }), alpha)
})

test('Iteration is the initial preset and uses live premium and production routes for the editorial roles', async (t) => {
  const { api, service, catalogs } = await fixture(t)
  const model = (id, name, efforts = ['medium', 'high']) => ({ id, name, efforts })
  const astra = model('gpt-6.3-astra', 'GPT-6.3 Astra')
  const sol = model('gpt-6.2-sol', 'GPT-6.2 Sol')
  const fable = model('claude-fable-5', 'Claude Fable 5')
  const opus = model('claude-opus-5', 'Claude Opus 5')
  const sonnet = model('claude-sonnet-5', 'Claude Sonnet 5')
  catalogs.alpha = [
    astra,
    model('gpt-6.2-astra', 'GPT-6.2 Astra'),
    model('gpt-6.4-astra-mini', 'GPT-6.4 Astra Mini'),
    sol,
    model('gpt-6.1-sol', 'GPT-6.1 Sol')
  ]
  catalogs.beta = [fable, opus, sonnet]
  assert.equal(api.read().preset, 'iteration')
  await api.action({ action: 'save', preset: 'quality', roles: [roles[0]] })
  const iteration = await api.action({ action: 'select', preset: 'iteration' })
  assert.equal(service().read().preset, 'iteration')
  assert.deepEqual(iteration.customized, ['quality'])
  const premium = [astra.id, fable.id, opus.id]
  const production = [sonnet.id, sol.id]
  assert.deepEqual(
    iteration.roles.map(({ id, label, choices }) => [id, label, choices.map((x) => x.model)]),
    [
      ['design', 'Creative design', premium],
      ['bulk', 'Edit assembly and technical checks', production],
      ['research', 'Briefs and story arcs', production],
      ['review', 'Output QA', premium]
    ]
  )

  assert.equal((await api.resolve({ role: 'review' })).model, astra.id)
  catalogs.alpha = [sol]
  assert.equal((await api.resolve({ role: 'review' })).model, fable.id)
  catalogs.beta = [opus, sonnet]
  assert.equal((await api.resolve({ role: 'review' })).model, opus.id)
  assert.equal((await api.resolve({ role: 'bulk' })).model, sonnet.id)
  assert.deepEqual(await api.resolve({ role: 'bulk', model: 'Opus', effort: 'medium' }), {
    provider: 'beta',
    model: opus.id,
    effort: 'medium'
  })
  await assert.rejects(api.resolve({ role: 'bulk', model: 'Fable' }), /unavailable/)
  catalogs.beta = [opus]
  assert.equal((await api.resolve({ role: 'bulk' })).model, sol.id)
  catalogs.alpha = []
  await assert.rejects(api.resolve({ role: 'bulk' }), /No eligible choices/)
  await api.action({ action: 'save', preset: 'iteration', roles: [roles[0]] })
  assert.deepEqual((await api.action({ action: 'reset', preset: 'iteration' })).customized, ['quality'])
  assert.deepEqual((await api.action({ action: 'select', preset: 'quality' })).roles, [roles[0]])
})

test('resolves priorities, aliases and explicit requests against installed clients', async (t) => {
  const { api, catalogs } = await fixture(t)
  await api.action({ action: 'save', preset: 'eco', roles })
  const resolve = (overrides) => api.resolve({ role: 'design', ...overrides })
  assert.deepEqual(await resolve(), alpha)
  assert.deepEqual(await resolve({ model: 'opus' }), beta)
  assert.deepEqual(await resolve({ provider: 'alpha', model: 'early' }), {
    provider: 'alpha',
    model: 'early',
    effort: ''
  })
  assert.deepEqual(await resolve({ role: 'new-role', effort: 'focus' }), { ...beta, effort: 'focus' })
  assert.deepEqual(await resolve({ provider: 'beta', model: '', effort: '' }), {
    provider: 'beta',
    model: '',
    effort: ''
  })
  await assert.rejects(resolve({ model: 'unknown' }), /unavailable/)
  await assert.rejects(resolve({ model: 'a-v4', effort: 'fast' }), /does not offer/)
  await assert.rejects(resolve({ role: 'nobody' }), /Unknown delegation role/)
  catalogs.alpha.push({ id: 'another-opus', name: 'Opus 5', efforts: ['fast'] })
  await assert.rejects(resolve({ model: 'opus' }), /ambiguous/)
  catalogs.alpha = []
  assert.deepEqual(await resolve(), beta)
  await assert.rejects(resolve({ provider: 'alpha' }), /unavailable/)
  assert.match((await api.plan()).warnings.join(' '), /unavailable/)
})

test('rejects scoped actions, malformed presets, imports and unsafe settings files', async (t) => {
  const { api, home, temp } = await fixture(t)
  const save = { action: 'save', preset: 'eco', roles }
  for (const invalid of [
    { ...save, roles: [roles[0], roles[0]] },
    { ...save, roles: [] },
    { ...save, roles: [{ ...roles[0], choices: [{ ...alpha, model: '--bad' }] }] },
    { ...save, mode: 'off' },
    { ...save, scope: 'user' },
    { ...save, projectId: 'production' },
    { action: 'select', preset: 'unknown' },
    { action: 'reset', preset: 'eco', projectId: 'production' },
    { action: 'import', mode: 'video' }
  ])
    await assert.rejects(api.action(invalid), /Invalid delegation/)
  assert.equal(api.read().preset, 'iteration')
  const dir = join(home, '.local/state/storybench-next')
  await mkdir(dir, { recursive: true })
  await symlink(temp, join(dir, 'delegation-presets.json'), directoryLink)
  await assert.rejects(api.action(save), /Invalid delegation settings file/)
})

test('saved selectors cannot silently become aliases, and CLI-native defaults respect available effort', async (t) => {
  const { api } = await fixture(t)
  await api.action({
    action: 'save',
    preset: 'eco',
    roles: [{ ...roles[0], choices: [{ ...alpha, model: 'astra' }, beta] }]
  })
  assert.deepEqual(await api.resolve({ role: 'design' }), beta)
  assert.deepEqual(
    await api.resolve({ role: 'design', provider: 'alpha', model: 'astra', effort: 'focus' }),
    alpha
  )
  assert.deepEqual(
    await api.resolve({ role: 'design', provider: 'alpha', model: '', effort: 'brief' }),
    { provider: 'alpha', model: '', effort: 'brief' }
  )
  await assert.rejects(
    api.resolve({ role: 'design', provider: 'alpha', model: '', effort: 'unsupported' }),
    /effort/
  )
})

test('an in-flight catalog lookup cannot dispatch with a stale preset', async (t) => {
  const { api, service, catalogs } = await fixture(t)
  await api.action({ action: 'save', preset: 'balanced', roles })
  const delayed = service({
    inspect: async ({ id }) => {
      if (id === 'alpha') await api.action({ action: 'select', preset: 'eco' })
      return { models: catalogs[id] }
    }
  })
  await assert.rejects(delayed.resolve({ role: 'design' }), /settings changed/)
})
