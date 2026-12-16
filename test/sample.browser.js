import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { launchBrowser } from './browser-driver.js'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { start } from '../lib/server.js'

const root = await mkdtemp(path.join(tmpdir(), 'storybench-sample-'))
const out = process.env.STORYBENCH_TEST_OUTPUT || 'test-results'
await mkdir(out, { recursive: true })
const { publicKey, privateKey } = generateKeyPairSync('ed25519')
const payload = Buffer.from('sample update')
const version = 'v3.0.0-alpha.10'
const asset = 'Storybench-source.tar.gz'
const manifest = JSON.stringify({
  repository: 'jedbjorn/storybench-next',
  version,
  assets: { [asset]: createHash('sha256').update(payload).digest('hex') }
})
let checks = 0,
  installed = 0
const { url, store, server, deckOrigin } = await start(
  root,
  0,
  { home: root },
  {
    current: 'v3.0.0-alpha.9',
    platform: 'linux',
    key: publicKey,
    get: async (target) => {
      if (target.endsWith(asset)) return payload
      if (target.endsWith('Storybench-update.json'))
        return JSON.stringify({
          manifest,
          signature: sign(null, Buffer.from(manifest), privateKey).toString('base64')
        })
      if (++checks === 1) throw Error('Offline')
      return JSON.stringify([
        { tag_name: version, assets: [{ name: asset }, { name: 'Storybench-update.json' }] }
      ])
    },
    install: async (bytes) => {
      assert.deepEqual(bytes, payload)
      installed++
    }
  }
)
let browser
try {
  browser = await launchBrowser()
  const context = await browser.newContext({
    viewport: { width: 1580, height: 1040 }
  })
  const blocked = [],
    errors = []
  await context.route('**/*', (route) => {
    const target = route.request().url()
    if ([url, deckOrigin].includes(new URL(target).origin)) return route.continue()
    blocked.push(target)
    return route.abort()
  })
  const page = await context.newPage()
  page.on('pageerror', (e) => errors.push(e.message))
  page.setDefaultTimeout(7500)
  const click = (name) => page.getByRole('button', { name, exact: true }).click()
  const tab = (name) => page.getByRole('link', { name, exact: true }).first().click()
  await page.goto(url)
  assert.equal(checks, 0)
  assert.equal(
    (
      await fetch(url + '/api/updates', {
        method: 'POST',
        headers: { 'X-Storybench': '1' },
        body: '{"action":"check"}'
      })
    ).status,
    403
  )
  await click('Updates')
  await page.getByText('Offline', { exact: true }).waitFor()
  await click('Check again')
  assert.equal(
    await page.getByRole('link', { name: 'Read release notes' }).getAttribute('href'),
    'https://github.com/jedbjorn/storybench-next/releases/tag/' + version
  )
  await click('Later')
  assert.equal(installed, 0)
  await click('Updates')
  await click('Update now')
  await page.getByText(version + ' installed', { exact: true }).waitFor()
  assert.equal(installed, 1)
  await click('Close dialog')
  console.log('PASS update origin, offline retry, release notes, defer and confirm verified fixture')
  await click('Try sample deck')
  await click('Create sample')
  const deck = page.frameLocator('iframe[title="Live deck"]')
  await deck.locator('#departure.is-active').waitFor()
  await click('Next slide')
  await deck.locator('#route.is-active').waitFor()
  await click('Next stage')
  await deck.locator('#route [data-stage="2"]').waitFor()
  await click('Next stage')
  await deck.locator('#route [data-stage="3"]').waitFor()
  await page.waitForTimeout(1500)
  await page.mouse.move(1, 1)
  await page.screenshot({ path: path.join(out, 'sample-review.png'), fullPage: true })
  const [present] = await Promise.all([context.waitForEvent('page'), tab('Rehearse')])
  await present.waitForFunction(() => window.Deck)
  const [notes] = await Promise.all([context.waitForEvent('page'), present.keyboard.press('n')])
  await notes.locator('#connection').filter({ hasText: 'Connected' }).waitFor()
  await notes.selectOption('#slide-select', { index: 2 })
  await present.locator('#arrival.is-active').waitFor()
  await notes.locator('#notes').filter({ hasText: /seat/i }).waitFor()
  await notes.locator('#sub-next').click()
  await present.locator('#arrival [data-stage="2"]').waitFor()
  await notes.locator('#sub-next').click()
  await present.locator('#arrival [data-stage="3"]').waitFor()
  await present.waitForTimeout(1400)
  await present.screenshot({ path: path.join(out, 'sample-present.png') })
  await notes.screenshot({ path: path.join(out, 'sample-notes.png') })
  await notes.close()
  await present.close()
  await click('Close review')
  await tab('Story')
  await page.waitForFunction(
    () => document.querySelector('.story-tiles [aria-current] img')?.naturalWidth === 683,
    null,
    { timeout: 25000 }
  )
  await click('Agent brief')
  const prompt = await page.locator('#handoff').inputValue()
  assert.match(prompt, /bespoke SVG/)
  assert.ok(prompt.includes((await store.list()).projects.find((p) => p.fixedMode).id))
  await click('Close dialog')
  await page.getByRole('button', { name: 'Visual idea', exact: true }).first().click()
  assert.match(await page.locator('textarea[name="speakerNotes"]').inputValue(), /clock/)
  await page.screenshot({ path: path.join(out, 'beat-editor.png') })
  for (const name of ['body', 'visualIdea', 'speakerNotes']) {
    const field = page.locator('dialog textarea[name="' + name + '"]')
    for (const count of [1, 6, 8, 12, 2]) {
      await field.fill(Array(count).fill('One line').join('\n'))
      const metrics = await field.evaluate((el) => {
        const css = getComputedStyle(el)
        return {
          rows:
            (el.clientHeight - parseFloat(css.paddingTop) - parseFloat(css.paddingBottom)) /
            parseFloat(css.lineHeight),
          scrolls: el.scrollHeight > el.clientHeight && css.overflowY === 'auto'
        }
      })
      assert.equal(metrics.rows, Math.min(8, Math.max(5, count)), name + ' with ' + count + ' lines')
      assert.equal(metrics.scrolls, count > 8)
    }
  }
  await click('Cancel')
  await page.setViewportSize({ width: 390, height: 844 })
  await tab('Review')
  await page.locator('.ga-open').first().click()
  await deck.locator('#route.is-active').waitFor()
  await page.waitForTimeout(300)
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.deepEqual(blocked, [])
  assert.deepEqual(errors, [])
  console.log(
    'PASS sample admission, reveals, rehearsal, presenter notes, brief, beat editor and mobile review'
  )
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  await rm(root, { force: true, recursive: true })
}
