import { launchBrowser } from './browser-driver.js'
import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { start } from '../lib/server.js'
import { fixtureClient } from './test-platform.js'

const home = await mkdtemp(path.join(tmpdir(), 'storybench-quota-'))
for (const id of ['codex', 'claude']) await fixtureClient(home, id)
let turns = 0
const { url, store, server } = await start(path.join(home, 'Library'), 0, {
  home,
  env: { PATH: home },
  listModels: async () => [{ id: 'sol', name: 'Sol', efforts: [], default: true }],
  runAgent: async (input) => {
    turns++
    input.onSession('fake-session')
    input.onText('Approved reply')
  },
  readQuota: async ({ id }) =>
    id === 'codex'
      ? { rateLimits: { primary: { usedPercent: 90, windowDurationMins: 10080 } } }
      : {
          seven_day: { utilization: 95 },
          limits: [
            {
              kind: 'weekly_scoped',
              group: 'weekly',
              scope: { model: { display_name: 'Fable' } },
              percent: 100
            }
          ]
        }
})
let browser
try {
  const sample = await store.createSample()
  browser = await launchBrowser()
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  for (const route of ['#home', '#agents/delegation', '#p/' + sample.id + '/story']) {
    await page.goto(url + '/' + route)
    await page.reload()
    await page.getByRole('button', { name: 'Provider usage' }).click()
    const modal = page.locator('dialog[open]')
    await modal.getByText('Fable', { exact: true }).waitFor()
    assert.match(await modal.innerText(), /90%/)
    assert.match(await modal.innerText(), /Paused/)
    await modal.getByRole('button', { name: 'Refresh' }).click()
    await page.keyboard.press('Escape')
    await modal.waitFor({ state: 'hidden' })
  }
  const click = (name) => page.getByRole('button', { name, exact: true }).click()
  await click('Agent')
  const field = page.getByLabel('Message agent')
  await field.fill('Test limit')
  await click('Send message')
  await click('Cancel')
  assert.equal(turns, 0)
  assert.equal(await field.inputValue(), 'Test limit')
  await click('Send message')
  await click('Continue once')
  await page.getByText('Approved reply', { exact: true }).waitFor()
  assert.equal(turns, 1)
  await field.fill('Next turn')
  await click('Send message')
  await page.getByText('Continue once', { exact: true }).waitFor()
  await page.keyboard.press('Escape')
  assert.equal(turns, 1)
  console.log('PASS single turn override, cancellation and draft retention')
  console.log('PASS provider usage on library, settings and production pages')
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  await rm(home, { recursive: true, force: true })
}
