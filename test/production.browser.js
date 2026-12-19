import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { recordObservation } from '../lib/postures.js'
import { saveArcRound } from '../lib/arc-store.js'
import { start } from '../lib/server.js'
import { launchBrowser } from './browser-driver.js'
import { fixtureClient } from './test-platform.js'

const home = await mkdtemp(join(tmpdir(), 'storybench-production-'))
const out = process.env.STORYBENCH_TEST_OUTPUT || 'test-results'
await mkdir(out, { recursive: true })
await fixtureClient(home, 'codex')
let turns = 0,
  agentChange
const { url, store, server } = await start(join(home, 'Library'), 0, {
  home,
  env: { HOME: home, PATH: home },
  listModels: async () => [{ id: 'studio', name: 'Studio', efforts: ['high'], default: true }],
  runAgent: async ({ onText }) => {
    turns++
    await agentChange?.()
    onText('Change saved')
  }
})
let browser, page
try {
  const first = await store.create({
    name: 'Harbour stories',
    projectOnly: true,
    initial: {
      name: 'Harbour walks',
      mode: 'slides',
      template: 'presentation',
      brief: 'A slow walk to the lighthouse.'
    }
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
  const menu = async (label) => {
    await $('.production-menu summary').click()
    await click(label)
  }
  const production = (name) => $('.rail [data-mode] a').filter({ hasText: name })
  const title = (name) => page.getByRole('heading', { level: 1, name, exact: true }).waitFor()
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
  await click('Make draft')
  await page.waitForFunction(() =>
    document.querySelector('.agent-composer textarea').value.includes('latest edits')
  )
  assert.equal(turns, 0)
  await click('Agent')
  assert.equal(await $('[data-do=mode]').count(), 0)
  assert.equal(await $('.tabs').getByText('Arcs').count(), 0)
  assert.match(await $('.production-type').innerText(), /Slide deck/)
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

  await click('Add production')
  await field('name').fill('The ferry')
  await submit('Create production')
  await title('The ferry')
  const secondId = new URL(page.url()).hash.split('/')[1]
  assert.notEqual(secondId, first.id)
  assert.equal(await $('.beat').count(), 0)
  assert.equal(await $('.brief .prose').count(), 0)
  assert.match(await $('.production-type').innerText(), /Video/)
  await menu('Rename production')
  await field('name').fill('Episode 2 · The ferry')
  await submit('Rename')
  await title('Episode 2 · The ferry')
  await $('.project-name a').click()
  await click('Rename project')
  await field('name').fill('Coast & harbour')
  await submit('Rename')
  await title('Coast & harbour')
  await production('The ferry').click()
  await title('Episode 2 · The ferry')
  await tab('Creative decisions')
  await active.filter({ hasText: revised }).waitFor()
  await click('Add decision')
  await field('scope').selectOption('output')
  await field('topic').fill('Sound design')
  await field('decision').fill('Keep the ferry horn under the end credits.')
  await submit('Save decision')
  assert.equal(await active.count(), 2)
  await page.reload()
  await active.filter({ hasText: 'This production only' }).waitFor()
  await shot('decisions')
  await page.setViewportSize({ width: 390, height: 844 })
  await shot('mobile')

  await click('Open sidebar')
  await shot('mobile-navigation')
  await page.getByLabel('Find production').fill('WALKS')
  assert.equal(await production('The ferry').isVisible(), false)
  await production('Harbour walks').click()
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
  await $('.story-notes summary').click()
  await $('.brief .prose').filter({ hasText: first.brief }).waitFor()
  await shot('story')
  await page.setViewportSize({ width: 1366, height: 900 })
  await click('Collapse sidebar')
  await page.reload()
  await click('Open sidebar')
  await click('Agent')
  await $('.agent-top strong').filter({ hasText: 'Harbour walks' }).waitFor()
  await page.setViewportSize({ width: 980, height: 768 })
  await shot('tablet-chat')
  await page.setViewportSize({ width: 1366, height: 900 })
  await production('The ferry').click()
  await $('.agent-top strong').filter({ hasText: 'Episode 2 · The ferry' }).waitFor()
  await $('.agent-composer textarea').waitFor()
  assert.equal(await $('.agent-composer textarea').inputValue(), '')
  await click('Agent')
  await production('Harbour walks').click()
  await title('Harbour walks')
  await tab('All projects')
  await $('.production').waitFor()
  assert.equal(await $('.production').count(), 1)
  assert.match(await $('.production').innerText(), /1 video · 1 deck/)
  assert.equal(await $('.production h3').innerText(), 'Coast & harbour')
  await page.getByLabel('Search projects').fill('COAST')
  assert.equal(await $('.production').count(), 1)
  await page.getByLabel('Search projects').fill('episode 2')
  assert.equal(await $('.production').getAttribute('href'), '#p/' + secondId + '/direction/decisions')
  assert.match(await $('.production').innerText(), /1 review · 1 open note/)
  assert.match(await $('.library-output').innerText(), /The ferry/)
  await page.route(
    '**/api/postures/' + secondId,
    (route) => route.fulfill({ status: 409, json: { error: 'Production unavailable.' } }),
    { times: 1 }
  )
  await $('.production').click()
  await title('Episode 2 · The ferry')
  assert.match(await production('Harbour walks').getAttribute('title'), /1 open note/)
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
  await menu('Duplicate production')
  await field('name').fill('Crossing at dusk')
  await submit('Duplicate')
  await title('Crossing at dusk')
  const duplicate = new URL(page.url()).hash.split('/')[1]
  assert.equal((await store.get(duplicate)).sourceId, secondId)
  // Show the most actionable state for each production without opening chat.
  await page.route(
    '**/api/state?**',
    async (route) => {
      const response = await route.fetch()
      const json = await response.json()
      json.running = [first.id, secondId, duplicate]
      json.approvals = [first.id, duplicate]
      json.questions = [first.id]
      await route.fulfill({ response, json })
    },
    { times: 1 }
  )
  await page.reload()
  await production('Harbour walks').getByLabel('Pending question').waitFor()
  await production('The ferry').getByLabel('Agent running').waitFor()
  await production('Crossing at dusk').getByLabel('Awaiting approval').waitFor()
  await shot('activity')
  await menu('Archive production')
  await submit('Archive production')
  await title('Coast & harbour')
  assert.equal(await production('Crossing at dusk').count(), 0)
  assert.equal((await store.get(duplicate)).archived, true)
  await $('.project-archive summary').click()
  await shot('archive')
  await click('Restore')
  await production('Crossing at dusk').waitFor()
  assert(!(await store.get(duplicate)).archived)
  await tab('All projects')
  await click('New project')
  await field('name').fill('Next season')
  await $('dialog .format-picker label').filter({ hasText: 'Empty project' }).click()
  await submit('Create project')
  await title('Next season')
  assert.equal(await $('.production-row').count(), 0)
  await shot('empty')
  await click('Add slide deck')
  await field('name').fill('New departures')
  await submit('Create production')
  await title('New departures')
  assert.match(await $('.production-type').innerText(), /Slide deck/)
  assert.equal(turns, 0)
  const deckId = new URL(page.url()).hash.split('/')[1]
  const folder = store.projectFolder(deckId)
  const beats = Array.from({ length: 48 }, (_, i) => ({ title: 'Departure ' + (i + 1) }))
  await store.update(deckId, { beats })
  await page.reload()
  await $('.arc-empty').waitFor()
  const lateBeat = $('.beat').nth(36)
  await lateBeat.evaluate((el) => el.scrollIntoView({ block: 'center' }))
  const before = await page.evaluate(() => scrollY)
  assert(before > 1000)
  await lateBeat.getByRole('button', { name: 'Edit beat' }).click()
  await field('title').fill('Evening departure')
  // A file arriving while the dialog is open advances the production revision.
  await writeFile(join(folder, 'Assets', 'schedule.txt'), 'Platform 3')
  await submit('Save beat')
  assert((await store.get(deckId)).files.some((file) => file.name === 'schedule.txt'))
  await lateBeat.getByText('Evening departure').waitFor()
  await $('.arc-empty').waitFor()
  assert(
    Math.abs((await page.evaluate(() => scrollY)) - before) < 3,
    'Editing a late beat should preserve the reading position'
  )

  await click('Add production notes')
  await field('brief').fill('My unsaved notes')
  await store.update(deckId, { brief: 'Agent notes' }, 'agent')
  await click('Save production notes')
  await $('dialog .dialog-error').waitFor()
  assert.equal(await field('brief').inputValue(), 'My unsaved notes')
  assert.equal((await store.get(deckId)).brief, 'Agent notes')
  await submit('Cancel')
  await $('.story-notes summary').waitFor({ timeout: 15000 })
  await $('.story-notes summary').click()
  await $('.story-notes').getByText('Agent notes').waitFor()
  await $('.story-notes summary').click()

  // Ordinary Story activity refreshes after chat. Reviewing a proposal must
  // keep its place until the creator deliberately accepts the pending changes.
  await click('Agent')
  const ask = async (text) => {
    await page.getByLabel('Message agent').fill(text)
    await click('Send message')
  }
  agentChange = async () => {
    await writeFile(
      join(folder, 'Drafts/Slides', 'Evening.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg"/>'
    )
    await store.update(deckId, { brief: 'The last train of the day.' }, 'agent')
  }
  await ask('Save the new brief and draft')
  await $('.context').getByText('Evening.svg').waitFor()
  await $('.story-notes summary').click()
  await $('.brief').getByText('The last train of the day.').waitFor()
  const option = (title) => `# ${title}

## TLDR Summary
A day on the rails.

## Open
Watch the sunrise.

## Beats
1. Depart.
2. Arrive.

## Close
Take the last train.

## Why this arc
Return to the first image.
`
  const initialRound = saveArcRound(folder, deckId, {
    baseRevision: 0,
    model: 'Studio',
    name: 'rail-options',
    inputs: { kind: 'slides', sources: [] },
    documents: [option('Station first'), option('Journey first')]
  })
  await click('Refresh story options')
  for (const [view, selector] of [
    ['preview', '.arc-document'],
    ['comparison', '.arc-comparison']
  ]) {
    if (view === 'preview') await $('.arc-option').first().click()
    else await click('Compare')
    await $(selector).waitFor()
    const brief = 'Updated during ' + view
    agentChange = () => store.update(deckId, { brief }, 'agent')
    await ask('Edit while reviewing the ' + view)
    await $('#alert [data-do=refresh]').waitFor()
    assert(await $(selector).isVisible())
    assert.equal(await $('.brief').getByText(brief).count(), 0)
    await $('#alert [data-do=refresh]').click()
    await $('.story-notes summary').click()
    await $('.brief').getByText(brief).waitFor()
  }
  // A refinement still needs to reach the creator previewing its parent round.
  await $('.arc-option').first().click()
  await $('.arc-document').waitFor()
  agentChange = () =>
    saveArcRound(folder, deckId, {
      baseRevision: 1,
      parent: initialRound.round.id,
      model: 'Studio',
      name: 'evening-options',
      inputs: { kind: 'slides', sources: [] },
      documents: [option('Twilight departure')]
    })
  await ask('Refine the opening')
  await $('.arc-option').filter({ hasText: 'Twilight departure' }).waitFor()
  assert.equal(turns, 4)
  await tab('All projects')
  await click('New project')
  await field('name').fill('Long project · ' + 'Coastline'.repeat(12))
  await $('dialog .format-picker label').filter({ hasText: 'Slide deck' }).click()
  await submit('Create project')
  await $('.production-heading h1').filter({ hasText: 'Long project' }).waitFor()
  assert.match(await $('.production-type').innerText(), /Slide deck/)
  await page.setViewportSize({ width: 360, height: 750 })
  await shot('long-name')
  await $('.agent-bar .back').click()
  await $('.project-heading').waitFor()
  await shot('long-project')
  assert.deepEqual(errors, [])
  console.log('PASS long Story save position, agent updates and protected proposal previews')
  console.log(
    'PASS project grouping, production switching, duplication, archive, empty projects, shared and local decisions, learned preferences, history, mobile and unsent Story draft'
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
