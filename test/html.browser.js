import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { start } from '../lib/server.js'
import { launchBrowser } from './browser-driver.js'

const home = await mkdtemp(join(tmpdir(), 'storybench-html-'))
const out = process.env.STORYBENCH_TEST_OUTPUT || 'test-results'
await mkdir(out, { recursive: true })
const { url, store, server, htmlOrigin } = await start(join(home, 'Library'), 0, { home })
let browser
try {
  const { id, productionId, folder } = await store.create({
    name: 'Field guide',
    projectOnly: true,
    initial: { name: 'Walkthrough', mode: 'slides' }
  })
  const root = join(store.root, folder)
  const bundle = join(home, 'Trail map')
  await mkdir(join(bundle, 'lib'), { recursive: true })
  await writeFile(
    join(bundle, 'index.html'),
    `<!doctype html>
    <link rel="stylesheet" href="lib/map.css">
    <button>Find trail</button>
    <script>document.body.dataset.ready = 'yes'</script>
    <script type="module" src="lib/map.mjs"></script>`
  )
  await writeFile(join(bundle, 'lib', 'map.css'), 'button { color: rgb(25, 100, 75) }')
  await writeFile(
    join(bundle, 'lib', 'map.mjs'),
    `
    import { route } from './data.js'
    const button = document.querySelector('button')
    button.onclick = async () => { button.textContent = await route() }
    button.textContent = 'Show route'
  `
  )
  await writeFile(
    join(bundle, 'lib', 'data.js'),
    `
    export const route = () => fetch('route.json').then(r => r.json()).then(data => data.name)
  `
  )
  await writeFile(join(bundle, 'route.json'), JSON.stringify({ name: 'Lighthouse' }))
  await mkdir(join(root, 'Assets', 'Weather'))
  await writeFile(join(root, 'Assets', 'Weather', 'index.html'), '<p>Weather</p>')
  await writeFile(join(root, 'Source', 'Guide.HTM'), '<p>Guide</p>')
  await mkdir(join(root, 'Drafts', 'Slides', 'V1'))
  await writeFile(join(root, 'Drafts', 'Slides', 'V1', 'index.html'), '<p>Deck</p>')

  browser = await launchBrowser()
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  page.setDefaultTimeout(7500)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  let loads = 0
  page.on('request', (req) => {
    if (req.url().startsWith(htmlOrigin)) loads++
  })
  const $ = (selector) => page.locator(selector)
  const click = (name) => page.getByRole('button', { name, exact: true }).click()
  const frame = page.frameLocator('dialog iframe')
  const interactive = async (target) => {
    await target.locator('body[data-ready="yes"]').waitFor()
    const button = target.getByRole('button', { name: 'Show route' })
    await button.click()
    const result = target.getByText('Lighthouse')
    await result.waitFor()
    assert.equal(await result.evaluate((node) => getComputedStyle(node).color), 'rgb(25, 100, 75)')
  }
  await page.goto(url + '/#p/' + productionId + '/assets')
  await click('Add HTML folder')
  await $('dialog input[webkitdirectory]').setInputFiles(bundle)
  await click('Add folder')
  const card = $('[data-path="assets/trail map/index.html"]')
  await card.waitFor()
  assert.equal(await $('[data-type="HTML"]').getAttribute('aria-pressed'), 'true')
  assert.equal(loads, 0)
  await click('Preview Trail map / index.html')
  await interactive(frame)
  assert.equal(await $('dialog iframe').getAttribute('sandbox'), 'allow-scripts')
  assert.equal(
    await frame.locator('body').evaluate(() => {
      try {
        return parent.document.title
      } catch (error) {
        return error.name
      }
    }),
    'SecurityError'
  )
  await click('Close dialog')
  await $('dialog iframe').waitFor({ state: 'detached' })
  await card.getByRole('button', { name: 'Use in production' }).click()
  await click('Copy to production')
  await page.waitForURL(url + '/#p/' + id + '/assets')
  await $('[data-group="Documents"] [aria-label="Review presentation"]').waitFor()
  await $('[data-type="HTML"]').click()
  assert.equal(await $('[data-group="HTML"] [data-path]').count(), 3)
  await page.getByLabel('File location').selectOption('source')
  assert.equal(await $('[data-path]').count(), 1)
  await click('Preview Guide.HTM')
  await frame.getByText('Guide').waitFor()
  await click('Close dialog')
  await page.getByLabel('File location').selectOption('')
  await page.screenshot({ path: join(out, 'html-assets.png'), style: '.toast { visibility:hidden }' })
  await page.getByLabel('Find files').fill('Trail map')
  assert.equal(await $('[data-path]').count(), 1)
  await page.route('**/api/open/*', (route) => route.fulfill({ json: { ok: true } }))
  const reveal = page.waitForRequest(url + '/api/open/' + id)
  await card.getByLabel('Show folder').click()
  assert.equal((await reveal).postDataJSON().fileId, await card.locator('.peek').getAttribute('data-id'))
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText(path) {
          window.copied = path
        }
      }
    })
  })
  await card.getByLabel('Copy file path').click()
  // The UI uses the configured root. On macOS /var is an alias of /private/var.
  assert.equal(
    await page.evaluate(() => window.copied),
    join(home, 'Library', folder, 'Assets', 'Trail map', 'index.html')
  )
  const opened = page.waitForEvent('popup')
  await card.getByRole('link', { name: 'Open in browser' }).click()
  const tab = await opened
  tab.setDefaultTimeout(7500)
  await interactive(tab)
  assert.equal(new URL(tab.url()).origin, htmlOrigin)
  assert.equal(await tab.evaluate(() => window.opener), null)
  await tab.close()

  await page.setViewportSize({ width: 375, height: 740 })
  await card.locator('.asset-name').click()
  await interactive(frame)
  await $('dialog a[target="_blank"]').waitFor()
  assert(await $('dialog').evaluate((el) => el.scrollWidth <= el.clientWidth))
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await click('Close dialog')
  await page.route('**/api/html/**', (route) =>
    route.fulfill({ status: 404, json: { error: 'Page unavailable' } })
  )
  await card.locator('.peek').click()
  await $('dialog')
    .getByText(/Page unavailable/)
    .waitFor()
  assert.equal(await $('dialog iframe').count(), 0)
  assert.deepEqual(errors, [])
  console.log('HTML asset browser checks passed')
} finally {
  await browser?.close()
  server.close()
  await rm(home, { recursive: true, force: true })
}
