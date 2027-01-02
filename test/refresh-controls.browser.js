import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { nativeFixture } from './page-changes/fixture.js'

const timeout = 15_000
const svg = (width) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="64"><rect width="100%" height="100%"/></svg>`
const button = (page, name) => page.getByRole('button', { name, exact: true })
const wake = (page) => page.evaluate(() => window.dispatchEvent(new Event('online')))

async function setup(t) {
  const { api, root, origin, browserFor, trial } = await nativeFixture(t, timeout)
  const p = await api('create', {
    name: 'Field reports',
    projectOnly: true,
    brief: 'Open with a field recording.',
    initial: { name: 'First report', mode: 'video', template: 'blank' }
  })
  const folder = join(root, p.folder)
  const read = async () => (await api('state?project=' + p.id)).projects.find((item) => item.id === p.id)
  const update = async (patch) => api('update/' + p.id, { revision: (await read()).revision, patch })
  async function open(path, project = p) {
    const page = await (await browserFor()).newPage({ viewport: { width: 1400, height: 900 } })
    page.setDefaultTimeout(timeout)
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    const reads = []
    page.on('request', (req) => {
      const url = new URL(req.url())
      if (url.pathname === '/api/state') reads.push(url.searchParams.get('project'))
    })
    await page.goto(origin + '/#p/' + project.id + '/' + path)
    await page.locator('#view').waitFor({ state: 'attached' })
    const doc = await page.evaluateHandle(() => document)
    t.after(() => assert.deepEqual(errors, []))
    const unchanged = async () => {
      assert.ok(await doc.evaluate((old) => old === document))
      assert.equal(await page.locator('#alert [data-do=refresh]').count(), 0)
    }
    return { page, reads, unchanged }
  }
  return { api, p, root, trial, folder, read, update, open }
}

// Wait until the one reader has consumed an event and started another poll.
// An interrupted read or a delayed state install must not make a test pass early.
async function observe(page, change, matches) {
  const event = page.waitForResponse(async (response) => {
    const url = new URL(response.url())
    if (url.pathname !== '/api/changes' || !url.searchParams.has('since')) return false
    return (await response.json()).changes.some(matches)
  })
  const result = await change()
  await wake(page)
  const { cursor } = await (await event).json()
  const next = page.waitForRequest((request) => {
    const url = new URL(request.url())
    return url.pathname === '/api/changes' && Number(url.searchParams.get('since')) >= cursor
  })
  await wake(page)
  await next
  return result
}

function movie(path, width = 160) {
  execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-nostdin',
      '-f',
      'lavfi',
      '-i',
      'color=blue:s=' + width + 'x90:r=5:d=45',
      '-c:v',
      'libvpx',
      '-threads',
      '1',
      '-speed',
      '8',
      path
    ],
    { timeout }
  )
}

for (const [action, field] of [
  ['archive', 'archived'],
  ['retire-production', 'retired']
]) {
  test('Review marks the same production ' + field + ' after an unrelated notes update', async (t) => {
    const { p, open, read, update } = await setup(t)
    const { page, reads, unchanged } = await open('review')
    const gallery = await page.locator('.ga-bar').elementHandle()
    const brief = 'Keep the quieter take.'
    await observe(
      page,
      () => update({ brief }),
      (row) => row.id === p.id && !row.pages.includes('review')
    )
    assert.deepEqual(reads, [p.id])
    assert.ok(await gallery.evaluate((el) => el.isConnected))
    await page.locator('.production-menu summary').click()
    await page.locator('[data-do=' + action + ']').click()
    assert.equal(!!(await read())[field], false)
    await page.locator('#action .primary').click()
    await page.waitForFunction(
      (id) =>
        location.hash === '#p/' + id || document.querySelector('#modal .dialog-error:not([hidden])'),
      p.productionId
    )
    assert.equal(new URL(page.url()).hash, '#p/' + p.productionId)
    const saved = await read()
    assert.equal(saved[field], true)
    assert.equal(saved.brief, brief)
    await unchanged()
  })
}

test('A concurrent file addition prevents retiring the previously displayed production', async (t) => {
  const { p, folder, open, read } = await setup(t)
  const { page, unchanged } = await open('review')
  await page.locator('.production-menu summary').click()
  await page.locator('[data-do=retire-production]').click()
  await observe(
    page,
    () => writeFile(join(folder, 'Assets', 'new.txt'), 'Keep this file'),
    (row) => row.id === p.id && row.pages.includes('assets')
  )
  let attempts = 0
  page.on('request', (req) => {
    if (new URL(req.url()).pathname === '/api/retire-production/' + p.id) attempts++
  })
  await page.locator('#action .primary').click()
  await page.locator('#modal .dialog-error').waitFor()
  assert.equal(attempts, 1)
  const current = await read()
  assert.ok(!current.retired)
  assert.ok(current.files.some((f) => f.name === 'new.txt'))
  await unchanged()
})

async function videoRelease(t) {
  const fixture = await setup(t)
  const { p, folder, read, api, open } = fixture
  const dir = join(folder, 'Drafts', 'Video')
  await mkdir(dir, { recursive: true })
  movie(join(dir, 'Report.webm'))
  for (const width of [24, 48, 72]) await writeFile(join(folder, 'Assets', width + '.svg'), svg(width))
  let project = await read()
  const draft = project.files.find((f) => f.kind === 'draft')
  await api('release/' + p.id, { fileId: draft.id, revision: project.revision })
  project = await read()
  const release = project.files.find((f) => f.sourceId === draft.id)
  const asset = (name) => project.files.find((f) => f.kind === 'asset' && f.name === name).id
  const ids = [asset('24.svg'), asset('48.svg')]
  await api('deliverable/' + p.id, {
    fileId: release.id,
    revision: project.revision,
    patch: { thumbnailIds: ids, thumbnailId: ids[0] }
  })
  const tab = await open('release/' + release.id)
  await tab.page.locator('[data-manage-thumbs]').waitFor()
  const saved = async () => (await read()).files.find((f) => f.id === release.id)
  return { ...fixture, ...tab, saved, asset }
}

test('Release selects and uploads thumbnails after disjoint edits without duplicating files', async (t) => {
  const { page, p, read, update, saved, unchanged } = await videoRelease(t)
  const remote = (brief) =>
    observe(
      page,
      () => update({ brief }),
      (row) => row.id === p.id && !row.pages.includes('release')
    )
  await remote('The creator selected a title.')
  const second = page.locator('[data-thumb]').nth(1)
  await second.click()
  await page.locator('[data-thumb][aria-pressed=true]').nth(0).waitFor()
  await page.waitForFunction(() => document.querySelectorAll('[data-thumb]')[1]?.ariaPressed === 'true')
  let current = await saved()
  assert.equal(current.thumbnailId, current.thumbnailIds[1])
  await button(page, 'Manage thumbnails').click()
  await page.locator('#action input[type=file]').setInputFiles({
    name: 'Upload.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from(svg(96))
  })
  await button(page, 'Choose thumbnail 3').click()
  const brief = 'An independent edit during the upload.'
  await remote(brief)
  await button(page, 'Save thumbnails').click()
  await page.locator('#modal').waitFor({ state: 'hidden' })
  await page.locator('[data-thumb]').nth(2).waitFor()
  current = await saved()
  assert.equal(current.thumbnailId, current.thumbnailIds[2])
  const latest = await read()
  assert.equal(latest.brief, brief)
  assert.equal(latest.files.filter((f) => f.kind === 'asset' && f.name === 'Upload.svg').length, 1)
  await unchanged()
})

test('Release refuses to apply a thumbnail when its source changed while selected', async (t) => {
  const { page, p, folder, asset, saved, unchanged } = await videoRelease(t)
  const before = await saved()
  await button(page, 'Manage thumbnails').click()
  await page.locator('[data-asset="' + asset('72.svg') + '"]').click()
  await observe(
    page,
    () => writeFile(join(folder, 'Assets', '72.svg'), svg(96)),
    (row) => row.id === p.id && row.pages.includes('assets')
  )
  let attempts = 0
  page.on('request', (req) => {
    if (new URL(req.url()).pathname === '/api/deliverable/' + p.id) attempts++
  })
  await button(page, 'Save thumbnails').click()
  await page.locator('#modal .dialog-error').waitFor()
  assert.equal(attempts, 1)
  assert.deepEqual(await saved(), before)
  assert.equal(await page.locator('[data-select]').count(), 3)
  await unchanged()
})

test('An open asset preview follows same-size image and text replacements and closes on removal', async (t) => {
  const { p, open, folder } = await setup(t)
  const picture = join(folder, 'Assets', 'Photo.svg')
  const note = join(folder, 'Assets', 'Notes.txt')
  await writeFile(picture, svg(32))
  await writeFile(note, 'Original')
  const { page, unchanged } = await open('assets')
  const assets = (row) => row.id === p.id && row.pages.includes('assets')
  const modal = page.locator('#modal')
  await button(page, 'Preview Photo.svg').click()
  const width = (n) =>
    page.waitForFunction((wanted) => document.querySelector('#modal img')?.naturalWidth === wanted, n)
  await width(32)
  const first = await modal.locator('img').elementHandle()
  await observe(page, () => writeFile(note, 'Revision'), assets)
  assert.ok(await first.evaluate((image) => image.isConnected))
  await observe(page, () => writeFile(picture, svg(64)), assets)
  await width(64)
  await observe(page, () => unlink(picture), assets)
  await modal.waitFor({ state: 'hidden' })
  assert.equal(await button(page, 'Preview Photo.svg').count(), 0)
  await button(page, 'Preview Notes.txt').click()
  await modal.getByText('Revision', { exact: true }).waitFor()
  await observe(page, () => writeFile(note, 'New text'), assets)
  await modal.getByText('New text', { exact: true }).waitFor()
  await observe(page, () => unlink(note), assets)
  await modal.waitFor({ state: 'hidden' })
  assert.equal(await button(page, 'Preview Notes.txt').count(), 0)
  await unchanged()
})

test('An HTML preview follows changes to bundled resources and its entry', async (t) => {
  const { p, open, folder } = await setup(t)
  const bundle = join(folder, 'Assets', 'Demo')
  await mkdir(bundle)
  const entry = join(bundle, 'index.html')
  const script = join(bundle, 'panel.js')
  await writeFile(entry, '<body><script src="panel.js"></script>')
  await writeFile(script, 'document.body.textContent = "First"')
  const { page, unchanged } = await open('assets')
  const assets = (row) => row.id === p.id && row.pages.includes('assets')
  const modal = page.locator('#modal')
  const preview = modal.frameLocator('iframe')
  await button(page, 'Preview Demo / index.html').click()
  await preview.getByText('First').waitFor()
  await observe(page, () => writeFile(script, 'document.body.textContent = "Other"'), assets)
  await preview.getByText('Other').waitFor()
  await observe(page, () => writeFile(entry, '<body>Updated entry</body>'), assets)
  await preview.getByText('Updated entry').waitFor()
  await observe(page, () => unlink(entry), assets)
  await modal.waitFor({ state: 'hidden' })
  await unchanged()
})

test('A playing asset defers replacement until pause without repeatedly reading project state', async (t) => {
  const { p, open, trial, folder } = await setup(t)
  const clip = join(folder, 'Assets', 'Interview.webm')
  const replacement = join(trial, 'replacement.webm')
  movie(clip)
  movie(replacement, 240)
  const { page, reads, unchanged } = await open('assets')
  await button(page, 'Preview Interview.webm').click()
  const video = await page.locator('#modal video').elementHandle()
  await video.evaluate(async (el) => {
    el.muted = true
    await el.play()
  })
  await page.waitForFunction((el) => !el.paused && el.videoWidth === 160, video)
  const before = reads.length
  await observe(
    page,
    () => rename(replacement, clip),
    (row) => row.id === p.id && row.pages.includes('assets')
  )
  await Promise.all([page.waitForResponse('**/api/changes?**'), wake(page)])
  assert.equal(reads.length, before + 1)
  assert.ok(await video.evaluate((el) => el.isConnected && !el.paused))
  await video.evaluate((el) => el.pause())
  await page.waitForFunction(() => document.querySelector('#modal video')?.videoWidth === 240)
  await unchanged()
})

test('Review keeps gallery search and focus while the sidebar follows sibling changes', async (t) => {
  const { p, folder, open, api } = await setup(t)
  const dir = join(folder, 'Drafts', 'Video')
  await mkdir(dir, { recursive: true })
  movie(join(dir, 'Review.webm'))
  const { page, reads, unchanged } = await open('review')
  const search = page.getByLabel('Find files')
  await search.fill('Review')
  const input = await search.elementHandle()
  const navigation = (row) => row.id === p.productionId && row.pages.includes('navigation')
  const sibling = await observe(
    page,
    () => api('output/' + p.productionId, { name: 'Trailer', mode: 'slides' }),
    navigation
  )
  const link = page.locator('.rail a[data-key="' + sibling.id + '"]')
  await link.getByText('Trailer', { exact: true }).waitFor()
  const renamed = await observe(
    page,
    () =>
      api('update/' + sibling.id, {
        revision: sibling.revision,
        patch: { name: 'Credits' }
      }),
    navigation
  )
  await link.getByText('Credits', { exact: true }).waitFor()
  await observe(
    page,
    () => api('retire-production/' + sibling.id, { revision: renamed.revision, retired: true }),
    navigation
  )
  assert.equal(await link.count(), 0)
  assert.deepEqual(reads, [p.id, '', '', ''])
  assert.ok(await input.evaluate((el) => el === document.activeElement && el.value === 'Review'))
  await unchanged()
})

for (const archived of [false, true]) {
  test(
    'A duplicated production tracks its ' +
      (archived ? 'archived' : 'active') +
      ' source without replacing the gallery',
    async (t) => {
      const { p, root, open, api, update } = await setup(t)
      const copy = await api('output/' + p.productionId, {
        name: 'Another report',
        mode: p.mode,
        sourceId: p.id
      })
      const original = archived ? await update({ archived: true }) : p
      const dir = join(root, copy.folder, 'Drafts', 'Video')
      await mkdir(dir, { recursive: true })
      movie(join(dir, 'Review.webm'))
      const { page, reads, unchanged } = await open('review', copy)
      const search = page.getByLabel('Find files')
      await search.fill('Review')
      const input = await search.elementHandle()
      const gallery = await page.locator('.ga-card').elementHandle()
      const source = page.locator('.production-type a')
      const sourceRow = (row) => row.id === p.id && row.parentId === p.productionId
      assert.match(await source.innerText(), /From First report/)
      const renamed = await observe(
        page,
        () =>
          api('update/' + p.id, {
            revision: original.revision,
            patch: { name: 'Earlier report' }
          }),
        sourceRow
      )
      assert.match(await source.innerText(), /From Earlier report/)
      await observe(
        page,
        () => api('retire-production/' + p.id, { revision: renamed.revision, retired: true }),
        sourceRow
      )
      assert.equal(await source.count(), 0)
      assert.deepEqual(reads, [copy.id, '', ''])
      assert.ok(await input.evaluate((el) => el === document.activeElement && el.value === 'Review'))
      assert.ok(await gallery.evaluate((el) => el.isConnected))
      await unchanged()
    }
  )
}

test('Story replaces sibling artwork without reading the active production or remounting its editor', async (t) => {
  const { p, root, open, api } = await setup(t)
  const sibling = await api('output/' + p.productionId, { name: 'Companion', mode: 'slides' })
  const dir = join(root, sibling.folder, 'Drafts', 'Slides')
  await mkdir(dir, { recursive: true })
  const cover = join(dir, 'Cover.svg')
  await writeFile(cover, svg(36))
  const { page, reads, unchanged } = await open('story')
  const selector = '.story-tiles a[data-key="' + sibling.id + '"] img'
  const width = (n) =>
    page.waitForFunction(({ selector, n }) => document.querySelector(selector)?.naturalWidth === n, {
      selector,
      n
    })
  await width(36)
  const brief = await page.locator('.story-project .prose').elementHandle()
  await observe(
    page,
    () => writeFile(cover, svg(72)),
    (row) => row.id === p.productionId && row.pages.includes('picker')
  )
  await width(72)
  assert.ok(await brief.evaluate((el) => el.isConnected))
  assert.deepEqual(reads, [p.id, ''])
  await unchanged()
})
