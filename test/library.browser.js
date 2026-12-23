import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { start } from '../lib/server.js'
import { launchBrowser } from './browser-driver.js'

const home = await mkdtemp(join(tmpdir(), 'storybench-library-'))
const out = process.env.STORYBENCH_TEST_OUTPUT || 'test-results'
await mkdir(out, { recursive: true })
const { server, store, url } = await start(join(home, 'Library'), 0, {
  home,
  env: { HOME: home, PATH: home }
})
let browser, page
try {
  const production = await store.create({
    name: 'Harbour guide',
    projectOnly: true,
    initial: { name: 'Arrival by sea', mode: 'slides', template: 'presentation' }
  })
  const { id, folder, productionId } = production
  await writeFile(join(store.projectFolder(productionId), 'Assets', 'Wharf notes.txt'), 'Shared')
  await store.get(productionId)
  const root = join(store.root, folder)
  await writeFile(
    join(root, 'Drafts/Slides', 'Arrival.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect fill="#4a697d" width="640" height="360"/></svg>'
  )
  await writeFile(join(root, 'Assets', 'Harbour & coast.csv'), 'Arrival,Departure')
  const { files } = await store.get(id)
  const draft = files.find((f) => f.kind === 'draft')
  const asset = files.find((f) => f.kind === 'asset')
  await store.update(id, {
    notes: [{ fileId: draft.id, slide: 1, text: 'Move the compass to the left' }]
  })
  const release = await store.release(id, draft.id, { title: 'Harbour map', tags: ['coastline'] })
  const other = await store.create({ name: 'Walking tours', template: 'walkthrough' })
  const otherFolder = join(store.root, other.folder)
  await writeFile(join(otherFolder, 'Source', 'Harbour tour.txt'), 'Outline')
  for (let i = 0; i < 32; i++)
    await writeFile(join(otherFolder, 'Assets', 'Beacon ' + i + '.txt'), 'test')
  await store.get(other.id)
  for (let i = 1; i <= 24; i++) await store.create({ name: 'Project ' + i, projectOnly: true })

  browser = await launchBrowser()
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } })
  page = await context.newPage()
  page.setDefaultTimeout(7500)
  const errors = []
  const loads = []
  context.on('request', (req) => {
    const route = new URL(req.url())
    if (route.pathname === '/api/state') loads.push(route.searchParams.get('project'))
  })
  page.on('pageerror', (err) => errors.push(err.message))
  const $ = (sel) => page.locator(sel)
  const search = page.getByLabel('Search projects')
  const matches = $('.library-match')
  const result = (view) => $('.library-match[data-view="' + view + '"]')
  await page.goto(url)
  await search.waitFor()
  assert.equal(await $('.production').count(), 24)
  assert(await $('.root').evaluate((el) => el.getBoundingClientRect().bottom <= innerHeight))
  assert.equal(await $('.production').filter({ hasText: production.name }).count(), 0)
  await $('.library-more').click()
  assert.equal(await $('.production').count(), 25)
  await $('.production').filter({ hasText: production.name }).click()
  await $('.tabs').waitFor()
  assert(page.url().endsWith('#p/' + id))
  await page.goBack()
  await search.waitFor()
  assert.equal(await $('.production').count(), 25)
  assert.equal(await $('.production').filter({ hasText: production.name }).count(), 0)
  assert.match(await $('.resume').innerText(), /Arrival by sea/)
  assert.match(await $('.resume').innerText(), /Harbour guide/)
  assert.equal(await $('.resume').getAttribute('href'), '#p/' + id + '/story')
  await search.fill('HARBOUR')
  await matches.nth(2).waitFor()
  assert.equal(await $('.resume').isVisible(), false)
  assert.equal(await $('.production').count(), 1)
  assert.match(await $('.production').innerText(), /1 review · 1 open note · 1 published/)
  assert.equal(await result('assets').count(), 2)
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.screenshot({ path: join(out, 'library-search.png') })

  await matches.filter({ hasText: asset.name }).click()
  await page.getByLabel('Find files').waitFor()
  assert.equal(await page.getByLabel('Find files').inputValue(), asset.path)
  assert.equal(await $('[data-path]').count(), 1)
  assert(page.url().endsWith('/assets/' + asset.id))
  await page.goBack()
  await search.waitFor()
  assert.equal(await search.inputValue(), 'HARBOUR')
  await search.fill('wharf notes')
  await result('assets').click()
  await page.getByLabel('Find files').waitFor()
  assert.equal(await page.getByLabel('Find files').inputValue(), 'Assets/Wharf notes.txt')
  assert.equal(await $('[data-use-shared]').count(), 1)
  await page.goBack()
  await search.fill('compass')
  await result('review').click()
  await $('.rv-note').waitFor()
  assert(page.url().endsWith('/review/' + draft.id))
  await page.goBack()
  await search.fill('coastline')
  await result('release').click()
  await $('.ga-workspace').waitFor()
  assert(page.url().endsWith('/release/' + release.id))
  assert.equal(context.pages().length, 1)
  await page.goBack()
  await result('release').waitFor()
  assert.equal(await search.inputValue(), 'coastline')
  await search.fill('beacon')
  await matches.nth(29).waitFor()
  assert.equal(await matches.count(), 30)
  assert.match(await $('.library-results h3').innerText(), /30 of 32/)
  await search.fill('not-in-this-library')
  await $('#none').waitFor()
  await search.clear()
  assert.equal(await matches.filter({ visible: true }).count(), 0)
  await page.getByRole('link', { name: 'Storage', exact: true }).click()
  await $('.usage').waitFor()
  assert.equal(
    await $('.stack h2').first().innerText(),
    await $('.root small')
      .innerText()
      .then((s) => s.replace('in library', 'in this library'))
  )
  assert(loads.includes(id))
  assert(loads.includes(''))
  assert(!loads.includes(null))

  // Legacy projects have a production menu instead of a project overview.
  await page.goto(url + '/#p/' + other.id)
  await $('.production-menu summary').click()
  await $('.production-menu').getByRole('button', { name: 'Retire project' }).click()
  await $('dialog button.primary').click()
  await search.fill('beacon')
  await $('#none').waitFor()
  assert.equal(await matches.count(), 0)
  await page.getByRole('link', { name: 'Retired 1', exact: true }).click()
  await $('.library')
    .filter({ hasText: 'Walking tours' })
    .getByRole('button', { name: 'Restore' })
    .click()
  await $('.empty').filter({ hasText: 'No retired projects' }).waitFor()
  assert.deepEqual(errors, [])
  console.log(
    'PASS compact library, paged projects, cross-project search, targeted assets, feedback, release links and storage totals'
  )
} catch (error) {
  if (page) await page.screenshot({ path: join(out, 'library-failure.png') })
  throw error
} finally {
  await browser?.close()
  server.close()
  await rm(home, { recursive: true, force: true })
}
