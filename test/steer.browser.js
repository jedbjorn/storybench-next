import { launchBrowser } from './browser-driver.js'
import { start } from '../lib/server.js'
import { fixtureClient } from './test-platform.js'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const home = await mkdtemp(join(tmpdir(), 'storybench-steer-'))
const out = process.env.STORYBENCH_TEST_OUTPUT || 'test-results'
await mkdir(out, { recursive: true })
await fixtureClient(home, 'codex')
const request = (prompt) => prompt.split('Creator request:\n').at(-1)
const calls = []
const steered = []
const accept = Promise.withResolvers()
const finish = Promise.withResolvers()
const { url, store, server } = await start(join(home, 'Library'), 0, {
  env: { PATH: home, HOME: home },
  home,
  listModels: async () => [{ id: 'studio', name: 'Studio', efforts: [], default: true }],
  async runAgent({ prompt, onText, onSession, onSteerable }) {
    calls.push(request(prompt))
    onSession('session')
    if (calls.length > 1) return onText('Notes written.')
    onText('I will start with the opening.')
    onSteerable(async (message) => {
      steered.push(message)
      await accept.promise
      return true
    })
    await accept.promise
    await new Promise((resolve) => setTimeout(resolve, 20))
    onText('\n\nThe opening is now shorter.')
    await finish.promise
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
  const named = (name) => page.getByRole('button', { name, exact: true })
  const field = page.getByLabel('Message agent')
  const shot = async (label) => {
    await page.mouse.move(0, 0)
    await page.screenshot({ path: join(out, label + '.png') })
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  }
  await page.goto(url + '/#p/' + sample.id)
  await named('Agent').click()
  await field.fill('Draft the video.')
  assert.equal(await named('Queue message').count(), 0)
  await named('Send message').click()
  await named('Send now').waitFor()
  // Enter reaches the working agent.
  await field.fill('Make the opening shorter.')
  await field.press('Enter')
  const bubble = $('.agent-steer')
  await bubble.filter({ hasText: 'Make the opening shorter.' }).waitFor()
  await bubble.filter({ hasText: 'Sending' }).waitFor()
  assert.equal(await field.inputValue(), '')
  // Ctrl+Enter and the queue button keep a message for the next turn.
  await field.fill('Write speaker notes.')
  await field.press('Control+Enter')
  await page.getByText('Up next · 1', { exact: true }).waitFor()
  assert.equal(steered.length, 1)
  await shot('chat-steer-sending')
  accept.resolve()
  await $('.agent-answer').filter({ hasText: 'now shorter' }).waitFor()
  await bubble.filter({ hasText: 'Sending' }).waitFor({ state: 'detached' })
  // The message sits between what came before and after it.
  assert.deepEqual(
    (await $('.agent-answer > div').allInnerTexts()).map((text) => text.split('\n').at(-1)),
    ['I will start with the opening.', 'Make the opening shorter.', 'The opening is now shorter.']
  )
  await shot('chat-steer')
  await page.setViewportSize({ width: 375, height: 720 })
  await shot('chat-steer-mobile')
  finish.resolve()
  await $('.agent-answer').filter({ hasText: 'Notes written.' }).waitFor()
  assert.deepEqual(calls, ['Draft the video.', 'Write speaker notes.'])
  await named('Send message').waitFor()
  await page.reload()
  await named('Agent').click()
  await bubble.filter({ hasText: 'Make the opening shorter.' }).waitFor()
  assert.deepEqual(errors, [])
  console.log('PASS send during a turn, delivery state, order, queue for later, mobile and history')
} catch (error) {
  if (page) console.error(await page.locator('#agent-pane').innerText())
  throw error
} finally {
  accept.resolve()
  finish.resolve()
  await browser?.close()
  server.closeAllConnections()
  server.close()
  await rm(home, { recursive: true, force: true })
}
