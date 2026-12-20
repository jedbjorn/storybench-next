import { launchBrowser } from './browser-driver.js'
import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { start } from '../lib/server.js'
import { fixtureClient } from './test-platform.js'

const home = await mkdtemp(path.join(tmpdir(), 'storybench-quota-'))
for (const id of ['codex', 'claude', 'opencode']) await fixtureClient(home, id)
const { url, store, server } = await start(path.join(home, 'Library'), 0, {
  home,
  env: { PATH: home },
  readQuota: async ({ id }) =>
    id === 'codex'
      ? { rateLimits: { primary: { usedPercent: 76, windowDurationMins: 10080 } } }
      : {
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
    assert.match(await modal.innerText(), /76%/)
    assert.match(await modal.innerText(), /Paused/)
    await modal.getByRole('button', { name: 'Refresh' }).click()
    await page.keyboard.press('Escape')
    await modal.waitFor({ state: 'hidden' })
  }
  console.log('PASS provider usage on library, settings and production pages')
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  await rm(home, { recursive: true, force: true })
}
