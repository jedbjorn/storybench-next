import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Store } from '../lib/store.js'
import { delegationService } from '../lib/delegation.js'
import { directoryLink, windows } from './test-platform.js'

const alpha = { provider: 'alpha', model: 'a-v4', effort: 'focus' }
const beta = { provider: 'beta', model: 'vendor/b-v3', effort: 'fast' }
function policy() {
  return {
    mode: 'ask',
    limit: 3,
    fallback: 'self',
    allowed: ['alpha', 'beta'],
    roles: [
      { id: 'design', label: 'Story direction', choices: [alpha, beta] },
      { id: 'new-role', label: 'Production notes', choices: [beta] }
    ]
  }
}

async function fixture(t) {
  const temp = await mkdtemp(join(tmpdir(), 'storybench-delegation-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const home = join(temp, 'home')
  const store = new Store(join(temp, 'Studio'))
  const { id: projectId, folder } = await store.create({ name: 'Demo', template: 'walkthrough' })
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
  const service = (overrides = {}) => delegationService({ store, home, discover, inspect, ...overrides })
  const api = service()
  return {
    api,
    service,
    home,
    store,
    temp,
    projectId,
    catalogs,
    inspected,
    project: join(store.root, folder)
  }
}

test('library defaults, project overrides and resets stay private and require no CLI for reads', async (t) => {
  const { api, service, home, store, temp, projectId, inspected, project } = await fixture(t)
  const baseline = await api.read(projectId)
  assert.equal(baseline.configured, false)
  assert.equal(baseline.policy.mode, 'off')
  assert.deepEqual(inspected, [])
  const global = policy()
  await api.action({ action: 'save', policy: global })
  inspected.length = 0
  assert.deepEqual(await service().read(projectId), {
    configured: true,
    inherited: true,
    roleSource: 'library',
    policy: global
  })
  assert.deepEqual(inspected, [])
  const local = { ...policy(), mode: 'off', roles: [] }
  await api.action({ action: 'save', projectId, policy: local })
  assert.deepEqual(await service().read(projectId), {
    configured: true,
    inherited: false,
    roleSource: 'production',
    policy: local
  })
  assert.equal((await api.read()).policy.mode, 'ask')
  assert.equal((await service({ store: new Store(join(temp, 'Office')) }).read()).configured, false)
  assert.equal((await service({ home: join(temp, 'other-user') }).read()).configured, false)
  const dir = join(home, '.local/state/storybench-next')
  const files = await readdir(dir)
  assert.equal(files.length, 2)
  if (!windows) for (const name of files) assert.equal((await stat(join(dir, name))).mode & 0o077, 0)
  assert.doesNotMatch(
    await readFile(join(project, '.storybench.json'), 'utf8'),
    /Story direction|delegation/
  )
  assert.equal((await api.action({ action: 'reset', projectId })).inherited, true)
  assert.deepEqual((await api.read(projectId)).policy, global)
  await api.action({ action: 'reset' })
  assert.equal((await api.read(projectId)).configured, false)
  assert.deepEqual(await readdir(dir), [])
  assert.equal((await store.get(projectId)).id, projectId)
})

test('presets use refreshed catalogs, keep previews unsaved and do not expose executable details', async (t) => {
  const { api, inspected, catalogs, projectId } = await fixture(t)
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
  const initial = await api.plan(projectId, true)
  assert.deepEqual(inspected, [
    ['alpha', true],
    ['beta', true]
  ])
  assert.equal(initial.configured, false)
  assert.equal(initial.policy.mode, 'ask')
  assert.deepEqual(initial.policy.allowed, ['alpha', 'beta'])
  assert.deepEqual(
    initial.policy.roles[0].choices.map((x) => [x.model, x.effort]),
    [
      ['gpt-6.10-astra', 'high'],
      ['vendor/claude-fable-5-2', 'high'],
      ['vendor/claude-opus-5-5', 'high']
    ]
  )
  assert.deepEqual(
    initial.policy.roles[1].choices.map((x) => [x.model, x.effort]),
    [
      ['vendor/claude-sonnet-5', 'high'],
      ['gpt-6.2-sol', 'high']
    ]
  )
  assert.deepEqual(initial.policy.roles[2].choices, initial.policy.roles[1].choices)
  assert.deepEqual(
    initial.policy.roles[3].choices.map((x) => [x.model, x.effort]),
    [
      ['vendor/claude-opus-5-5', 'medium'],
      ['gpt-6.2-sol', 'high']
    ]
  )
  assert.doesNotMatch(JSON.stringify(initial.catalogs), /executable|stamp/)
  const eco = await api.action({ action: 'preset', scope: 'user', preset: 'eco' })
  assert.deepEqual(
    eco.recommendations.design.map((x) => [x.family, x.effort, x.unavailable]),
    [
      ['Astra', 'medium', undefined],
      ['Fable', 'medium', 'Effort unavailable'],
      ['Opus', 'medium', undefined]
    ]
  )
  assert.deepEqual(
    eco.policy.roles[3].choices.map((x) => x.effort),
    ['low', 'medium']
  )
  const quality = await api.action({ action: 'preset', scope: 'user', preset: 'quality' })
  assert.deepEqual(
    quality.policy.roles[3].choices.map((x) => [x.model, x.effort]),
    [
      ['vendor/claude-opus-5-5', 'high'],
      ['gpt-6.10-astra', 'high']
    ]
  )
  assert.equal((await api.plan(projectId)).preset, 'balanced')
  assert.equal((await api.read()).configured, false)
  await assert.rejects(api.resolve(projectId, { role: 'design' }), /off/)
})

test('resolves priorities, aliases and explicit overrides without crossing allowed CLIs', async (t) => {
  const { api, projectId, catalogs, inspected } = await fixture(t)
  const p = policy()
  await api.action({ action: 'save', policy: p })
  const resolve = (overrides) => api.resolve(projectId, { role: 'design', ...overrides })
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
  const preview = await api.action({ action: 'save', policy: { ...p, allowed: ['beta'] } })
  assert.match(preview.warnings.join(' '), /disabled/)
  assert.deepEqual(
    preview.catalogs.map((catalog) => catalog.id),
    ['alpha', 'beta']
  )
  inspected.length = 0
  const plan = await api.plan(projectId, true)
  assert.deepEqual(
    plan.catalogs.map((catalog) => catalog.id),
    ['beta']
  )
  assert.deepEqual(inspected, [['beta', true]])
  inspected.length = 0
  assert.deepEqual(await resolve(), beta)
  assert.deepEqual(inspected, [['beta', false]])
  await assert.rejects(resolve({ provider: 'alpha', model: 'early' }), /disabled/)
  await api.action({ action: 'save', policy: { ...p, mode: 'off' } })
  await assert.rejects(resolve({ provider: 'beta' }), /off/)
})

test('both native profile imports are previews, preserve order and flag unsupported names', async (t) => {
  const { api, projectId, project } = await fixture(t)
  for (const [mode, path, delegate] of [
    ['video', 'Pipeline/Video/channel.json', true],
    ['slides', 'Pipeline/Slides/presentations.json', false]
  ]) {
    const target = join(project, path)
    await mkdir(dirname(target), { recursive: true })
    const contents = JSON.stringify({
      working: {
        agents: {
          delegate,
          design: ['opus', 'missing', 'astra'],
          bulk: ['a-v4'],
          effort: 'focus',
          note: 'private note'
        }
      },
      other: 'secret'
    })
    await writeFile(target, contents)
    const result = await api.action({ action: 'import', projectId, mode })
    assert.equal(result.policy.mode, delegate ? 'ask' : 'off')
    assert.deepEqual(result.policy.roles[0].choices, [{ ...beta, effort: 'focus' }, alpha])
    assert.deepEqual(result.policy.roles[1].choices, [alpha])
    assert.match(result.warnings.join(' '), /missing/)
    assert.doesNotMatch(JSON.stringify(result), /private note|secret/)
    assert.equal(await readFile(target, 'utf8'), contents)
  }
  assert.equal((await api.read(projectId)).configured, false)
})

test('rejects unsafe profiles, malformed settings and links outside the production', async (t) => {
  const { api, projectId, project, temp } = await fixture(t)
  const p = policy()
  for (const invalid of [
    { limit: 7 },
    { roles: [p.roles[0], p.roles[0]] },
    { mode: 'always' },
    { allowed: ['alpha', 'alpha'] },
    { extra: true }
  ])
    await assert.rejects(
      api.action({ action: 'save', policy: { ...p, ...invalid } }),
      /Invalid delegation/
    )
  await assert.rejects(
    api.action({ action: 'save', policy: p, projectId: '../library' }),
    /production ID/
  )
  const target = join(project, 'Pipeline/Video/channel.json')
  const preview = () => api.action({ action: 'import', mode: 'video', projectId })
  await assert.rejects(preview(), /setup/)
  await mkdir(dirname(target), { recursive: true })
  for (const agents of [
    { design: ['--bad'] },
    { effort: '$(unsafe)' },
    { delegate: 'auto' },
    { bulk: ['hello\nworld'] }
  ]) {
    await writeFile(target, JSON.stringify({ working: { agents } }))
    await assert.rejects(preview(), /working.agents/)
  }
  await rm(target)
  await mkdir(join(temp, 'elsewhere'))
  await symlink(join(temp, 'elsewhere'), target, directoryLink)
  await assert.rejects(preview(), /symbolic link/)
  assert.equal((await api.read()).configured, false)
})

test('saved selectors cannot silently become aliases, and CLI-native defaults respect available effort', async (t) => {
  const { api, projectId } = await fixture(t)
  const p = policy()
  p.roles[0].choices = [{ ...alpha, model: 'astra' }, beta]
  await api.action({ action: 'save', policy: p })
  assert.deepEqual(await api.resolve(projectId, { role: 'design' }), beta)
  assert.deepEqual(
    await api.resolve(projectId, { role: 'design', provider: 'alpha', model: 'astra', effort: 'focus' }),
    alpha
  )
  assert.deepEqual(
    await api.resolve(projectId, { role: 'design', provider: 'alpha', model: '', effort: 'brief' }),
    { provider: 'alpha', model: '', effort: 'brief' }
  )
  await assert.rejects(
    api.resolve(projectId, { role: 'design', provider: 'alpha', model: '', effort: 'unsupported' }),
    /effort/
  )
})

test('an in-flight catalog lookup cannot dispatch with a withdrawn policy', async (t) => {
  const { api, service, projectId, catalogs } = await fixture(t)
  await api.action({ action: 'save', policy: policy() })
  const delayed = service({
    inspect: async ({ id }) => {
      if (id === 'alpha') await api.action({ action: 'save', policy: { ...policy(), mode: 'off' } })
      return { models: catalogs[id] }
    }
  })
  await assert.rejects(delayed.resolve(projectId, { role: 'design' }), /settings changed/)
})

test('desktop models are shared across libraries and modes while permissions and overrides stay local', async (t) => {
  const { api, temp, service, catalogs, projectId, home } = await fixture(t)
  const slides = new Store(join(temp, 'Slides studio'))
  const other = service({ store: slides })
  const { id: presentationId } = await slides.create({ name: 'Deck', template: 'presentation' })
  catalogs.alpha.push({ id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', efforts: ['medium', 'high'] })
  catalogs.beta.push({ id: 'claude-opus-5', name: 'Claude Opus 5', efforts: ['low', 'medium', 'high'] })
  const permit = (api, allowed, projectId) =>
    api.action({
      action: 'save',
      scope: 'permissions',
      projectId,
      policy: { mode: 'ask', limit: 1, fallback: 'ask', allowed }
    })
  await api.action({ action: 'save', scope: 'user', preference: { preset: 'eco' } })
  assert.equal((await other.plan(presentationId)).preset, 'eco')
  assert.equal((await service({ home: join(temp, 'other-user') }).plan(projectId)).preset, 'balanced')
  await assert.rejects(other.resolve(presentationId, { role: 'design' }), /off/)
  await permit(api, ['alpha'])
  await permit(other, ['beta'])
  assert.deepEqual(await api.resolve(projectId, { role: 'design' }), {
    provider: 'alpha',
    model: 'gpt-6.3-astra',
    effort: 'medium'
  })
  assert.deepEqual(await other.resolve(presentationId, { role: 'design' }), {
    provider: 'beta',
    model: 'claude-opus-5',
    effort: 'medium'
  })
  assert.equal(
    (await other.resolve(presentationId, { role: 'design', model: 'claude-opus-5', effort: 'high' }))
      .effort,
    'high'
  )
  await assert.rejects(other.resolve(presentationId, { role: 'design', provider: 'alpha' }), /disabled/)

  await api.action({ action: 'save', projectId, policy: policy() })
  await api.action({ action: 'save', scope: 'user', preference: { roles: policy().roles } })
  assert.equal((await other.read(presentationId)).policy.roles[0].label, 'Story direction')
  assert.deepEqual(await other.resolve(presentationId, { role: 'design' }), beta)
  await api.action({ action: 'reset', scope: 'user' })
  assert.equal((await other.read(presentationId)).preset, 'balanced')
  assert.deepEqual(await api.resolve(projectId, { role: 'design' }), alpha)
  assert.equal((await api.read(projectId)).roleSource, 'production')
  const path = join(home, '.local/state/storybench-next')
  assert.equal((await readdir(path)).includes('delegation-preferences.json'), false)
})
