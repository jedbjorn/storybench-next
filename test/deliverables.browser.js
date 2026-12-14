import { launchBrowser, codec, movieType } from './browser-driver.js'
import { start } from '../lib/server.js'
import { mkdtemp, mkdir, writeFile, rm, rename } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const home = await mkdtemp(join(tmpdir(), 'storybench-gallery-'))
const out = process.env.STORYBENCH_TEST_OUTPUT || 'test-results'
await mkdir(out, { recursive: true })
const { server, url, store } = await start(join(home, 'Library'), 0, { home, env: { PATH: home } })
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
  const titles = ['Studio tour', 'Inside the studio', 'Making the tour']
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
      tags: [i ? 'Clips' : 'Launch'],
      ...(!i && {
        titles,
        description: 'A look behind the scenes.',
        thumbnailIds: files.filter((f) => f.kind === 'asset').map((f) => f.id)
      })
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
  await $('dialog [type=submit],dialog button.primary').first().click()
  await $('dialog[open]').waitFor({ state: 'hidden' })
  await page.keyboard.press('Escape')
  await film.waitFor()
  await page.goto(route + '/release')
  await film.click()
  await $('.ga-copy').waitFor()
  assert.equal(await $('[data-thumb]').count(), 3)
  await $('[data-thumb]').nth(1).click()
  await $('[data-thumb][aria-pressed=true]').waitFor()
  await $('[data-title]').first().click()
  await $('.rv-toolbar h2').filter({ hasText: titles[1] }).waitFor()
  await shot('release-1280')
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
  assert.deepEqual(errors, [])
  console.log(
    'PASS 1280×720 grouped reviews, feedback, retirement, restore, packaging, choices and consumption'
  )
} catch (error) {
  if (page) await page.screenshot({ path: join(out, 'gallery-failure.png') })
  throw error
} finally {
  await browser?.close()
  server.close()
  await rm(home, { recursive: true, force: true })
}
