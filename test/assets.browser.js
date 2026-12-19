import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { start } from '../lib/server.js'
import { codec, fixturePDF, launchBrowser, movieType } from './browser-driver.js'

const home = await mkdtemp(join(tmpdir(), 'storybench-assets-'))
const out = process.env.STORYBENCH_TEST_OUTPUT || 'test-results'
await mkdir(out, { recursive: true })
let browser, page, server
try {
  const picked = []
  const instance = await start(
    join(home, 'Library'),
    0,
    { home, env: { HOME: home, PATH: home } },
    undefined,
    { picker: async () => picked.splice(0) }
  )
  server = instance.server
  const { store, url } = instance
  const { id, folder } = await store.create({ name: 'Coastal trails', mode: 'video' })
  const root = join(store.root, folder)
  browser = await launchBrowser()
  page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
  page.setDefaultTimeout(7500)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))

  const images = Array.from({ length: 43 }, (_, i) => 'Scene ' + String(i + 1).padStart(2, '0') + '.svg')
  const write = (file, data) => writeFile(join(root, file), data)
  await Promise.all(
    ['Sunrise.svg', ...images].map((name, i) =>
      write(
        'Assets/' + name,
        `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360">
      <rect width="640" height="360" fill="hsl(${(i * 43 + 192) % 360},45%,68%)"/>
      <circle cx="${120 + ((i * 73) % 400)}" cy="156" r="85" fill="#ffe294"/>
      <path d="M0 250 210 172 415 280 640 205V360H0Z" fill="#276877"/>
      <path d="M0 305 178 234 339 315 640 255V360H0Z" fill="#163a49"/>
    </svg>`
      )
    )
  )
  await page.setContent('<h1>Coastal trails</h1><p>Field guide</p>')
  await write('Assets/Field guide.pdf', await fixturePDF(page, { landscape: true }))
  await write('Assets/Outline.md', 'Climb to the lighthouse')
  await write('Assets/Route.json', JSON.stringify({ destination: 'North headland', distance: 14 }))
  await write('Work/Cache.bin', Buffer.from([1, 2, 3]))
  const render = (filter, ...args) =>
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', filter, ...args])
  render('sine=frequency=220:duration=1', join(root, 'Source/Narration.wav'))
  const cut = 'Drafts/Video/Trail.' + movieType
  render('testsrc2=s=480x270:d=1', '-c:v', ...codec, join(root, cut))
  const { files } = await store.get(id)
  const draft = files.find((f) => f.path === cut)
  const original = files.find((f) => f.name === 'Sunrise.svg')
  const release = await store.release(id, draft.id, { thumbnailIds: [original.id] })
  const project = await store.get(id)
  const copy = project.files.find((f) => f.id === release.thumbnailIds[0])
  assert.notEqual(copy.id, original.id)

  const $ = (selector) => page.locator(selector)
  const group = (name) => $(`[data-group="${name}"]`)
  const type = (name) => $(`[data-type="${name}"]`)
  const card = (file) => $(`[data-path="${file.path}" i]`)
  const cards = $('[data-path]:visible')
  const total = async () => Number(await $('[data-file-count]').textContent())
  const location = page.getByLabel('File location')
  const search = page.getByLabel('Find files')
  const click = (name) => page.getByRole('button', { name, exact: true }).click()
  await page.goto(url + '/#p/' + id + '/assets')
  await group('Images').waitFor()
  const counts = {
    Clips: 2,
    Thumbnails: 2,
    Images: images.length,
    Audio: 1,
    Text: 3,
    JSON: 1,
    Documents: 1,
    Other: 1
  }
  assert.equal(
    Object.values(counts).reduce((a, b) => a + b),
    project.files.length
  )
  assert.equal(await total(), project.files.length)
  for (const [name, count] of Object.entries(counts)) {
    assert.equal(await group(name).locator('[data-path]:visible').count(), Math.min(4, count), name)
    assert.equal(Number(await type(name).locator('small').textContent()), count, name)
  }
  for (const file of [original, copy]) await group('Thumbnails').locator(card(file)).waitFor()
  const releaseLink = group('Text').locator('.asset-owner').first()
  assert.equal(await releaseLink.getAttribute('href'), '#p/' + id + '/release/' + release.id)
  await releaseLink.click()
  await $('.ga-workspace').waitFor()
  assert(page.url().endsWith('/release/' + release.id))
  assert.equal(page.context().pages().length, 1)
  await page.goBack()
  await releaseLink.waitFor()
  assert(page.url().endsWith('/assets'))
  await page.evaluate(() => document.fonts.ready)
  await $('[data-path] img').evaluateAll((imgs) =>
    Promise.all(
      imgs.map((image) => {
        image.loading = 'eager'
        return image.decode()
      })
    )
  )
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.screenshot({ path: join(out, 'assets-1280.png') })
  await page.screenshot({ path: join(out, 'assets-full.png'), fullPage: true })

  // Search must cover files beyond both the four-card overview and the first page.
  await $('[data-all="Images"]').click()
  await cards.nth(39).waitFor()
  assert.equal(await cards.count(), 40)
  assert.equal(await total(), images.length)
  const shown = await cards.evaluateAll((els) => els.map((el) => el.dataset.path.toLowerCase()))
  const hidden = images.find((name) => !shown.includes('assets/' + name.toLowerCase()))
  assert.ok(hidden)
  await $('[data-more]').click()
  assert.equal(await cards.count(), images.length)
  await type('').click()
  await group('Clips').waitFor()
  await search.fill(hidden.toUpperCase())
  await page.getByLabel('Preview ' + hidden, { exact: true }).waitFor()
  assert.equal(await cards.count(), 1)
  assert.equal(await total(), 1)
  await search.fill('Nonexistent')
  await click('Clear filters')
  assert.equal(await total(), project.files.length)
  await type('Clips').click()
  await location.selectOption('draft')
  await card(draft).getByRole('checkbox').check()
  assert.equal(await cards.count(), 1)
  await location.selectOption('')
  await type('Thumbnails').click()
  await location.selectOption('release')
  await card(copy).getByRole('checkbox').check()
  assert.equal(await cards.count(), 1)
  await location.selectOption('asset')
  await card(original).waitFor()
  assert.equal(await cards.count(), 1)
  assert.equal(await card(original).getByRole('checkbox').isChecked(), false)
  await location.selectOption('')
  await type('').click()
  await group('Clips').waitFor()
  for (const file of [draft, copy]) assert(await card(file).getByRole('checkbox').isChecked())
  await click('ZIP selected (2)')
  const zip = new URL(await $('dialog a[download]').getAttribute('href'), url)
  assert.deepEqual(zip.searchParams.getAll('id').sort(), [draft.id, copy.id].sort())
  await click('Close dialog')
  for (const [value, name] of [
    ['source', 'Narration.wav'],
    ['work', 'Cache.bin']
  ]) {
    await location.selectOption(value)
    await page.getByLabel('Preview ' + name, { exact: true }).waitFor()
    assert.equal(await cards.count(), 1)
  }
  await location.selectOption('')
  await type('JSON').click()
  await click('Preview Route.json')
  await $('dialog pre').filter({ hasText: 'North headland' }).waitFor()
  assert.deepEqual(JSON.parse(await $('dialog pre').textContent()), {
    destination: 'North headland',
    distance: 14
  })
  await click('Close dialog')

  const camera = join(home, 'Camera')
  await mkdir(camera)
  const take = join(camera, 'Take 7.mp4')
  await writeFile(take, 'take seven')
  picked.push(take)
  await click('Import from disk…')
  const dialog = $('dialog')
  await dialog.getByText('The originals are moved out of their current location.').waitFor()
  await dialog.getByText('Take 7.mp4 · 10 B').waitFor()
  await dialog.locator('[name=folder]').fill('recordings')
  await click('Move into Source')
  await $('.toast').filter({ hasText: 'Moved 1 file into Source' }).waitFor()
  assert.equal(existsSync(take), false)
  assert.equal(readFileSync(join(root, 'Source/recordings/Take 7.mp4'), 'utf8'), 'take seven')
  assert.ok((await store.get(id)).files.some((f) => f.path === 'Source/recordings/Take 7.mp4'))
  await click('Import from disk…')
  assert.equal(await $('dialog[open]').count(), 0)

  const agentTake = join(camera, 'Agent take.mp4')
  await writeFile(agentTake, 'agent take')
  const asked = await store.requestImport(id, { paths: [agentTake], folder: 'recordings' })
  const leftover = await store.requestImport(id, { paths: [join(camera, 'Take 7.mp4')] }).catch((e) => e)
  assert.match(leftover.message, /Not found/)
  const extra = join(camera, 'Spare.mp4')
  await writeFile(extra, 'spare')
  await store.requestImport(id, { paths: [extra] })
  await page.reload()
  const requests = $('.import-requests article')
  await requests.first().waitFor()
  assert.equal(await requests.count(), 2)
  assert.match(await requests.first().innerText(), /An agent asks to import 1 file/)
  assert.equal(await requests.first().locator('.import-paths code').innerText(), agentTake)
  assert.match(await requests.first().innerText(), /originals are moved out of their current location/)
  assert.equal(existsSync(agentTake), true)
  await requests.first().getByRole('button', { name: 'Approve and move' }).click()
  await $('.toast').filter({ hasText: 'Moved 1 file into Source' }).waitFor()
  assert.equal(existsSync(agentTake), false)
  assert.equal(readFileSync(join(root, 'Source/recordings/Agent take.mp4'), 'utf8'), 'agent take')
  await $('.import-requests article').getByRole('button', { name: 'Dismiss' }).click()
  await page.getByText('Import request dismissed').waitFor()
  assert.equal(await $('.import-requests').count(), 0)
  assert.equal(readFileSync(extra, 'utf8'), 'spare')
  assert.deepEqual(await store.importRequests(id), [])
  assert.equal(asked.files.length, 1)
  assert.deepEqual(errors, [])
  console.log(
    'PASS grouped Assets, type and location filters, deep search, ZIP selection, JSON preview and import from disk'
  )
} catch (error) {
  if (page) await page.screenshot({ path: join(out, 'assets-failure.png') })
  throw error
} finally {
  await browser?.close()
  server?.close()
  await rm(home, { recursive: true, force: true })
}
