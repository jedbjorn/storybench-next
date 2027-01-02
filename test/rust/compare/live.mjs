import assert from 'node:assert/strict'

// Keep the actual server responses. Interrupt one poll and delay one state
// response to exercise the windows where a post-render baseline loses edits.
export async function checkLiveAssets({ page, store, id, write, search, card }) {
  const feed = /\/api\/changes\?[^#]*\bsince=\d+/
  const state = /\/api\/state\?/
  const wake = () => page.evaluate(() => window.dispatchEvent(new Event('online')))
  const next = () => page.waitForResponse(feed, { timeout: 11000 })
  const file = (name) => card({ path: 'Source/' + name + '.txt' })
  const wait = (name) => file(name).waitFor({ timeout: 11000 })
  await search.fill('Arrival')
  let reloads = 0
  page.on('request', (req) => {
    if (state.test(req.url())) reloads++
  })
  // Wait through an unrelated event and the subsequent poll. Neither should
  // request a new state for this project.
  const unrelated = page.waitForResponse(
    async (response) =>
      feed.test(response.url()) && (await response.json()).changes.some((row) => row.id && row.id !== id)
  )
  const other = await store.create({ name: 'Unrelated', mode: 'video' })
  await wake()
  assert((await (await unrelated).json()).changes.some((row) => row.id === other.id))
  const after = next()
  await wake()
  await after
  assert.equal(reloads, 0, 'Unrelated project reloaded Assets for ' + id)

  // Simulate a hidden tab, then disconnect on the first read after resume.
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await write('Source/Arrival one.txt', 'one')
  const failed = page.waitForEvent('requestfailed', (req) => feed.test(req.url()))
  await page.route(feed, (route) => route.abort('connectionfailed'), { times: 1 })
  await page.evaluate(() => {
    delete document.hidden
    document.dispatchEvent(new Event('visibilitychange'))
  })
  const missed = await failed
  await page.route(
    state,
    async (route) => {
      const response = await route.fetch()
      await write('Source/Arrival two.txt', 'two')
      await route.fulfill({ response })
    },
    { times: 1 }
  )
  const retry = next()
  await wake()
  assert.equal((await retry).url(), missed.url(), 'Lost the cursor on reconnect')
  await wait('Arrival one')
  await wait('Arrival two')
  assert.equal(await search.inputValue(), 'Arrival')
  assert.equal(await page.locator('[data-do=refresh]').count(), 0)
}
