import { launchBrowser } from './browser-driver.js'
import { canvaFixture } from './canva-fixture.js'
import { start } from '../lib/server.js'
import { clientName, fixtureClient } from './test-platform.js'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const home = await mkdtemp(join(tmpdir(), 'storybench-delegation-'))
const out = process.env.STORYBENCH_TEST_OUTPUT || 'test-results'
await mkdir(out, { recursive: true })
for (const id of ['codex', 'claude', 'opencode']) await fixtureClient(home, id)
const canva = canvaFixture()
const { url, store, server } = await start(join(home, 'Library'), 0, {
  canvaFetch: canva.canvaFetch,
  home,
  env: { PATH: home },
  listModels: async ({ executable }) => {
    const id = clientName(executable)
    return [
      {
        id: id + '-one',
        name: { codex: 'Astra 6.3', claude: 'Fable 5.2', opencode: 'Sonnet 5' }[id],
        efforts: ['low', 'medium', 'high'],
        default: true
      },
      {
        id: id + '-two',
        name: id === 'codex' ? 'Sol 6.2' : 'Studio model',
        efforts: ['medium', ...(id === 'codex' ? ['high'] : [])]
      },
      ...(id === 'claude'
        ? [{ id: 'claude-three', name: 'Opus 5.5', efforts: ['low', 'medium', 'high'] }]
        : [])
    ]
  }
})
let browser, page
try {
  const sample = await store.create({ name: 'The Line Atlas', template: 'presentation' })
  const profile = join(store.root, sample.folder, 'Pipeline', 'Slides')
  await mkdir(profile, { recursive: true })
  await writeFile(
    join(profile, 'presentations.json'),
    JSON.stringify({
      working: { agents: { delegate: true, design: ['claude-two'], bulk: ['opencode-one', 'missing'] } }
    })
  )
  browser = await launchBrowser()
  page = await browser.newPage({ viewport: { width: 1366, height: 950 } })
  page.setDefaultTimeout(7500)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  const shot = async (label) => {
    await page.evaluate(() => document.fonts.ready)
    await page.mouse.move(1, 1)
    await page.screenshot({ path: join(out, label + '.png'), style: '.toast{visibility:hidden}' })
    assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      label + ' overflows'
    )
  }
  // Exercise consent without touching the actual plugin installations or using the network.
  const calls = []
  const ready = true
  const installed = new Set()
  let availableUpdate = false
  await page.route('**/api/plugins', async (route) => {
    const body = route.request().postDataJSON()
    calls.push(body)
    if (body.action === 'install') {
      availableUpdate = installed.size === 0
      for (const id of body.providers) installed.add(id)
    }
    if (body.action === 'remove') for (const id of body.providers) installed.delete(id)
    await route.fulfill({
      json: {
        ready,
        source: ready ? '/example/storybench/plugins' : null,
        providers: ['codex', 'claude', 'opencode'].map((id, i) => ({
          id,
          name: ['Codex', 'Claude Code', 'OpenCode'][i],
          available: i !== 1,
          installed: installed.has(id),
          updateAvailable: installed.has(id) && id === 'codex' && availableUpdate,
          versions: installed.has(id) ? 'Video 1.0 · Slides 1.0' : '',
          managed: installed.has(id),
          detail:
            i === 1
              ? 'CLI not detected.'
              : installed.has(id)
                ? 'Both plugins installed.'
                : 'Video and slide plugins are available to install.'
        }))
      }
    })
  })
  const $ = (s) => page.locator(s)
  const click = (name) => page.getByRole('button', { name, exact: true }).click()
  const link = (name) => page.getByRole('link', { name, exact: true }).first().click()
  const text = (name) => page.getByText(name, { exact: true }).first().waitFor()
  const select = (name, value) => page.getByLabel(name, { exact: true }).selectOption(value)
  await page.goto(url)
  await link('Set up agents')
  await text('OpenCode')
  await shot('plugins')
  await click('Install for all detected clients')
  await click('Cancel')
  assert.equal(calls.length, 1)
  await click('Install for all detected clients')
  await click('Install plugins')
  await text('Installed')
  assert.deepEqual(calls.at(-1), {
    action: 'install',
    providers: ['codex', 'opencode']
  })
  await text('Video 1.0 · Slides 1.0')
  await click('Update')
  await click('Update plugins')
  await $('[data-client=codex]').getByText('Reinstall').waitFor()
  assert.deepEqual(calls.at(-1), { action: 'install', providers: ['codex'] })
  await $('[data-client=codex] [data-dg=remove]').click()
  await click('Remove plugins')
  await text('Install both')
  assert.deepEqual(calls.at(-1), { action: 'remove', providers: ['codex'] })
  await link('MCP setup')
  await text('Use Storybench from your own client')
  await text('OpenCode')
  assert.ok((await $('[data-do=copy]').count()) >= 3)
  await text('Not connected')
  assert.match(await $('.dg-canva').innerText(), /Canva sign-in from Codex/)
  await shot('mcp-setup')
  assert.equal(canva.requests.length, 0)
  // Simulate an existing Codex connection without reading any local sign-in.
  const found = Promise.withResolvers()
  const redirectUrl = url + '/oauth/callback'
  let local = { connected: true, codex: true, redirectUrl }
  let checks = 0
  await page.route('**/api/canva', async (route) => {
    const { action } = route.request().postDataJSON()
    if (action === 'connect') await found.promise
    if (action === 'check' && ++checks === 1)
      return route.fulfill({ status: 400, json: { error: 'Could not verify access.' } })
    if (action === 'disconnect') local = { connected: false, redirectUrl }
    return route.fulfill({ json: local })
  })
  await click('Connect Canva')
  await $('.dg-canva [role=status]')
    .filter({ hasText: /20 seconds/ })
    .waitFor()
  assert.equal(await $('.dg-canva [data-canva=connect]').count(), 0)
  found.resolve()
  await text('Connected')
  assert.equal(page.url(), url + '/#agents/setup')
  await page.reload()
  await text('Connected')
  assert.match(await $('.dg-canva').innerText(), /Using your Canva connection in Codex/)
  await click('Check connection')
  await text('Needs attention')
  await text('Could not verify access.')
  await click('Try again')
  await text('Connected')
  assert.equal(checks, 2)
  local = { connected: false, invalid: true, message: 'Invalid Canva settings.', redirectUrl }
  await page.reload()
  await text('Needs attention')
  await text('Invalid Canva settings.')
  page.once('dialog', (dialog) => dialog.accept())
  await click('Disconnect')
  await text('Not connected')
  await page.unroute('**/api/canva')
  await page.route('https://mcp.canva.com/authorize**', async (route) => {
    const params = new URL(route.request().url()).searchParams
    const target = new URL(params.get('redirect_uri'))
    target.searchParams.set('state', params.get('state'))
    target.searchParams.set('code', 'fake')
    await route.fulfill({
      contentType: 'text/html',
      body: `<a href="${target.href}">Approve access</a>`
    })
  })
  await click('Connect Canva')
  await link('Approve access')
  await text('Connected')
  assert.equal(page.url(), url + '/#agents/setup')
  await click('Check connection')
  await text('Canva connection verified')
  page.once('dialog', (dialog) => dialog.accept())
  await click('Disconnect')
  await text('Not connected')
  assert.deepEqual(canva.calls, [])
  canva.blocked = true
  await click('Connect Canva')
  await page.getByLabel('Client ID').waitFor()
  assert.equal(await $('.dg-canva code').innerText(), redirectUrl)
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: (value) => {
          window.copiedUrl = value
        }
      }
    })
  })
  await click('Copy redirect URL')
  await text('Redirect URL copied')
  assert.equal(await page.evaluate(() => window.copiedUrl), redirectUrl)
  await shot('canva-setup')
  await page.setViewportSize({ width: 390, height: 844 })
  await shot('canva-setup-mobile')
  await page.setViewportSize({ width: 1366, height: 950 })
  await link('Delegation')
  await text('Delegation presets')
  await $('.dg-presets [data-preset=balanced][aria-pressed=true]').waitFor()
  assert.deepEqual(
    await $('.dg-presets [data-preset]').evaluateAll((buttons) => buttons.map((b) => b.dataset.preset)),
    ['balanced', 'eco', 'quality']
  )
  const roleIds = ['lead', 'design', 'bulk', 'research', 'review']
  const summaryIds = () => $('.dg-route').evaluateAll((cards) => cards.map((card) => card.dataset.role))
  assert.deepEqual(await summaryIds(), roleIds)
  assert.equal(await $('#view select').count(), 0)
  await shot('delegation')
  assert.match(await $('.dg-route[data-role=design]').innerText(), /Astra[\s\S]+Fable[\s\S]+Opus/)
  assert.match(await $('.dg-route[data-role=review]').innerText(), /Opus[\s\S]+Astra/)
  for (const role of ['bulk', 'research']) {
    assert.match(await $(`.dg-route[data-role=${role}]`).innerText(), /Opus[\s\S]+Sonnet[\s\S]+Sol/)
  }

  await $('.dg-presets [data-preset=quality]').click()
  await $('.dg-presets [data-preset=quality][aria-pressed=true]').waitFor()
  assert.match(await $('.dg-route[data-role=research]').innerText(), /Fable[\s\S]+Astra/)
  for (const role of ['bulk', 'review'])
    assert.match(await $(`.dg-route[data-role=${role}]`).innerText(), /Opus[\s\S]+Astra/)
  await click('Edit presets')
  await page.waitForURL(/#agents\/delegation\/edit$/)
  await $('.dg-role[data-role=lead]').waitFor()
  assert.equal(await $('.dg-role').first().locator('h3').textContent(), 'Main chat')
  assert.equal(await page.getByRole('button', { name: 'Add role' }).count(), 0)
  await select('Main chat choice 1 Client', 'claude')
  await select('Main chat choice 1 Model', 'claude-three')
  await select('Main chat choice 1 Effort', 'high')
  await select('Creative design choice 1 Client', 'claude')
  await select('Creative design choice 1 Effort', 'high')
  await select('Creative design choice 1 Model', 'claude-two')
  assert.equal(await page.getByLabel('Creative design choice 1 Effort').inputValue(), '')
  await select('Creative design choice 1 Effort', 'medium')
  await click('Move Creative design choice 1 down')
  await select('Creative design choice 1 Client', 'opencode')
  assert.match(
    await page.getByLabel('Creative design choice 1 Model').textContent(),
    /Sonnet 5 · opencode-one/
  )
  await click('Save preset')
  await page.waitForURL(/#agents\/delegation$/)
  await text('Customized')
  await $('.dg-presets [data-preset=eco]').click()
  await $('.dg-presets [data-preset=eco][aria-pressed=true]').waitFor()
  assert.deepEqual(await summaryIds(), roleIds)
  assert.doesNotMatch(await $('.dg-route[data-role=lead]').innerText(), /Opus/)
  assert.match(await $('.dg-presets [data-preset=quality]').innerText(), /Custom choices/)
  await $('.dg-presets [data-preset=quality]').click()
  await text('Customized')
  await page.reload()
  await text('Customized')
  await click('Edit presets')
  await page.waitForURL(/#agents\/delegation\/edit$/)
  await $('.dg-role[data-role=lead]').waitFor()
  await page.reload()
  assert.equal(await page.getByLabel('Main chat choice 1 Model').inputValue(), 'claude-three')
  assert.equal(await page.getByLabel('Main chat choice 1 Effort').inputValue(), 'high')
  assert.equal(await page.getByLabel('Creative design choice 2 Effort').inputValue(), 'medium')
  await select('Main chat choice 1 Effort', 'low')
  page.once('dialog', (d) => d.dismiss())
  await $('.dg-presets [data-preset=eco]').click()
  assert.equal(await page.getByLabel('Main chat choice 1 Effort').inputValue(), 'low')
  page.once('dialog', (d) => d.accept())
  await $('.dg-presets [data-preset=eco]').click()
  await $('.dg-presets [data-preset=eco][aria-pressed=true]').waitFor()
  assert.equal(new URL(page.url()).hash, '#agents/delegation/edit')
  await $('.dg-presets [data-preset=quality]').click()
  await $('.dg-presets [data-preset=quality][aria-pressed=true]').waitFor()
  assert.equal(await page.getByLabel('Main chat choice 1 Effort').inputValue(), 'high')
  await select('Main chat choice 1 Effort', 'low')
  await click('Cancel')
  await page.waitForURL(/#agents\/delegation$/)
  await link('Projects')
  await $('.production').click()
  await link('Delegation presets')
  await text('Customized')
  assert.equal(new URL(page.url()).hash, '#agents/delegation')
  await page.setViewportSize({ width: 390, height: 844 })
  await shot('delegation-mobile')
  await click('Edit presets')
  assert.equal(await page.getByLabel('Main chat choice 1 Effort').inputValue(), 'high')
  await shot('delegation-editor-mobile')
  page.once('dialog', (d) => d.accept())
  await click('Restore original preset')
  await page.waitForURL(/#agents\/delegation$/)
  await page.getByRole('button', { name: 'Edit presets', exact: true }).waitFor()
  assert.deepEqual(await summaryIds(), roleIds)
  assert.doesNotMatch(await $('.dg-route[data-role=lead]').innerText(), /Opus/)
  await link('Plugins')
  await text('Production plugins')
  await text('OpenCode')
  await shot('plugins-mobile')
  assert.deepEqual(errors, [])
  console.log(
    'PASS plugin consent and removal, Codex and OAuth Canva setup, retry, editable routing, presets, switching and restoring presets'
  )
} catch (error) {
  if (page) await page.screenshot({ path: join(out, 'delegation-error.png') }).catch(() => {})
  throw error
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  await rm(home, { recursive: true, force: true })
}
