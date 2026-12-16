import { launchBrowser } from './browser-driver.js'
import { start } from '../lib/server.js'
import { fixtureClient } from './test-platform.js'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'

const home = await mkdtemp(join(tmpdir(), 'storybench-queue-'))
const out = process.env.STORYBENCH_TEST_OUTPUT || 'test-results'
await mkdir(out, { recursive: true })
await fixtureClient(home, 'codex')
const calls = []
const finish = Promise.withResolvers()
const { url, store, server } = await start(join(home, 'Library'), 0, {
  env: { PATH: home, HOME: home },
  home,
  listModels: async () => [{ id: 'studio', name: 'Studio', efforts: ['high'], default: true }],
  async runAgent({ prompt, onText, signal, effort }) {
    const text = prompt.split('Creator request:\n').at(-1)
    calls.push({ text, prompt, effort })
    if (text === 'Review the route map.') await delay(60000, null, { signal })
    if (text === 'Write speaker notes.') await finish.promise
    onText(text === 'Draft the closing slide.' ? 'Which caption should I use?' : 'Ready.')
  }
})
let browser, page
try {
  const sample = await store.createSample()
  browser = await launchBrowser()
  page = await browser.newPage({ viewport: { width: 1366, height: 900 } })
  page.setDefaultTimeout(7500)
  const errors = []
  page.on('pageerror', (err) => errors.push(err.message))
  const $ = (s) => page.locator(s)
  const click = (name) => page.getByRole('button', { name, exact: true }).click()
  const wait = (name) => page.getByText(name, { exact: true }).first().waitFor()
  const field = page.getByLabel('Message agent')
  const askBeat = (i) => $('[data-do=ask-beat]').nth(i).click()
  const send = async (text, stack = true) => {
    await field.fill(text)
    await click(stack ? 'Queue message' : 'Send message')
    await $(stack ? '#queued-items b' : '.agent-user')
      .filter({ hasText: text })
      .waitFor()
  }
  const shot = async (label) => {
    await page.mouse.move(0, 0)
    await page.screenshot({ path: join(out, label + '.png') })
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  }
  await page.goto(url + '/#p/' + sample.id)
  await askBeat(0)
  await click('Chat settings')
  await page.getByLabel('Effort', { exact: true }).selectOption('high')
  await send('Review the route map.', false)
  await wait('Thinking')
  await askBeat(2)
  await send('Draft the closing slide.')
  await askBeat(1)
  await send('Write speaker notes.')
  await send('Discard this request.')
  await click('Remove queued message 3')
  await wait('Up next · 2')
  for (const name of ['Balanced', 'Eco', 'Quality', 'Chat settings'])
    assert(await page.getByRole('button', { name, exact: true }).isDisabled())
  await shot('chat-queue')
  await page.setViewportSize({ width: 375, height: 720 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  assert.equal(await $('.agent-reel > g').evaluate((el) => getComputedStyle(el).animationName), 'none')
  await shot('chat-queue-mobile')
  await click('Stop agent')
  await wait('Paused · 2')
  assert.equal(calls.length, 1)
  await page.reload()
  await click('Agent')
  await wait('Paused · 2')
  await click('Resume queue')
  await wait('Which caption should I use?')
  await wait('Paused · 1')
  await send('Use the short caption.', false)
  await $('.agent-user').filter({ hasText: 'Write speaker notes.' }).waitFor()
  await wait('Thinking')
  assert.deepEqual(
    calls.map((x) => x.text),
    [
      'Review the route map.',
      'Draft the closing slide.',
      'Use the short caption.',
      'Write speaker notes.'
    ]
  )
  assert(calls[1].prompt.includes(sample.beats[2].id))
  assert(calls[3].prompt.includes(sample.beats[1].id))
  assert(calls.every((turn) => turn.effort === 'high'))
  assert.equal(await $('.agent-user').count(), 4)
  // Removing the original beat should pause rather than silently retarget a queued request.
  await page.setViewportSize({ width: 1366, height: 900 })
  await askBeat(0)
  await send('Double-check this beat.')
  await store.update(sample.id, { beats: sample.beats.slice(1) })
  finish.resolve()
  await $('.agent-queue>small').filter({ hasText: 'beat' }).waitFor()
  await click('Remove queued message 1')
  await $('.agent-queue').waitFor({ state: 'hidden' })
  assert.equal(calls.length, 4)
  assert.deepEqual(errors, [])
  console.log(
    'PASS captured context, queue, remove, stop, resume, answer first, stale context, mobile and reduced motion'
  )
} catch (error) {
  if (page) console.error(await page.locator('#agent-pane').innerText())
  throw error
} finally {
  finish.resolve()
  await browser?.close()
  server.closeAllConnections()
  server.close()
  await rm(home, { recursive: true, force: true })
}
