import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { start } from '../lib/server.js'
import { launchBrowser } from './browser-driver.js'

const home = await mkdtemp(join(tmpdir(), 'storybench-project-'))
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
  const link = (name) => page.getByRole('link', { name, exact: true }).first().click()
  const click = (name) => page.getByRole('button', { name, exact: true }).first().click()
  const field = (name) => $('dialog [name="' + name + '"]')
  const heading = (name) => page.getByRole('heading', { name, exact: true, level: 1 }).waitFor()
  const shot = async (name) => {
    await page.evaluate(() => document.fonts.ready)
    await page.mouse.move(1, 1)
    await page.screenshot({
      path: join(out, 'project-' + name + '.png'),
      animations: 'disabled',
      style: '.toast { visibility:hidden }'
    })
    assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      name + ' overflow'
    )
  }
  await page.goto(url)
  await heading('Projects')
  await shot('welcome')
  await click('New project')
  await field('name').fill('Practical AI')
  await $('dialog summary').click()
  await field('initialName').fill('Local models')
  await field('brief').fill('Show a live test.')
  await shot('create')
  await click('Create project')
  await heading('Local models')
  const video = (await store.list()).projects.find((p) => p.fixedMode)
  const owner = video.productionId
  await link('Project brief')
  await heading('Project brief')
  await shot('blank-brief')
  await click('Write project brief')
  const text =
    '# Practical AI\n\nWe teach developers to run models locally.\n\n## Editorial direction\n\nShow the experiment first. Discuss trade-offs.'
  await field('brief').fill(text)
  await click('Save project brief')
  await $('.project-document .prose').waitFor()
  assert.equal(await readFile(join(store.projectFolder(owner), 'PROJECT.md'), 'utf8'), text)
  await shot('brief')
  await link('Style & memory')
  await heading('Style & memory')
  await $('#styles textarea[name=voice]').fill('Conversational and direct.')
  await click('Save style')
  await page.getByText('Style saved', { exact: true }).waitFor()
  await link('Memory')
  await click('Add decision')
  assert.equal(await field('scope').count(), 0)
  await field('topic').fill('Opening')
  await field('decision').fill('Lead with a demonstration.')
  await click('Save decision')
  await $('.decision').waitFor()
  await shot('memory')
  await link('References')
  await click('Add link')
  await field('url').fill('https://example.com/brand')
  await field('title').fill('Brand guidelines')
  await click('Save reference')
  await $('.ref-card').waitFor()
  await shot('references')
  await link('Shared assets')
  await click('Add files')
  await field('files').setInputFiles({
    name: 'Chart.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="160"><rect width="300" height="160" fill="#18443e"/><path d="M25 121L94 78 177 98 275 40" fill="none" stroke="#f8ad84" stroke-width="8"/></svg>'
    )
  })
  await click('Add to project')
  await $('[data-use-shared]').waitFor()
  await shot('shared')
  await link('Local models')
  await link('Style')
  await $('#styles')
    .getByText(/Inherited · Conversational/)
    .waitFor()
  await link('Decisions')
  await $('.decision').filter({ hasText: 'Lead with a demonstration.' }).waitFor()
  await link('Assets')
  await link('Use shared assets')
  await click('Use in production')
  assert.equal(await field('production').inputValue(), video.id)
  await click('Copy to production')
  await $('input[name=pick]').waitFor()
  assert.equal((await store.get(video.id)).files[0].name, 'Chart.svg')
  await shot('assets')
  await link('Story')
  await click('Add beat')
  await field('title').fill('Run the benchmark')
  await $('dialog .beat-resources summary').click()
  await field('assets').check()
  await $('dialog button.primary').click()
  await $('.beat').waitFor()
  await $('.production-menu summary').click()
  await click('Create companion slide deck')
  await field('name').fill('Benchmark workshop')
  await click('Create companion')
  await heading('Benchmark workshop')
  await $('.beat').filter({ hasText: 'Run the benchmark' }).waitFor()
  await shot('deck')
  await link('Local models')
  await heading('Local models')
  await shot('video')
  for (const name of ['Review', 'Release', 'History']) {
    await link(name)
    await $('.tabs .active').filter({ hasText: name }).waitFor()
    await $('#view > *').first().waitFor()
    await shot(name.toLowerCase())
  }
  await link('Practical AI')
  await heading('Practical AI')
  await shot('overview')
  await link('All projects')
  await heading('Projects')
  await shot('library')
  await $('.resume').click()
  await $('.timeline').waitFor()
  // Finishing a large copy must not navigate away from another edit.
  await link('Shared assets')
  const copyRoute = '**/api/copy-asset/' + video.id
  const { promise: waitForRelease, resolve: releaseCopy } = Promise.withResolvers()
  const { promise: started, resolve: copyStarted } = Promise.withResolvers()
  await page.route(copyRoute, async (route) => {
    const response = await route.fetch()
    copyStarted()
    await waitForRelease
    await route.fulfill({ response })
  })
  await click('Use in production')
  await field('production').selectOption(video.id)
  await click('Copy to production')
  await started
  await page.keyboard.press('Escape')
  await $('dialog').waitFor({ state: 'hidden' })
  await link('Project brief')
  await click('Edit project brief')
  await field('brief').fill('Still writing')
  const copied = page.waitForResponse(copyRoute)
  releaseCopy()
  await (await copied).finished()
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  )
  assert.equal(await field('brief').inputValue(), 'Still writing')
  assert(page.url().endsWith('/brief'))
  await click('Cancel')
  await link('Local models')
  await $('.timeline').waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await click('Open sidebar')
  await shot('mobile-nav')
  await link('Project brief')
  await heading('Project brief')
  await shot('mobile-brief')
  await click('Open sidebar')
  await link('Shared assets')
  await $('[data-use-shared]').waitFor()
  await shot('mobile-assets')
  await click('Open sidebar')
  await link('Style & memory')
  await link('Memory')
  await $('.decision').waitFor()
  await shot('mobile-memory')
  assert.deepEqual(errors, [])
  console.log(
    'PASS project brief, style, decisions, references, asset reuse, linked deck, production tabs, resume and mobile navigation'
  )
} catch (error) {
  await page?.screenshot({ path: join(out, 'project-error.png') })
  console.error(await page?.locator('body').innerText())
  throw error
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  await rm(home, { force: true, recursive: true })
}
