import { launchBrowser } from './browser-driver.js'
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
const { url, store, server } = await start(join(home, 'Library'), 0, {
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
  await link('Delegation')
  await text('Delegation presets')
  await $('[data-preset=iteration][aria-pressed=true]').waitFor()
  await $('[data-preset=balanced]').click()
  await $('[data-preset=balanced][aria-pressed=true]').waitFor()
  assert.equal(await $('#view select').count(), 0)
  await shot('delegation')
  await $('[data-preset=iteration]').click()
  await $('[data-preset=iteration][aria-pressed=true]').waitFor()
  await page.getByText('Opus, Sol or Sonnet are suggested lead models.', { exact: false }).waitFor()
  assert.match(
    await $('.dg-route').filter({ hasText: 'Output QA' }).innerText(),
    /Astra[\s\S]+Fable[\s\S]+Opus/
  )
  assert.match(
    await $('.dg-route').filter({ hasText: 'Edit assembly and technical checks' }).innerText(),
    /Sonnet[\s\S]+Sol/
  )
  await $('[data-preset=quality]').click()
  await $('[data-preset=quality][aria-pressed=true]').waitFor()
  assert.match(await $('.dg-route').last().innerText(), /Opus[\s\S]+Astra/)
  await click('Customize preset')
  await select('Design choice 1 Client', 'claude')
  await select('Design choice 1 Effort', 'high')
  await select('Design choice 1 Model', 'claude-two')
  assert.equal(await page.getByLabel('Design choice 1 Effort').inputValue(), '')
  await select('Design choice 1 Effort', 'medium')
  await click('Move Design choice 1 down')
  await select('Design choice 1 Client', 'opencode')
  assert.match(await page.getByLabel('Design choice 1 Model').textContent(), /Sonnet 5 · opencode-one/)
  await click('Add role')
  await $('dialog [name=label]').fill('Sound design')
  await $('dialog [name=id]').fill('sound-design')
  await $('dialog button.primary').click()
  await $('dialog').waitFor({ state: 'hidden' })
  await $('.dg-role').last().getByText('Add choice').click()
  await click('Move Sound design up')
  await click('Save preset')
  await text('Customized')
  await $('[data-preset=eco]').click()
  await $('[data-preset=eco][aria-pressed=true]').waitFor()
  assert.equal(await $('.dg-route').count(), 4)
  assert.match(await $('[data-preset=quality]').innerText(), /Custom choices/)
  await $('[data-preset=quality]').click()
  await text('Customized')
  await page.reload()
  await text('Customized')
  await click('Customize preset')
  assert.equal(await page.getByLabel('Design choice 2 Effort').inputValue(), 'medium')
  assert.equal(await $('.dg-role h3').nth(3).textContent(), 'Sound design')
  await click('Cancel')
  await link('Productions')
  await $('.production').click()
  await link('Delegation presets')
  await text('Customized')
  assert.equal(new URL(page.url()).hash, '#agents/delegation')
  await page.setViewportSize({ width: 390, height: 844 })
  await shot('delegation-mobile')
  await click('Customize preset')
  page.once('dialog', (d) => d.accept())
  await click('Restore original preset')
  await text('Customize preset')
  assert.equal(await $('.dg-route').count(), 4)
  await link('Plugins')
  await text('Production plugins')
  await text('OpenCode')
  await shot('plugins-mobile')
  assert.deepEqual(errors, [])
  console.log(
    'PASS plugin consent and removal, MCP setup, editable routing, presets, switching and restoring presets'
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
