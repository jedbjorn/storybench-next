// Run from the checkout with Node 24+, npm dependencies and Chromium installed:
//   cargo build --offline --locked --bin storybench
//   node --test test/page-changes.browser.js
//   STORYBENCH_BROWSER_FEATURES_ONLY=1 npm run test:browser
// STORYBENCH_BIN selects a different native build. CHROMIUM selects the browser.
// HEADED=1 selects headed Chromium (use xvfb-run -a on a headless Linux host).
import assert from 'node:assert/strict'
import { rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { nativeFixture } from './page-changes/fixture.js'
import { nativeTabs } from './page-changes/native-tabs.js'

const wait = 20_000
const viewport = { width: 1440, height: 900 }

async function fixture(t) {
  const { trial, root, origin, api, browserFor } = await nativeFixture(t, wait)
  const create = (name, initial) =>
    api(
      'create',
      initial
        ? { name, projectOnly: true, initial: { name: initial, mode: 'video', template: 'blank' } }
        : { name, mode: 'video', template: 'blank' }
    )
  const state = (id = '') => api('state?project=' + id)
  const changes = (since) => api(since === undefined ? 'changes' : 'changes?since=' + since)
  const asset = (p, name) => join(root, p.folder, 'Assets', name)
  const readUntil = async (cursor, p, view) => {
    const deadline = Date.now() + wait
    do {
      const feed = checkFeed(await changes(cursor))
      if (hasChange(feed, p, view)) return feed
      await delay(100)
    } while (Date.now() < deadline)
    assert.fail(`No ${view} event for ${p.name} from cursor ${cursor}`)
  }
  async function contextFor() {
    const browser = await browserFor()
    const context = await browser.newContext({ viewport, serviceWorkers: 'block' })
    await context.route('**/*', (intercept) =>
      new URL(intercept.request().url()).origin === origin ? intercept.continue() : intercept.abort()
    )
    return context
  }
  async function tab(context, path, traffic = []) {
    const page = await context.newPage()
    page.setDefaultTimeout(wait)
    page.on('request', (request) => traffic.push(new URL(request.url())))
    if (path) {
      await page.bringToFront()
      assert.equal((await page.goto(origin + path)).status(), 200)
    }
    return page
  }
  return { trial, root, origin, create, state, changes, asset, readUntil, contextFor, tab, browserFor }
}

const route = (p, path = 'assets') => `/#p/${p.id}/${path}`
const heading = (page, name) => page.getByRole('heading', { name, exact: true, level: 1 })
const librarySearch = (page) => page.getByRole('searchbox', { name: /^Search projects/ })
const fileSearch = (page) => page.getByRole('searchbox', { name: 'Find files', exact: true })
const fileCard = (page, name) => page.locator(`[data-path="Assets/${name}" i]`)
const pathname = (url) => new URL(url).pathname
const isChange = (url) => pathname(url) === '/api/changes'
const since = (url) => new URL(url).searchParams.get('since')
const isCursor = (cursor) => Number.isSafeInteger(cursor) && cursor >= 0
const hasChange = (feed, p, view) =>
  feed.changes.some((row) => row.id === p.id && row.pages.includes(view))

function checkFeed(feed) {
  assert.ok(isCursor(feed.cursor), 'changes must return an integer cursor')
  assert.equal(typeof feed.reset, 'boolean')
  assert.ok(Array.isArray(feed.changes), 'changes must return an array of page events')
  for (const row of feed.changes) {
    assert.equal(typeof row.id, 'string')
    assert.equal(typeof row.parentId, 'string')
    assert.ok(isCursor(row.revision))
    assert.equal(typeof row.removed, 'boolean')
    assert.ok(Array.isArray(row.pages) && row.pages.every((page) => typeof page === 'string'))
  }
  return feed
}

async function cursorPoll(page, accepts = () => true) {
  let feed
  await page.waitForResponse(async (response) => {
    if (!isChange(response.url()) || since(response.url()) === null) return false
    assert.ok(response.ok(), `Browser changes poll returned HTTP ${response.status()}`)
    const body = await response.json().catch(() => null)
    if (!body) return false
    checkFeed(body)
    if (!accepts(body, Number(since(response.url())))) return false
    feed = body
    return true
  })
  return feed
}

async function noBanner(...pages) {
  for (const page of pages) {
    assert.equal(await page.locator('#alert [data-do=refresh]').count(), 0)
    assert.equal(
      await page
        .getByRole('button', { name: /(?:library changed|agent made changes).*refresh/i })
        .count(),
      0
    )
  }
}

async function markDocument(page) {
  await page.evaluate(() => {
    window.sbPageChangesOriginal = document
  })
}

async function sameDocument(page) {
  assert.ok(
    await page.evaluate(() => window.sbPageChangesOriginal === document),
    'browser reloaded the document'
  )
}

function stateRequests(traffic) {
  return traffic.filter((url) => url.pathname === '/api/state')
}

async function holdResponse(t, page, matches, beforeFetch = () => {}) {
  const captured = Promise.withResolvers()
  const release = Promise.withResolvers()
  const delivered = Promise.withResolvers()
  t.after(() => release.resolve())
  await page.route(
    matches,
    async (intercept) => {
      try {
        await beforeFetch()
        const response = await intercept.fetch({ timeout: wait })
        assert.ok(response.ok(), `Held request returned ${response.status()}`)
        captured.resolve(await response.json())
        await release.promise
        await intercept.fulfill({ response })
        delivered.resolve()
      } catch (error) {
        captured.reject(error)
        delivered.resolve(error)
      }
    },
    { times: 1 }
  )
  const deadline = setTimeout(
    () => captured.reject(Error('Browser did not request the response to hold')),
    wait
  )
  t.after(() => clearTimeout(deadline))
  return {
    body: captured.promise.finally(() => clearTimeout(deadline)),
    async release({ allowAbort = false } = {}) {
      release.resolve()
      const error = await delivered.promise
      if (error && !(allowAbort && /aborted|interception|canceled/i.test(error.message))) throw error
    }
  }
}

test(
  'native launch and browser exercise the actual library and asset routes',
  { timeout: 45_000 },
  async (t) => {
    const { create, asset, contextFor, tab } = await fixture(t)
    const p = await create('Native browser seed')
    await writeFile(asset(p, 'native seed.txt'), 'Disposable browser fixture')
    const context = await contextFor()
    const page = await tab(context, route(p))
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    await fileCard(page, 'native seed.txt').waitFor()
    await page.getByRole('button', { name: 'Preview native seed.txt', exact: true }).click()
    await page.getByText('Disposable browser fixture', { exact: true }).waitFor()
    assert.deepEqual(errors, [])
  }
)

test(
  'native feed baselines, reports the affected project and pages, and resets stale cursors',
  { timeout: 45_000 },
  async (t) => {
    const { origin, create, state, changes, asset, readUntil } = await fixture(t)
    const p = await create('Cursor contract owner', 'Cursor contract production')
    const baseline = checkFeed(await changes())
    assert.deepEqual(baseline.changes, [])
    assert.equal(baseline.reset, false)
    const snapshot = await state(p.id)
    assert.ok(isCursor(snapshot.cursor), 'scoped state must carry its snapshot cursor')
    assert.deepEqual(checkFeed(await changes(snapshot.cursor)).changes, [])
    const path = asset(p, 'cursor contract.txt')
    await writeFile(path, 'Watch added file')
    const added = await readUntil(snapshot.cursor, p, 'assets')
    assert.equal(added.reset, false)
    assert.ok(added.cursor > snapshot.cursor)
    const row = added.changes.find((row) => row.id === p.id && row.pages.includes('assets'))
    assert.equal(row.parentId, p.productionId)
    assert.equal(row.removed, false)
    assert.ok(row.pages.includes('home'))
    assert.ok(!row.pages.includes('brief'), 'an unattached asset does not affect the project brief')
    await writeFile(path, 'In-place edit with a different size')
    const edited = await readUntil(added.cursor, p, 'assets')
    await rm(path)
    const removed = await readUntil(edited.cursor, p, 'assets')
    assert.deepEqual(checkFeed(await changes(removed.cursor)).changes, [])
    const reset = checkFeed(await changes(Number.MAX_SAFE_INTEGER))
    assert.equal(reset.reset, true)
    assert.equal(reset.cursor, removed.cursor)
    const malformed = await fetch(origin + '/api/changes?since=invalid', {
      signal: AbortSignal.timeout(wait)
    })
    assert.equal(malformed.status, 400)
  }
)

test(
  'external changes refresh assets, project cards and live search while tabs retain their work',
  { timeout: 95_000 },
  async (t) => {
    const { create, state, asset, contextFor, tab } = await fixture(t)
    const a = await create('Catalogue shore project')
    const b = await create('Independent inland project')
    await writeFile(asset(a, 'catalogue specimen seed.txt'), 'Original document')
    const context = await contextFor()
    const assetTab = await tab(context, route(a))
    const libraryContext = await contextFor()
    const listTab = await tab(libraryContext, '/#home')
    const searchTab = await tab(libraryContext, '/#home')
    const editTraffic = []
    const editTab = await tab(context, route(b, 'story'), editTraffic)
    for (const page of [assetTab, listTab, searchTab, editTab]) await markDocument(page)

    await assetTab.bringToFront()
    await fileSearch(assetTab).fill('catalogue specimen')
    await assetTab.getByLabel('File location').selectOption('asset')
    await fileCard(assetTab, 'catalogue specimen seed.txt').getByRole('checkbox').check()
    await assetTab.locator('[data-type="Text"]').click()
    await listTab.bringToFront()
    await listTab.locator('[data-scope=productions]').click()
    await listTab.getByLabel('Sort by').selectOption('name')
    const listSearch = listTab.getByRole('searchbox', { name: 'Search productions' })
    await listSearch.fill('Catalogue')
    await listTab.locator('.browse-row').getByRole('link', { name: a.name, exact: true }).waitFor()
    await searchTab.bringToFront()
    await librarySearch(searchTab).fill('catalogue specimen')
    const queryInput = await librarySearch(searchTab).elementHandle()
    const match = (name) => searchTab.locator('.library-match').filter({ hasText: name })
    await match('catalogue specimen seed.txt').waitFor()

    await editTab.bringToFront()
    await heading(editTab, b.name).waitFor()
    await editTab.getByRole('button', { name: 'Add beat', exact: true }).click()
    const editor = editTab.locator('dialog[open] [name=title]')
    await editor.fill('Keep this unsaved beat')
    const input = await editor.elementHandle()
    const settled = await cursorPoll(editTab)
    const watched = cursorPoll(editTab, (feed) => hasChange(feed, a, 'assets'))
    const stateCount = stateRequests(editTraffic).length
    await writeFile(asset(a, 'catalogue specimen second.txt'), 'Another document')
    const received = await watched
    assert.ok(received.cursor > settled.cursor)
    await cursorPoll(editTab, (_feed, requested) => requested >= received.cursor)
    assert.equal(
      stateRequests(editTraffic).length,
      stateCount,
      'an unrelated project triggered a state reload'
    )
    assert.equal(await editor.inputValue(), 'Keep this unsaved beat')
    assert.ok(await input.evaluate((node) => node.isConnected && document.activeElement === node))

    const whileEditing = cursorPoll(editTab, (feed) => hasChange(feed, b, 'story'))
    await writeFile(asset(b, 'independent new resource.txt'), 'Written while the beat editor is open')
    const queued = await whileEditing
    await cursorPoll(editTab, (_feed, requested) => requested >= queued.cursor)
    assert.equal(await editor.inputValue(), 'Keep this unsaved beat')
    assert.ok(await input.evaluate((node) => node.isConnected && document.activeElement === node))
    await noBanner(editTab)

    await assetTab.bringToFront()
    await fileCard(assetTab, 'catalogue specimen second.txt').waitFor()
    assert.equal(await fileSearch(assetTab).inputValue(), 'catalogue specimen')
    assert.equal(await assetTab.getByLabel('File location').inputValue(), 'asset')
    assert.equal(await assetTab.locator('[data-type="Text"]').getAttribute('aria-pressed'), 'true')
    assert.ok(await fileCard(assetTab, 'catalogue specimen seed.txt').getByRole('checkbox').isChecked())
    await listTab.bringToFront()
    const added = await create('Catalogue new production')
    await listTab.locator('.browse-row').getByRole('link', { name: added.name, exact: true }).waitFor()
    assert.equal(await listSearch.inputValue(), 'Catalogue')
    assert.equal(await listTab.getByLabel('Sort by').inputValue(), 'name')
    await searchTab.bringToFront()
    await match('catalogue specimen second.txt').waitFor()
    assert.equal(await librarySearch(searchTab).inputValue(), 'catalogue specimen')
    assert.ok(await queryInput.evaluate((node) => node.isConnected && document.activeElement === node))

    const refreshedSearch = searchTab.waitForResponse(async (response) => {
      if (pathname(response.url()) !== '/api/search' || !response.ok()) return false
      const value = await response.json().catch(() => null)
      return value?.total === 1
    })
    await rename(asset(a, 'catalogue specimen second.txt'), asset(a, 'outside search.txt'))
    await refreshedSearch
    await match('catalogue specimen second.txt').waitFor({ state: 'detached' })
    await match('catalogue specimen seed.txt').waitFor()
    assert.equal(await librarySearch(searchTab).inputValue(), 'catalogue specimen')

    await assetTab.bringToFront()
    const seed = fileCard(assetTab, 'catalogue specimen seed.txt')
    await writeFile(asset(a, 'catalogue specimen seed.txt'), 'Edited in place'.padEnd(2048, ' '))
    await seed.getByText('Asset · 2 KB', { exact: true }).waitFor()
    assert.ok(await seed.getByRole('checkbox').isChecked())

    await editTab.bringToFront()
    assert.equal(await editor.inputValue(), 'Keep this unsaved beat')
    await editTab.locator('dialog[open] button.primary').click()
    await editTab.locator('.beat').getByText('Keep this unsaved beat', { exact: true }).waitFor()
    await editTab
      .locator('article')
      .filter({
        has: editTab.getByRole('heading', { name: 'Resources', exact: true })
      })
      .getByText(/^1 file ·/)
      .waitFor()
    const saved = (await state(b.id)).projects.find((item) => item.id === b.id)
    assert.ok(saved.beats.some((beat) => beat.title === 'Keep this unsaved beat'))
    await noBanner(assetTab, listTab, searchTab, editTab)
    for (const page of [assetTab, listTab, searchTab, editTab]) await sameDocument(page)
  }
)

test('the same production on an unrelated screen does not reload', { timeout: 55_000 }, async (t) => {
  const { create, asset, readUntil, contextFor, tab } = await fixture(t)
  const p = await create('Screen scope')
  const context = await contextFor()
  const traffic = []
  const releaseTab = await tab(context, route(p, 'release'), traffic)
  await releaseTab.getByText('Stage your first release', { exact: true }).waitFor()
  const view = await releaseTab.locator('#view').elementHandle()
  await markDocument(releaseTab)
  const baseline = await cursorPoll(releaseTab)
  const stateCount = stateRequests(traffic).length
  const observed = cursorPoll(releaseTab, (feed) => hasChange(feed, p, 'assets'))
  const written = writeFile(
    asset(p, 'unattached asset.txt'),
    'Release has no reference to this asset'
  ).then(() => readUntil(baseline.cursor, p, 'assets'))
  const [update] = await Promise.all([observed, written])
  assert.ok(update.cursor > baseline.cursor)
  assert.ok(!hasChange(update, p, 'release'), 'an unattached asset does not affect Release')
  await cursorPoll(releaseTab, (_feed, requested) => requested >= update.cursor)
  assert.equal(stateRequests(traffic).length, stateCount)
  assert.ok(await view.evaluate((node) => node.isConnected), 'unrelated Release view was recreated')
  await sameDocument(releaseTab)
  await noBanner(releaseTab)
})

test('resuming a hidden tab shows the changed shared project brief', { timeout: 65_000 }, async (t) => {
  const { root, origin, create, state, browserFor } = await fixture(t)
  const child = await create('Inherited seed project', 'Inherited seed production')
  const owner = (await state(child.productionId)).projects.find((p) => p.id === child.productionId)
  const brief = join(root, owner.folder, 'PROJECT.md')
  await writeFile(brief, '# Original editorial seed\n\nSupply a working example.')
  const open = await nativeTabs(await browserFor(), origin, wait)
  const story = await open(route(child, 'story'))
  const original = 'Original editorial seed'
  const updated = 'Updated editorial seed'
  const briefContains = (selector, text) =>
    `document.querySelector(${JSON.stringify(selector)})?.textContent.includes(${JSON.stringify(text)})`
  await story.waitFor(`!document.hidden && ${briefContains('.story-project .prose', original)}`)
  await story.waitFor(
    `performance.getEntriesByType('resource').some(r => r.name.includes('/api/changes?since='))`
  )
  await story.read('window.sbPageChangesOriginal = document; true')

  const ownerTab = await open(route(owner, 'brief'))
  await ownerTab.activate()
  await ownerTab.waitFor(`!document.hidden && ${briefContains('.project-document .prose', original)}`)
  await story.waitFor('document.hidden')
  await writeFile(brief, '# Updated editorial seed\n\nShare two working examples.')
  await ownerTab.waitFor(briefContains('.project-document .prose', updated))

  const requestsBeforeResume = story.requests.length
  await story.activate()
  await story.waitFor(`!document.hidden && ${briefContains('.story-project .prose', updated)}`)
  assert.ok(
    story.requests
      .slice(requestsBeforeResume)
      .some((url) => isChange(url) && url.searchParams.has('since'))
  )
  assert.equal(await story.read('window.sbPageChangesOriginal === document'), true)
  assert.equal(await story.read(`!!document.querySelector('#alert [data-do=refresh]')`), false)
})

test('a disconnected browser replays changes from its last cursor', { timeout: 65_000 }, async (t) => {
  const { create, asset, readUntil, contextFor, tab } = await fixture(t)
  const p = await create('Reconnect project')
  await writeFile(asset(p, 'reconnect baseline.txt'), 'Present before browser disconnects')
  const context = await contextFor()
  const page = await tab(context, route(p))
  await fileCard(page, 'reconnect baseline.txt').waitFor()
  await fileSearch(page).fill('reconnect')
  await markDocument(page)
  const baseline = await cursorPoll(page)
  const failed = page.waitForEvent('requestfailed', { predicate: (request) => isChange(request.url()) })
  await context.setOffline(true)
  try {
    await failed
    await writeFile(asset(p, 'reconnect while offline.txt'), 'Written with the browser offline')
    const feed = await readUntil(baseline.cursor, p, 'assets')
    const replay = cursorPoll(
      page,
      (body, requested) =>
        requested <= baseline.cursor && body.cursor >= feed.cursor && hasChange(body, p, 'assets')
    )
    await context.setOffline(false)
    await replay
    await fileCard(page, 'reconnect while offline.txt').waitFor()
    assert.equal(await fileSearch(page).inputValue(), 'reconnect')
    await sameDocument(page)
    await noBanner(page)
  } finally {
    await context.setOffline(false)
  }
})

test(
  'an update after the initial state snapshot reaches the page without a new baseline',
  { timeout: 60_000 },
  async (t) => {
    const { origin, create, asset, readUntil, contextFor, tab } = await fixture(t)
    const p = await create('Startup race seed')
    await writeFile(asset(p, 'startup seed.txt'), 'Part of the original state snapshot')
    const context = await contextFor()
    const traffic = []
    const page = await tab(context, null, traffic)
    const held = await holdResponse(
      t,
      page,
      (url) => url.pathname === '/api/state' && url.searchParams.get('project') === p.id
    )
    const navigation = page.goto(origin + route(p))
    const snapshot = await held.body
    assert.ok(isCursor(snapshot.cursor))
    assert.ok(
      snapshot.projects.find((item) => item.id === p.id).files.some((f) => f.name === 'startup seed.txt')
    )
    await writeFile(asset(p, 'startup race arrival.txt'), 'Written after the first snapshot was read')
    const update = await readUntil(snapshot.cursor, p, 'assets')
    const replay = cursorPoll(
      page,
      (feed, requested) =>
        requested === snapshot.cursor && feed.cursor >= update.cursor && hasChange(feed, p, 'assets')
    )
    await held.release()
    await navigation
    await replay
    await fileCard(page, 'startup race arrival.txt').waitFor()
    await fileCard(page, 'startup seed.txt').waitFor()
    assert.ok(
      traffic.filter((url) => isChange(url)).every((url) => url.searchParams.has('since')),
      'the browser replaced its state snapshot cursor with another baseline'
    )
    await noBanner(page)
  }
)

test(
  'a newly seeded native journal resets an open page and continues incremental updates',
  { timeout: 65_000 },
  async (t) => {
    const { trial, root, create, changes, asset, contextFor, tab } = await fixture(t)
    const p = await create('Journal seed recovery')
    await writeFile(asset(p, 'journal seed original.txt'), 'State covered by the original journal')
    const context = await contextFor()
    const traffic = []
    const page = await tab(context, route(p), traffic)
    await fileCard(page, 'journal seed original.txt').waitFor()
    await fileSearch(page).fill('journal seed')
    await markDocument(page)
    const before = await cursorPoll(page)

    const disconnected = page.waitForEvent('requestfailed', {
      predicate: (request) => isChange(request.url())
    })
    await context.setOffline(true)
    try {
      await disconnected
      // Move only this test library's journal out of the way. Let Rust seed the replacement.
      await rename(join(root, '.storybench', 'changes.sqlite'), join(trial, 'previous-changes.sqlite'))
      await writeFile(asset(p, 'journal seed replacement.txt'), 'Included only in the new baseline')
      const expected = checkFeed(await changes(before.cursor))
      assert.equal(expected.reset, true)
      assert.notEqual(expected.cursor, before.cursor)
      assert.deepEqual(expected.changes, [])
      const count = stateRequests(traffic).length
      const reset = cursorPoll(page, (feed, requested) => requested === before.cursor && feed.reset)
      await context.setOffline(false)
      assert.equal((await reset).cursor, expected.cursor)
      await fileCard(page, 'journal seed replacement.txt').waitFor()
      await cursorPoll(page, (_feed, requested) => requested === expected.cursor)
      assert.equal(
        stateRequests(traffic).length,
        count + 1,
        'a reset should reload the current state once'
      )

      await writeFile(asset(p, 'journal seed subsequent.txt'), 'New event in the replacement journal')
      await fileCard(page, 'journal seed subsequent.txt').waitFor()
      assert.equal(await fileSearch(page).inputValue(), 'journal seed')
      await sameDocument(page)
      await noBanner(page)
    } finally {
      await context.setOffline(false)
    }
  }
)

test(
  'navigation during an older feed response keeps the new route and observes its next change',
  { timeout: 75_000 },
  async (t) => {
    const { origin, create, asset, contextFor, tab } = await fixture(t)
    const a = await create('Navigation source')
    const b = await create('Navigation destination')
    await writeFile(asset(a, 'navigation source.txt'), 'Old route')
    await writeFile(asset(b, 'navigation destination.txt'), 'New route')
    const context = await contextFor()
    const traffic = []
    const page = await tab(context, route(b), traffic)
    await fileCard(page, 'navigation destination.txt').waitFor()
    await page.goto(origin + route(a))
    await fileCard(page, 'navigation source.txt').waitFor()
    await markDocument(page)
    await cursorPoll(page)
    const held = await holdResponse(
      t,
      page,
      (url) => isChange(url) && url.searchParams.has('since'),
      () => writeFile(asset(a, 'navigation late source.txt'), 'Only the old route changed')
    )
    const old = checkFeed(await held.body)
    assert.ok(hasChange(old, a, 'assets'), 'the held response must contain the old route change')
    await page.goBack()
    await fileCard(page, 'navigation destination.txt').waitFor()
    const stateCount = stateRequests(traffic).length
    const accepted = cursorPoll(page, (_feed, requested) => requested >= old.cursor)
    await held.release({ allowAbort: true })
    await accepted
    assert.equal(new URL(page.url()).hash, route(b).slice(1))
    assert.equal(stateRequests(traffic).length, stateCount, 'a stale response refreshed the new route')
    assert.equal(await fileCard(page, 'navigation late source.txt').count(), 0)
    await writeFile(
      asset(b, 'navigation next destination.txt'),
      'New route continues observing the feed'
    )
    await fileCard(page, 'navigation next destination.txt').waitFor()
    await sameDocument(page)
    await noBanner(page)
  }
)
