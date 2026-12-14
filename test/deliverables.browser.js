import { launchBrowser, codec, movieType } from './browser-driver.js'
import { fixtureClient } from './test-platform.js'
import { start } from '../lib/server.js'
import { mkdtemp, mkdir, writeFile, rm, rename } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const home = await mkdtemp(join(tmpdir(), 'storybench-gallery-'))
const out = process.env.STORYBENCH_TEST_OUTPUT || 'test-results'
await mkdir(out, { recursive: true })
await fixtureClient(home, 'codex')
const calls = []
const design = 'https://www.canva.com/design/StudioTour/edit'
const titles = ['Studio tour', 'Inside the studio', 'Making the tour']
const { server, url, store } = await start(join(home, 'Library'), 0, {
  home,
  env: { PATH: home, HOME: home },
  listModels: async () => [{ id: 'studio', name: 'Studio', efforts: ['high'], default: true }],
  async runAgent({ prompt, onText }) {
    const context = JSON.parse(prompt.split('\n').find((line) => line.startsWith('{"projectId"')))
    calls.push({ prompt, context })
    if (calls.length === 1) {
      const current = await store.get(context.projectId)
      await store.updateRelease(
        current.id,
        context.selected[0].id,
        {
          titles,
          description: 'A look behind the scenes.',
          canvaUrl: design,
          thumbnailIds: current.files.filter((f) => f.kind === 'asset').map((f) => f.id)
        },
        current.revision
      )
    }
    onText('Finished request ' + calls.length)
  }
})
let browser, page
try {
  const { id, folder } = await store.create({ name: 'Studio tour', template: 'walkthrough' })
  const production = join(store.root, folder)
  for (const [i, color] of ['#31748f', '#c46548', '#703d69'].entries())
    await writeFile(
      join(production, 'Assets', 'cover' + i + '.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect fill="' +
        color +
        '" width="100%" height="100%"/><circle cx="' +
        (100 + i * 160) +
        '" cy="175" r="95" fill="#fed8ae"/></svg>'
    )
  const films = [titles[0], 'The light', 'The edit', 'The reveal']
  for (const [i, title] of films.entries()) {
    execFileSync('ffmpeg', [
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=' + (i ? '180x320' : '480x270') + ':d=1',
      '-c:v',
      ...codec,
      join(production, 'Drafts/Video', title + '.' + movieType)
    ])
    const { files } = await store.get(id)
    const file = files.find((f) => f.name === title + '.' + movieType)
    await store.deliverable(id, file.id, {
      format: i ? 'short' : 'long',
      title,
      tags: [i ? 'Clips' : 'Launch']
    })
  }
  browser = await launchBrowser()
  page = await browser.newPage({ viewport: { width: 1280, height: 720 } })
  page.setDefaultTimeout(7500)
  const errors = []
  page.on('pageerror', (err) => errors.push(err.message))
  const $ = (selector) => page.locator(selector)
  const click = (name) => page.getByRole('button', { name, exact: true }).click()
  const shot = async (label) => {
    await page.evaluate(() => document.fonts.ready)
    await page.screenshot({ path: join(out, label + '.png') })
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    for (const element of await $('.ga-head,.rv-toolbar,.rv-player,.ga-preview,.ga-viewer').all()) {
      const box = await element.boundingBox()
      if (box)
        assert(box.x >= 0 && box.x + box.width <= 1281 && box.y + box.height <= 721, JSON.stringify(box))
    }
  }
  const route = url + '/#p/' + id
  await page.goto(route + '/review')
  const film = $('.ga-open').filter({ hasText: titles[0] })
  await film.waitFor()
  assert.equal(await $('.ga-card').count(), 4)
  assert.equal(await $('.ga-section').count(), 2)
  await $('.ga-cover img').evaluateAll((images) =>
    Promise.all(
      images.map((image) => {
        image.loading = 'eager'
        return image.decode()
      })
    )
  )
  await shot('review-gallery')
  const search = page.getByLabel('Find files')
  await search.fill('Launch')
  assert.equal(await $('.ga-card:visible').count(), 1)
  await film.click()
  await click('Close review')
  await film.waitFor()
  assert.equal(await search.inputValue(), 'Launch')
  await search.clear()
  await film.click()
  await page.getByLabel('Feedback', { exact: true }).fill('Trim the opening')
  await click('Add note')
  await page.getByText('Trim the opening').waitFor()
  await shot('review-1280')
  await click('Retire')
  await $('.ga-card').first().waitFor()
  assert.equal(await film.count(), 0)
  await $('.ga-status a').filter({ hasText: 'Retired' }).click()
  await film.click()
  await page.getByText('Trim the opening').waitFor()
  assert.equal(await $('.rv-compose').isVisible(), false)
  await click('Restore')
  await film.click()
  await $('.rv-toolbar [data-do=release]').click()
  await page.getByText('Launch agent for thumbnails and details?').waitFor()
  assert.equal(await $('.ga-viewer').count(), 0)
  assert.equal(calls.length, 0)
  const staged = (await store.get(id)).files.find((f) => f.sourceId)
  assert.equal(staged.description, undefined)
  await shot('release-offer')
  const gallery = page
  async function newTab(open) {
    const popup = gallery.context().waitForEvent('page', { timeout: 7500 })
    await open()
    page = await popup
    page.on('pageerror', (err) => errors.push(err.message))
    page.setDefaultTimeout(7500)
    await $('.ga-workspace').waitFor()
    assert.equal(await $('.ga-viewer,dialog[open]').count(), 0)
    assert.equal(await page.evaluate(() => window.opener), null)
    assert.ok(page.url().endsWith('/release/' + staged.id))
  }
  await newTab(() => click('Launch agent'))
  await page.getByText('Finished request 1').waitFor()
  await $('[data-thumb]').first().waitFor()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].context.selected, [{ id: staged.id, path: staged.path }])
  assert.equal(calls[0].context.page, 'release')
  assert.match(calls[0].prompt, /update_release/)
  assert.match(calls[0].prompt, /Canva/)
  assert.equal(await $('a.ga-open').count(), 0)
  assert.equal(await $('[data-thumb]').count(), 3)
  await shot('release-agent')
  await page.getByLabel('Message agent').fill('Can we make this title shorter?')
  await click('Send message')
  await page.getByText('Finished request 2').waitFor()
  assert.deepEqual(calls[1].context.selected, calls[0].context.selected)
  await page.close()
  page = gallery
  await gallery.reload()
  await film.waitFor()
  assert.equal(await $('.ga-card .ga-canva a').getAttribute('href'), design)
  await newTab(() => film.click())
  assert.equal(await $('.ga-thumbs .ga-canva a').getAttribute('href'), design)
  assert.equal(calls.length, 2)
  await $('[data-thumb]').nth(1).click()
  await $('[data-thumb][aria-pressed=true]').waitFor()
  await $('[data-title]').first().click()
  await $('.rv-toolbar h2').filter({ hasText: titles[1] }).waitFor()
  await $('[name=description]').fill('Edited by the creator.')
  await store.updateRelease(
    id,
    staged.id,
    { titles: [titles[0], titles[1], 'A fresh idea'] },
    (await store.get(id)).revision
  )
  await click('Save changes')
  await $('[data-dirty]').waitFor({ state: 'detached' })
  assert.equal(await $('[name=titles]').nth(2).inputValue(), 'A fresh idea')
  await $('[name=titles]').nth(2).fill('Another studio title')
  await click('Save changes')
  await $('[data-dirty]').waitFor({ state: 'detached' })
  await click('Manage thumbnails')
  await click('Replace thumbnail 2')
  await shot('release-picker')
  await $('dialog input[type=file]').setInputFiles({
    name: 'tweaked.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect fill="#654321" width="640" height="360"/></svg>'
    )
  })
  await click('Save thumbnails')
  await $('[data-thumb][title*="tweaked"]').waitFor()
  await click('Manage thumbnails')
  await click('Replace thumbnail 3')
  await $('[data-asset]').first().click()
  await click('Save thumbnails')
  await $('dialog[open]').waitFor({ state: 'hidden' })
  await page.reload()
  await $('.ga-workspace').waitFor()
  assert.equal(await $('[name=description]').inputValue(), 'Edited by the creator.')
  assert.equal(await $('[name=titles]').nth(2).inputValue(), 'Another studio title')
  assert.equal(await $('[data-thumb][aria-pressed=true] img').getAttribute('alt'), 'tweaked.svg')
  assert.equal(calls.length, 2)
  await shot('release-1280')
  await page.screenshot({ path: join(out, 'release-full.png'), fullPage: true })
  await $('[name=description]').fill('My unsaved change')
  await store.updateRelease(
    id,
    staged.id,
    { description: 'Another tab' },
    (await store.get(id)).revision
  )
  await click('Save changes')
  await $('.toast').filter({ hasText: 'Copy your edits' }).waitFor()
  assert.equal(await $('[name=description]').inputValue(), 'My unsaved change')
  assert.equal((await store.get(id)).files.find((f) => f.id === staged.id).description, 'Another tab')
  await click('Discard')
  await page.reload()
  await $('.ga-workspace').waitFor()
  const zip = new URL(
    await page.getByRole('link', { name: 'Download ZIP', exact: true }).getAttribute('href'),
    url
  )
  assert.equal(zip.searchParams.getAll('id').length, 6)
  assert.equal((await page.request.get(zip.href)).status(), 200)
  await click('Mark consumed')
  await $('dialog [name=url]').fill('https://example.com/tour')
  await $('dialog button.primary').click()
  await $('[data-usage]').waitFor()
  await page.reload()
  await $('[data-usage]').waitFor()
  await click('Move to staged')
  await $('.ga-card').first().waitFor()
  const release = (await store.get(id)).files.find((f) => f.sourceId)
  assert.equal(release.consumed, false)
  assert.equal(release.title, titles[1])
  assert.equal(release.thumbnailId, release.thumbnailIds[1])
  // The documented recovery for outside edits must not split one package into separate cards.
  await rename(await store.path(id, release.titlesId), join(home, 'saved-titles.txt'))
  await page.reload()
  await $('.ga-open').filter({ hasText: titles[1] }).waitFor()
  assert.equal(await $('.ga-card').count(), 1)
  await click('Add files')
  await $('dialog input[type=file]').setInputFiles(
    join(production, 'Drafts/Video', films[1] + '.' + movieType)
  )
  await click('Add to production')
  await click('Not now')
  assert.equal(await $('.ga-card').count(), 2)
  assert.equal(calls.length, 2)
  const direct = (await store.get(id)).files.find((f) => f.packaged)
  assert.ok(direct)
  await page.goto(route + '/release/' + direct.id)
  await click('Ask agent for details')
  await page.getByText('Finished request 3').waitFor()
  assert.equal(calls[2].context.selected[0].id, direct.id)
  assert.deepEqual(errors, [])
  console.log(
    'PASS 1280×720 grouped reviews, retirement, dedicated release tab, agent launch, Canva, manual thumbnails, packaging and consumption'
  )
} catch (error) {
  if (page) await page.screenshot({ path: join(out, 'gallery-failure.png') })
  throw error
} finally {
  await browser?.close()
  server.close()
  await rm(home, { recursive: true, force: true })
}
