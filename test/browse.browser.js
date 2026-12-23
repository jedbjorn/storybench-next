import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { start } from '../lib/server.js'
import { codec, launchBrowser, movieType } from './browser-driver.js'

const home = await mkdtemp(join(tmpdir(), 'storybench-browse-'))
const out = process.env.STORYBENCH_TEST_OUTPUT || 'test-results'
await mkdir(out, { recursive: true })
const { server, store, url } = await start(join(home, 'Library'), 0, {
  home,
  env: { HOME: home, PATH: home }
})
let browser, page
try {
  browser = await launchBrowser()
  // Render the bundled sample illustrations as playable landscape and portrait cuts.
  const art = (name) => resolve('examples/line-atlas/source/assets/diagrams', name + '.svg')
  const still = await browser.newPage()
  const draft = async (item, title, format, scene) => {
    const slides = item.mode === 'slides'
    const name = title + (slides ? '.svg' : '.' + movieType)
    let source = art(scene)
    if (!slides) {
      await still.setViewportSize(
        format === 'short' ? { width: 180, height: 320 } : { width: 480, height: 270 }
      )
      await still.goto(pathToFileURL(source).href)
      await still.evaluate(() =>
        document.documentElement.setAttribute('preserveAspectRatio', 'xMidYMid slice')
      )
      source = join(home, name)
      execFileSync(
        'ffmpeg',
        [
          '-loglevel',
          'error',
          '-f',
          'image2pipe',
          '-i',
          'pipe:0',
          '-pix_fmt',
          'yuv420p',
          '-c:v',
          ...codec,
          source
        ],
        { input: await still.screenshot() }
      )
    }
    const file = await store.addFile(item.id, { kind: 'draft', name }, source)
    if (format) await store.deliverable(item.id, file.id, { format })
    return file.id
  }
  const project = (name) => store.create({ name, projectOnly: true })
  const output = (owner, name, mode = 'video') => store.createOutput(owner.id, { name, mode })
  const harbour = await project('Harbour guide')
  const mixed = await output(harbour, 'Crossing the inlet')
  const feature = await draft(mixed, 'Ferry tour', 'long', 'departure')
  const clip = await draft(mixed, 'Dockside', 'short', 'arrival')
  const tags = ['waterline']
  await store.release(mixed.id, feature, { tags })
  const teaser = await store.release(mixed.id, clip, { tags })
  await store.deliverable(mixed.id, teaser.id, { consumed: true })
  const map = await output(harbour, 'Harbour briefing', 'slides')
  const chart = await draft(map, 'Sailing chart', 'presentation', 'route')
  await store.update(map.id, { notes: [{ fileId: chart, slide: 1, text: 'Highlight the pier' }] })
  const archived = await output(harbour, 'Winter crossing')
  await store.update(archived.id, { archived: true })

  const island = await project('Island railway')
  const trip = await output(island, 'After sunset')
  const journey = await draft(trip, 'Evening train', 'long', 'arrival')
  const film = await store.release(trip.id, journey)
  await store.deliverable(trip.id, film.id, { consumed: true })
  const short = await output(island, 'Twenty seconds on the platform')
  await draft(short, 'Departures', 'short', 'departure')
  const timetable = await output(island, 'Island timetable', 'slides')
  const schedule = await draft(timetable, 'Train times', 'presentation', 'departure')
  const deck = await store.release(timetable.id, schedule)
  await store.deliverable(timetable.id, deck.id, { consumed: true })

  const coast = await store.create({ name: 'North shore', mode: 'video' })
  await draft(coast, 'Coastal path', null, 'arrival')
  const past = await project('Old harbour')
  const season = await output(past, 'Past season')
  await store.retireProject(past.id, true, (await store.get(past.id)).revision)
  const gone = await output(island, 'Old signal box')
  await store.retireProduction(gone.id, true, (await store.get(gone.id)).revision)
  await still.close()

  page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.setDefaultTimeout(7500)
  const errors = []
  page.on('pageerror', (err) => errors.push(err.message))
  const $ = (selector) => page.locator(selector)
  const scope = (name) => $('#library [data-scope="' + name + '"]')
  const chips = page.getByRole('group', { name: 'Filter by status' })
  const chip = (name) => chips.getByRole('button', { name })
  const selected = () =>
    chips.locator('[aria-pressed=true]').evaluateAll((els) => els.map((el) => el.dataset.stage))
  const sort = page.getByLabel('Sort by')
  const search = $('#library input[type=search]')
  const rows = $('.browse-row')
  const row = (item) => $('.browse-row[data-production="' + item.id + '"]')
  const listed = () => rows.evaluateAll((els) => els.map((el) => el.dataset.production))
  const expected = async (...items) =>
    assert.deepEqual(
      await listed(),
      items.map((item) => item.id)
    )
  const shot = async (name) => {
    await page.evaluate(() => document.fonts.ready)
    await page.waitForFunction(() =>
      [...document.querySelectorAll('#library img')].every(
        (image) =>
          !image.offsetWidth || image.getBoundingClientRect().top >= innerHeight || image.naturalWidth
      )
    )
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await page.mouse.move(0, 0)
    await page.screenshot({ path: join(out, name + '.png'), animations: 'disabled' })
  }
  await page.goto(url)
  await scope('all').waitFor()
  assert.equal(await scope('all').getAttribute('aria-pressed'), 'true')
  await page.getByRole('button', { name: 'Dismiss setup' }).click()
  await shot('browse-home')
  await search.fill('highlight the pier')
  await $('.library-match[data-view=review]').waitFor()
  assert.equal(await $('.library-match').getAttribute('href'), '#p/' + map.id + '/review/' + chart)
  await search.fill('Crossing')
  assert.equal(await $('.library .production').getAttribute('href'), '#p/' + mixed.id)
  await scope('projects').click()
  await $('#none').waitFor()
  await $('#none button').click()
  assert.equal(await search.inputValue(), '')
  assert.equal(await $('.library .production').count(), 3)
  assert.match(await $('.library').innerText(), /Old harbour/)
  await search.fill('Harbour')
  assert.equal(await $('.library .production').count(), 1)
  await search.clear()

  // Mixed productions appear once and can be in several stages.
  const heading = $('.library-heading h1')
  await scope('productions').click()
  assert.equal(await heading.innerText(), 'Productions')
  await sort.selectOption('name')
  // Nothing selected lists everything, with retired work last.
  await expected(trip, mixed, map, timetable, coast, short, gone, season)
  assert.deepEqual(await selected(), [])
  assert.match(await row(mixed).locator('.browse-status').innerText(), /Published\s+Consumed/)
  assert.match(await row(mixed).locator('.browse-action').innerText(), /Open release/)
  assert.match(await row(map).locator('.browse-action').innerText(), /1 open note/)
  assert.equal(await row(gone).locator('.browse-status').innerText(), 'Retired')
  assert.match(await row(gone).innerText(), /Deletes/)
  await shot('browse-productions')
  await chip('Review').click()
  assert.deepEqual(await selected(), ['review'])
  // The consumed timetable keeps an active draft but needs no more review.
  await expected(map, coast, short)
  await chip('Review').click()
  await chip('Published').click()
  await expected(mixed)
  await chip('Retired').click()
  await expected(mixed, gone, season)
  await shot('browse-chips')
  await chip('Published').click()
  await row(gone).getByRole('button', { name: 'Restore', exact: true }).click()
  await row(gone).waitFor({ state: 'detached' })
  await expected(season)
  await row(season).getByRole('button', { name: 'Restore project' }).waitFor()
  await chip('Retired').click()
  await chip('Consumed').click()
  await expected(trip, mixed, timetable)
  await chip('Consumed').click()
  const consumed = async () =>
    (await listed()).map((id) => [mixed.id, trip.id, timetable.id].includes(id)).slice(0, 7)
  await sort.selectOption('consumed')
  assert.deepEqual(await consumed(), [true, true, true, false, false, false, false])
  await sort.selectOption('unconsumed')
  assert.deepEqual(await consumed(), [false, false, false, false, true, true, true])
  await sort.selectOption('name')

  // The staged feature and consumed teaser have different destinations.
  await scope('videos').click()
  assert.equal(await heading.innerText(), 'Videos')
  assert.equal(await row(mixed).locator('.browse-status').innerText(), 'Published')
  await chip('Published').click()
  await expected(mixed)
  await search.fill('Crossing')
  await expected(mixed)
  await row(mixed).locator('.browse-action').click()
  await $('.ga-sections').waitFor()
  assert(page.url().endsWith('#p/' + mixed.id + '/release'))
  await page.goBack()
  await row(mixed).waitFor()
  assert.equal(await scope('videos').getAttribute('aria-pressed'), 'true')
  assert.equal(await heading.innerText(), 'Videos')
  assert.equal(await search.inputValue(), 'Crossing')
  assert.deepEqual(await selected(), ['published'])
  assert.equal(await sort.inputValue(), 'name')
  await expected(mixed)
  await search.clear()
  await chip('Published').click()
  await scope('shorts').click()
  await expected(mixed, short)
  await chip('Consumed').click()
  await expected(mixed)
  await row(mixed).locator('.browse-status [data-stage=consumed]').click()
  await $('.ga-open').waitFor()
  assert(page.url().endsWith('#p/' + mixed.id + '/release/consumed'))
  assert.match(await $('.ga-open').innerText(), /Dockside/)
  await page.goBack()
  await row(mixed).waitFor()
  await chip('Consumed').click()
  await search.fill('waterline')
  const release = $('.library-match[data-view=release]')
  await release.waitFor()
  assert.equal(await release.getAttribute('href'), '#p/' + mixed.id + '/release/' + teaser.id)
  await chip('Published').click()
  await $('#none').waitFor()
  assert.equal(await release.count(), 0)
  await scope('all').click()
  assert.equal(await heading.innerText(), 'Projects')
  await release.nth(1).waitFor()
  assert.equal(await release.count(), 2)
  await search.clear()

  await page.setViewportSize({ width: 375, height: 812 })
  await scope('decks').click()
  await sort.selectOption('name')
  await expected(map, timetable)
  await shot('browse-decks-mobile')
  await chip('Consumed').click()
  await expected(timetable)
  await row(timetable).locator('.browse-name').click()
  await $('.tabs').waitFor()
  assert(page.url().endsWith('#p/' + timetable.id))
  await page.goBack()
  await row(timetable).waitFor()
  await expected(timetable)
  assert.deepEqual(errors, [])
  console.log('PASS library scopes, publication filters, sorting, scoped search and navigation')
} catch (error) {
  if (page) await page.screenshot({ path: join(out, 'browse-failure.png') })
  throw error
} finally {
  await browser?.close()
  server.close()
  await rm(home, { recursive: true, force: true })
}
