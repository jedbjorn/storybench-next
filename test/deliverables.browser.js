import { launchBrowser, codec, movieType } from './browser-driver.js'
import { fixtureClient } from './test-platform.js'
import { canvaFixture } from './canva-fixture.js'
import { start } from '../lib/server.js'
import { mkdtemp, mkdir, writeFile, rm, rename } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { Readable } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const home = await mkdtemp(join(tmpdir(), 'storybench-gallery-'))
const out = process.env.STORYBENCH_TEST_OUTPUT || 'test-results'
await mkdir(out, { recursive: true })
await fixtureClient(home, 'codex')
const calls = []
const exportReady = Promise.withResolvers()
const design = 'https://www.canva.com/design/StudioTour/edit'
const lightDesign = 'https://www.canva.com/d/Lighting'
const titles = ['Studio tour', 'Inside the studio', 'Making the tour']
const { server, url, store } = await start(join(home, 'Library'), 0, {
  home,
  canvaFetch: canvaFixture().canvaFetch,
  env: { PATH: home, HOME: home },
  listModels: async () => [{ id: 'studio', name: 'Studio', efforts: ['high'], default: true }],
  async runAgent({ prompt, onText, mcp }) {
    const context = JSON.parse(prompt.split('\n').find((line) => line.startsWith('{"projectId"')))
    if (context.page === 'review') return onText('Cut finished')
    calls.push({ prompt, context })
    if (prompt.includes('Generate Publish Info')) {
      const current = await store.get(context.projectId)
      const release = current.files.find((f) => f.id === context.selected[0].id)
      const thumbnailIds = current.files
        .filter((f) => /^cover\d\.svg$/.test(f.name) && f.kind === 'asset')
        .map((f) => f.id)
      let patch
      if (!mcp.env.STORYBENCH_CANVA)
        patch = { titles: ['Light', 'Glow', 'Shine'], description: 'The lighting setup.', thumbnailIds }
      else if (release.thumbnailIds?.length === 3) patch = { canvaUrl: lightDesign }
      else if (!release.canvaUrl)
        patch = { titles, description: 'A look behind the scenes.', canvaUrl: design }
      else {
        // Simulate retrying an incomplete Canva export once the design is linked.
        await exportReady.promise
        patch = { thumbnailIds }
      }
      await store.updateRelease(current.id, release.id, patch, current.revision)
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
  const generate = page.getByRole('button', { name: 'Generate Publish Info', exact: true })
  const canva = async (action) => {
    const response = await page.request.post(url + '/api/canva', {
      headers: { origin: url, 'x-storybench': '1' },
      data: { action }
    })
    assert.ok(response.ok())
    return response.json()
  }
  const connectCanva = async () => {
    const { authorizationUrl } = await canva('connect')
    const state = new URL(authorizationUrl).searchParams.get('state')
    assert.ok((await page.request.get(url + '/oauth/callback?state=' + state + '&code=fake')).ok())
  }
  await connectCanva()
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
  await click('Agent')
  await page.getByLabel('Message agent').fill('Finish the cut')
  await click('Send message')
  await page.getByText('Cut finished').waitFor()
  await $('[data-chat=stop]').waitFor({ state: 'hidden' })
  await click('Close chat')
  await $('.rv-toolbar [data-do=release]').click()
  await page.getByText('Launch agent for thumbnails and details?').waitFor()
  await $('dialog [data-publish-hint]').filter({ hasText: /Canva/ }).waitFor()
  assert.equal(await $('.ga-viewer').count(), 0)
  assert.equal(calls.length, 0)
  const staged = (await store.get(id)).files.find((f) => f.sourceId)
  assert.equal(staged.description, undefined)
  await shot('release-offer')
  async function expectRelease() {
    await $('.ga-workspace').waitFor()
    assert.equal(await $('.ga-viewer,dialog[open]').count(), 0)
    assert.equal(page.context().pages().length, 1)
    assert.ok(page.url().endsWith('/release/' + staged.id))
  }
  await click('Launch agent')
  await expectRelease()
  await page.getByText('Finished request 1').waitFor()
  await $('.ga-thumbs .ga-canva a').waitFor()
  assert.equal(await $('[data-thumb]').count(), 0)
  await $('.ga-workspace [data-publish-hint]').filter({ hasText: /Canva/ }).waitFor()
  assert.equal(calls.length, 1)
  assert.equal(await page.getByText('Cut finished').count(), 0)
  await click('Chat history')
  assert.equal(await $('[data-chat=resume]').count(), 2)
  await $('[data-chat=resume]').filter({ hasText: 'Finish the cut' }).waitFor()
  await click('Chat history')
  assert.deepEqual(calls[0].context.selected, [
    { id: staged.id, path: staged.path, format: staged.format ?? 'unclassified', releaseState: 'staged' }
  ])
  assert.equal(calls[0].context.page, 'release')
  assert.match(calls[0].prompt, /update_release/)
  assert.match(calls[0].prompt, /canvaUrl/)
  assert.equal(await $('a.ga-open').count(), 0)
  await generate.click()
  await $('[data-launch-publishing]:disabled')
    .filter({ hasText: /Generating/ })
    .waitFor()
  await shot('release-generating')
  exportReady.resolve()
  await page.getByText('Finished request 2').waitFor()
  await $('[data-thumb]').first().waitFor()
  assert.deepEqual(calls[1].context.selected, calls[0].context.selected)
  assert.match(calls[1].prompt, /canvaUrl/)
  assert.match(calls[1].prompt, /thumbnailIds/)
  assert.equal(await $('[data-thumb]').count(), 3)
  await $('[data-thumb] img').evaluateAll((images) => Promise.all(images.map((img) => img.decode())))
  assert.equal(await $('.ga-thumbs .ga-canva a').getAttribute('href'), design)
  assert.equal(await $('.ga-thumbs .ga-canva a').getAttribute('target'), '_blank')
  assert(await generate.isDisabled())
  assert.equal(await $('[name=description]').inputValue(), 'A look behind the scenes.')
  await shot('release-agent')
  await page.getByLabel('Message agent').fill('Can we make this title shorter?')
  await click('Send message')
  await page.getByText('Finished request 3').waitFor()
  assert.deepEqual(calls[2].context.selected, calls[0].context.selected)
  await click('Agent')
  await page.goBack()
  await film.waitFor()
  assert(page.url().endsWith('/release'))
  assert.equal(await $('.ga-card .ga-canva a').getAttribute('href'), design)
  assert.equal(await $('.ga-card .ga-canva a').getAttribute('target'), '_blank')
  await search.fill(titles[0])
  await film.click()
  await expectRelease()
  await page.goBack()
  await film.waitFor()
  assert.equal(await search.inputValue(), titles[0])
  assert(await film.evaluate((link) => document.activeElement === link))
  await film.click()
  await expectRelease()
  assert.equal(await $('.ga-thumbs .ga-canva a').getAttribute('href'), design)
  assert.equal(calls.length, 3)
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
  assert.equal(calls.length, 3)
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
  assert.match(await $('.ga-blocked').innerText(), /active drafts/)
  assert.equal(await $('dialog [name=cleanup]').count(), 0)
  await $('dialog button.primary').click()
  await $('[data-usage]').waitFor()
  await page.reload()
  await $('[data-usage]').waitFor()
  assert.equal(await $('[data-launch-publishing]').count(), 0)
  await click('Move to staged')
  await $('.ga-card').first().waitFor()
  const release = (await store.get(id)).files.find((f) => f.sourceId)
  assert.equal(release.consumed, false)
  assert.equal(release.title, titles[1])
  assert.equal(release.thumbnailId, release.thumbnailIds[1])
  await click('Retire release')
  await $('.ga-status a[href$="/retired"]').filter({ hasText: '1' }).click()
  await $('.ga-card .ga-open').click()
  await page.reload()
  await $('.ga-workspace').waitFor()
  assert.equal(await $('[data-launch-publishing]').count(), 0)
  await click('Restore to staged')
  await $('.ga-card').first().waitFor()
  assert.equal(
    (await store.get(id)).files.find((f) => f.id === staged.id).thumbnailId,
    release.thumbnailId
  )
  // Once all the other drafts are retired the cleanup plan can be reviewed.
  for (const draft of (await store.get(id)).files.filter(
    (f) => f.kind === 'draft' && f.id !== staged.sourceId
  ))
    await store.deliverable(id, draft.id, { retired: true })
  const unused = []
  for (const kind of ['asset', 'work']) {
    const name = kind + '-unused.txt'
    unused.push(await store.addFile(id, { kind, name }, Readable.from('Test')))
  }
  await click('Mark consumed')
  const remove = page.getByLabel('Remove these unused files after 3 days')
  assert(await remove.isChecked())
  assert.match(await $('#cleanup-warning').innerText(), /permanently delete.*72 hours/)
  assert.deepEqual(
    (await $('.ga-cleanup li span').allTextContents()).sort(),
    unused.map((f) => f.path).sort()
  )
  assert.match(await $('.ga-cleanup b').innerText(), /2 files · 8 B/)
  assert(await $('dialog').evaluate((el) => el.scrollHeight <= el.clientHeight))
  await shot('release-cleanup')
  const submitUsage = async () => {
    await $('dialog button.primary').click()
    await $('dialog[open]').waitFor({ state: 'hidden' })
  }
  const currentRelease = async () => (await store.get(id)).files.find((f) => f.id === staged.id)
  await remove.uncheck()
  assert.match(await $('#cleanup-warning').innerText(), /No cleanup/)
  await submitUsage()
  assert.equal((await currentRelease()).assetCleanup, undefined)
  await page.goto(route + '/release/' + staged.id)
  await $('[data-usage]').click()
  assert.equal(await $('dialog [name=cleanup]').count(), 0)
  await click('Cancel')
  await click('Move to staged')
  await $('.ga-card').first().waitFor()
  await page.goto(route + '/release/' + staged.id)
  await click('Mark consumed')
  await $('dialog [name=consumedAt]').fill('2020-01-08')
  await submitUsage()
  const deadline = (await currentRelease()).assetCleanup.dueAt
  assert.equal(await $('.ga-pending time').getAttribute('datetime'), deadline)
  await shot('release-cleanup-pending')
  await click('Edit usage')
  const keep = page.getByLabel('Keep scheduled cleanup')
  assert(await keep.isChecked())
  await $('dialog [name=url]').fill('https://example.com/new')
  await submitUsage()
  assert.equal((await currentRelease()).assetCleanup.dueAt, deadline)
  await $('[data-back]').click()
  assert.equal(await $('.ga-card .ga-pending time').getAttribute('datetime'), deadline)
  await $('.ga-card .ga-pending').click()
  await keep.uncheck()
  await submitUsage()
  assert.equal((await currentRelease()).assetCleanup, undefined)
  assert.equal(await $('.ga-pending').count(), 0)
  const switchStatus = async (label) => {
    await $('.ga-card').waitFor({ state: 'detached' })
    await $('.ga-status a').filter({ hasText: label }).click()
    await $('.ga-card').waitFor()
  }
  await click('Move to staged')
  await switchStatus('Staged')
  await click('Mark consumed')
  await submitUsage()
  await switchStatus('Consumed')
  await $('.ga-pending').waitFor()
  await click('Move to staged')
  await switchStatus('Staged')
  assert.equal((await currentRelease()).assetCleanup, undefined)
  // The documented recovery for outside edits must not split one package into separate cards.
  await rename(await store.path(id, release.titlesId), join(home, 'saved-titles.txt'))
  await page.reload()
  await $('.ga-open').filter({ hasText: titles[1] }).waitFor()
  assert.equal(await $('.ga-card').count(), 1)
  assert.equal((await canva('disconnect')).connected, false)
  await click('Add files')
  await $('dialog input[type=file]').setInputFiles(
    join(production, 'Drafts/Video', films[1] + '.' + movieType)
  )
  await click('Add to production')
  await $('dialog [data-publish-hint]')
    .filter({ hasText: /native/i })
    .waitFor()
  await click('Not now')
  assert.equal(await $('.ga-card').count(), 2)
  assert.equal(calls.length, 3)
  const direct = (await store.get(id)).files.find((f) => f.packaged)
  assert.ok(direct)
  await page.goto(route + '/release/' + direct.id)
  await $('.ga-workspace [data-publish-hint]')
    .filter({ hasText: /native/i })
    .waitFor()
  await shot('release-generate-native')
  await page.setViewportSize({ width: 375, height: 720 })
  await page.screenshot({ path: join(out, 'release-generate-mobile.png'), fullPage: true })
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.setViewportSize({ width: 1280, height: 720 })
  await $('[name=description]').fill('Unfinished')
  assert(await generate.isDisabled())
  await click('Discard')
  await generate.click()
  await page.getByText('Finished request 4').waitFor()
  assert.deepEqual(
    calls[3].context.selected.map((f) => f.id),
    [direct.id]
  )
  assert.match(calls[3].prompt, /native thumbnail\.py/)
  assert.doesNotMatch(calls[3].prompt, /export-design|save-page/)
  await $('[data-thumb]').first().waitFor()
  assert.equal(await $('[data-thumb]').count(), 3)
  assert.equal(await $('.ga-canva a').count(), 0)
  assert.equal(await $('[name=description]').inputValue(), 'The lighting setup.')
  assert.deepEqual(await $('[name=titles]').evaluateAll((fields) => fields.map((f) => f.value)), [
    'Light',
    'Glow',
    'Shine'
  ])
  // Connecting later should add the editable design without replacing any chosen image.
  assert(await generate.isDisabled())
  await $('[data-thumb]').nth(1).click()
  await $('[data-thumb][aria-pressed=true]').waitFor()
  const readDirect = async () => (await store.get(id)).files.find((f) => f.id === direct.id)
  const before = await readDirect()
  await connectCanva()
  await page.reload()
  await $('.ga-workspace [data-publish-hint]')
    .filter({ hasText: /editable Canva design/ })
    .waitFor()
  await shot('release-generate-link')
  await generate.click()
  await page.getByText('Finished request 5').waitFor()
  await $('.ga-thumbs .ga-canva a').waitFor()
  assert.equal(await $('.ga-thumbs .ga-canva a').getAttribute('href'), lightDesign)
  assert.match(calls[4].prompt, /only the Canva edit link is missing/i)
  assert.equal(calls[4].context.selected[0].id, direct.id)
  assert(await generate.isDisabled())
  const after = await readDirect()
  for (const field of ['title', 'titles', 'description', 'thumbnailIds', 'thumbnailId'])
    assert.deepEqual(after[field], before[field])
  assert.deepEqual(errors, [])
  console.log(
    'PASS grouped reviews, retirement, same-tab releases, native and Canva publish info, manual thumbnails, packaging, consumption and scheduled cleanup'
  )
} catch (error) {
  if (page) await page.screenshot({ path: join(out, 'gallery-failure.png') })
  throw error
} finally {
  exportReady.resolve()
  await browser?.close()
  server.close()
  await rm(home, { recursive: true, force: true })
}
