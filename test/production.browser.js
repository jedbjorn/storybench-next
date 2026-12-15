import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { recordObservation } from '../lib/postures.js'
import { start } from '../lib/server.js'
import { launchBrowser } from './browser-driver.js'
import { fixtureClient } from './test-platform.js'

const home = await mkdtemp(join(tmpdir(), 'storybench-production-'))
const out = process.env.STORYBENCH_TEST_OUTPUT || 'test-results'
await mkdir(out, { recursive: true })
await fixtureClient(home, 'codex')
let turns = 0
const { url, store, server } = await start(join(home, 'Library'), 0, {
  home,
  env: { HOME: home, PATH: home },
  listModels: async () => [{ id: 'studio', name: 'Studio', efforts: ['high'], default: true }],
  runAgent: async () => {
    turns++
  }
})
let browser, page
try {
  const first = await store.create({
    name: 'Harbour walks',
    template: 'youtube',
    brief: 'A slow walk to the lighthouse.'
  })
  await writeFile(
    join(store.projectFolder(first.id), 'Drafts/Slides', 'Opening.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect fill="#335560" width="640" height="360"/></svg>'
  )
  const [draft] = (await store.get(first.id)).files
  await store.update(first.id, { notes: [{ fileId: draft.id, slide: 1, text: 'Hold this shot' }] })
  browser = await launchBrowser()
  const context = await browser.newContext({ viewport: { width: 1366, height: 900 } })
  page = await context.newPage()
  page.setDefaultTimeout(7500)
  const errors = []
  page.on('pageerror', (err) => errors.push(err.message))
  const requests = []
  page.on('request', (req) => requests.push(req.url()))
  const $ = (selector) => page.locator(selector)
  const tab = (name) => page.getByRole('link', { name, exact: true }).click()
  const click = (name) => page.getByRole('button', { name, exact: true }).click()
  const field = (name) => $('dialog [name="' + name + '"]')
  const active = $('.decisions > .beats .decision')
  const output = page.getByRole('combobox', { name: 'Output', exact: true })
  async function submit(name) {
    await $('dialog').getByRole('button', { name, exact: true }).click()
    await $('dialog').waitFor({ state: 'hidden' })
  }
  async function shot(name) {
    await page.mouse.move(1, 1)
    await page.evaluate(() => document.fonts.ready)
    await page.screenshot({ path: join(out, 'production-' + name + '.png'), fullPage: true })
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  }

  await page.goto(url + '/#p/' + first.id)
  await click('Draft from Story')
  await page.waitForFunction(() =>
    document.querySelector('.agent-composer textarea').value.includes('latest edits')
  )
  assert.equal(turns, 0)
  await click('Agent')
  assert.equal(await output.count(), 0)
  await tab('Style')
  await tab('Decisions')
  await click('Add decision')
  assert.equal(await field('scope').inputValue(), 'production')
  await field('topic').fill('Opening shot')
  const original = 'Begin at the water’s edge before we hear the narrator.'
  await field('decision').fill(original)
  await field('rationale').fill('Give viewers time to hear the waves.')
  await field('source').fill('First cut review')
  await submit('Save decision')
  await active.filter({ hasText: original }).waitFor()
  await click('Edit')
  const revised = 'Open on a wide shot of the harbour. Let the waves play for five seconds.'
  await field('decision').fill(revised)
  await submit('Save decision')
  assert.match(await active.innerText(), /First cut review/)
  assert.equal(await $('.decisions').getByText(original).count(), 0)
  assert(!requests.some((url) => url.includes('?history=')))
  await $('.decision-history summary').click()
  await $('.decision-history .decision').filter({ hasText: original }).waitFor()
  await click('Retire')
  await submit('Retire decision')
  assert.equal(await active.count(), 0)
  await $('.decision-history summary').click()
  await $('.decision-history .decision')
    .filter({ hasText: revised })
    .getByRole('button', { name: 'Restore' })
    .click()
  await submit('Restore decision')
  await active.filter({ hasText: revised }).waitFor()

  await click('New output')
  await $('dialog')
    .getByText(/first output’s folder/)
    .waitFor()
  await field('name').fill('The ferry')
  await submit('Create output')
  const secondId = await output.inputValue()
  assert.notEqual(secondId, first.id)
  assert.equal(await $('.beat').count(), 0)
  assert.equal(await $('.brief .prose').count(), 0)
  await click('Rename output')
  await field('name').fill('Episode 2 · The ferry')
  await submit('Rename')
  await click('Rename production')
  await field('name').fill('Coast & harbour')
  await submit('Rename')
  assert.equal(await $('h1').innerText(), 'Coast & harbour')
  assert.equal(await output.locator('option:checked').innerText(), 'Episode 2 · The ferry')
  await tab('Creative decisions')
  await active.filter({ hasText: revised }).waitFor()
  await click('Add decision')
  await field('scope').selectOption('output')
  await field('topic').fill('Sound design')
  await field('decision').fill('Keep the ferry horn under the end credits.')
  await submit('Save decision')
  assert.equal(await active.count(), 2)
  await page.reload()
  await active.filter({ hasText: 'This output only' }).waitFor()
  await shot('decisions')
  await page.setViewportSize({ width: 390, height: 844 })
  await shot('mobile')

  await output.selectOption(first.id)
  await page.waitForURL('**/#p/' + first.id + '/direction/decisions')
  await $('.tabs [href="#p/' + first.id + '/story"]').waitFor()
  await active.filter({ hasText: revised }).waitFor()
  assert.equal(await active.count(), 1)

  // An edit in a second window must not be overwritten by this older form.
  await click('Edit')
  await field('decision').fill('My unsaved edit')
  const secondWindow = await context.newPage()
  secondWindow.setDefaultTimeout(7500)
  await secondWindow.goto(page.url())
  await secondWindow.getByRole('button', { name: 'Edit', exact: true }).click()
  const updated = 'Start with the lighthouse in the distance.'
  await secondWindow.locator('dialog [name=decision]').fill(updated)
  await secondWindow.getByRole('button', { name: 'Save decision' }).click()
  await secondWindow.locator('.decision').filter({ hasText: updated }).waitFor()
  await secondWindow.close()
  await click('Save decision')
  await $('.dialog-error').filter({ hasText: 'Decisions changed' }).waitFor()
  assert.equal(await field('decision').inputValue(), 'My unsaved edit')
  await click('Cancel')
  await active.filter({ hasText: updated }).waitFor()
  await $('.decision-history summary').click()
  await $('.decision-history .decision')
    .filter({ hasText: original })
    .getByRole('button', { name: 'Restore' })
    .click()
  await $('dialog').getByText(updated, { exact: false }).waitFor()
  await submit('Restore decision')
  await active.filter({ hasText: original }).waitFor()

  await tab('Story')
  await $('.brief .prose').filter({ hasText: first.brief }).waitFor()
  await shot('story')
  await $('.agent-bar .back').click()
  await $('.production').waitFor()
  assert.equal(await $('.production').count(), 1)
  assert.match(await $('.production').innerText(), /2 outputs/)
  assert.equal(await $('.production h3').innerText(), 'Coast & harbour')
  await page.getByLabel('Search productions').fill('COAST')
  assert.equal(await $('.production').count(), 1)
  await page.getByLabel('Search productions').fill('episode 2')
  assert.equal(await $('.production').getAttribute('href'), '#p/' + secondId)
  assert.match(await $('.production').innerText(), /1 review · 1 open note/)
  assert.match(await $('.library-output').innerText(), /The ferry/)
  await $('.production').click()
  assert.equal(await output.inputValue(), secondId)
  assert.match(await output.locator('option').first().innerText(), /Harbour walks · 1 open note/)
  await page.route(
    '**/api/postures/' + secondId,
    (route) => route.fulfill({ status: 409, json: { error: 'Production unavailable.' } }),
    { times: 1 }
  )
  await tab('Creative decisions')
  await $('.decisions .warning').filter({ hasText: 'Production unavailable' }).waitFor()
  await click('Retry')
  await active.filter({ hasText: original }).waitFor()

  const preference = 'Leave a quiet beat after the final line.'
  recordObservation(
    store,
    { projectId: secondId, topic: 'Ending', decision: preference, trigger: 'reasoned_reaction' },
    () => {}
  )
  await page.reload()
  const learned = active.filter({ hasText: preference })
  await learned.getByText(/Learned preference/).waitFor()
  assert.equal(await active.filter({ hasText: 'Learned preference' }).count(), 1)
  await learned.getByRole('button', { name: 'Edit' }).click()
  assert.equal(await field('source').inputValue(), '')
  await click('Cancel')
  await learned.getByRole('button', { name: 'Retire' }).click()
  await submit('Retire decision')
  await page.reload()
  await active.filter({ hasText: original }).waitFor()
  assert.equal(await learned.count(), 0)
  await $('.decision-history summary').click()
  const retired = $('.decision-history .decision').filter({ hasText: preference })
  await retired.getByText(/Learned preference/).waitFor()
  await retired.getByRole('button', { name: 'Restore' }).click()
  await submit('Restore decision')
  await learned.getByText(/Creator/).waitFor()
  assert.doesNotMatch(await learned.innerText(), /Learned preference/)
  assert.deepEqual(errors, [])
  assert.equal(turns, 0)
  console.log(
    'PASS production grouping, output switching, shared and local decisions, learned preferences, history, mobile and unsent Story draft'
  )
} catch (error) {
  if (page) {
    await page.screenshot({ path: join(out, 'production-failure.png') })
    console.error((await page.locator('body').innerText()).slice(-1400))
  }
  throw error
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  await rm(home, { recursive: true, force: true })
}
