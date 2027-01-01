import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { templates } from '../lib/templates.js'
import { start } from '../lib/server.js'
import { launchBrowser } from './browser-driver.js'

const home = await mkdtemp(join(tmpdir(), 'storybench-hype-'))
const out = process.env.STORYBENCH_TEST_OUTPUT || 'test-results'
await mkdir(out, { recursive: true })
const { url, store, server } = await start(join(home, 'Library'), 0, { home })
let browser, page
try {
  browser = await launchBrowser()
  page = await browser.newPage({ viewport: { width: 1440, height: 960 } })
  page.setDefaultTimeout(5500)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  const $ = (sel) => page.locator(sel)
  const shot = async (name) => {
    await page.evaluate(() => document.fonts.ready)
    await page.mouse.move(1, 1)
    await page.screenshot({ path: join(out, 'hype-' + name + '.png'), animations: 'disabled' })
    assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      name + ' overflow'
    )
  }
  const { name, beats, style } = templates.hype
  await page.goto(url)
  await $('.template').first().waitFor()
  assert.equal(await $('.template').count(), Object.keys(templates).length)
  for (const [label, width] of [
    ['mobile', 390],
    ['tablet', 1100],
    ['templates', 1440]
  ]) {
    await page.setViewportSize({ width, height: 960 })
    await shot(label)
  }
  await page.getByRole('button', { name }).click()
  assert.equal(await $('dialog select[name=template]').inputValue(), 'hype')
  assert(await $('dialog input[value=video]').isChecked())
  await $('dialog [name=name]').fill('Harbour year')
  await $('dialog [name=brief]').fill('A year of rebuilding an old boat.')
  await shot('create')
  await page.getByRole('button', { name: 'Create project', exact: true }).click()
  await page.getByText(beats.at(-1), { exact: true }).first().waitFor()
  await shot('story')
  const project = (await store.list()).projects.find((item) => item.template === 'hype')
  assert.equal(project.mode, 'video')
  assert.deepEqual(
    (await store.get(project.id)).beats.map((beat) => beat.title),
    beats
  )
  await page.getByRole('link', { name: 'Style', exact: true }).first().click()
  await $('[name=deliverables]').waitFor()
  await page.getByText('Inherited · ' + style.deliverables, { exact: true }).waitFor()

  // Each production in a project picks its own template.
  await store.configure({ style: { video: 'Talking head', voice: 'Dry' } })
  const parent = (await store.get(project.id)).productionId
  await page.goto(url + '/#p/' + parent)
  await page.reload()
  await page.getByRole('button', { name: 'Add production' }).first().click()
  assert.equal(await $('dialog .production-options').getAttribute('open'), null)
  await $('dialog [name=name]').fill('Harbour launch')
  await $('dialog select[name=template]').selectOption('hype')
  await shot('add-production')
  await page.getByRole('button', { name: 'Create production', exact: true }).click()
  await page.getByText(beats.at(-1), { exact: true }).first().waitFor()
  await page.getByRole('link', { name: 'Style', exact: true }).first().click()
  await page.getByText('Inherited · ' + style.video, { exact: true }).waitFor()
  await page.getByText('Inherited · Dry', { exact: true }).waitFor()
  assert.deepEqual(errors, [])
  console.log('PASS hype template card, dialog, story and style defaults')
} catch (error) {
  await page?.screenshot({ path: join(out, 'hype-failure.png') }).catch(() => {})
  throw error
} finally {
  await browser?.close()
  server.closeAllConnections()
  await new Promise((done) => server.close(done))
  store.close()
  await rm(home, { recursive: true, force: true })
}
