import { fixturePDF, launchBrowser } from './browser-driver.js'
import { runtimeEnv } from '../lib/platform.js'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { start } from '../lib/server.js'

const tmp = await mkdtemp(join(tmpdir(), 'storybench-style-'))
const root = join(tmp, 'Library')
const out = process.env.STORYBENCH_TEST_OUTPUT || 'test-results'
await mkdir(out, { recursive: true })
const { url, store, server } = await start(root, 0, { home: tmp })
let browser, page, client

// Produce a synthetic style guide and an example slide on this machine.
// Captures intentionally contain no customer files or external fonts.
async function fixtures(context) {
  const frame = await context.newPage()
  await frame.setViewportSize({ width: 1024, height: 576 })
  const card = async (label, heading, text) =>
    frame.setContent(`<style>
    @page{size:1024px 576px;margin:0}
    *{box-sizing:border-box}
    body{margin:0;padding:62px;background:#103635;color:#fff4db;font:24px/1.4 sans-serif}
    b{letter-spacing:4px;font-size:17px}
    h1{max-width:590px;margin:94px 0 22px;font:68px/1.07 Georgia,serif;letter-spacing:-.03em}
    p{max-width:490px;color:#d4ede8}
    i{position:absolute;top:125px;right:60px;width:300px;height:340px;border-radius:155px 155px 20px 20px;background:#91c7bb}
    i:after{content:'';position:absolute;inset:40px 58px auto;background:#ffb178;height:185px;border-radius:100%}
    </style><b>${label}</b><h1>${heading}</h1><p>${text}</p><i></i>`)
  await card(
    'FIELD NOTES  /  BRAND GUIDE',
    'Writing for customers',
    'Use short headings and sentence case. Define acronyms on first use.'
  )
  const guide = await fixturePDF(frame, { preferCSSPageSize: true, printBackground: true })
  await card('PRODUCT EDUCATION    /    01', 'Working together', 'Give each step room to breathe.')
  const example = await frame.screenshot()
  await frame.close()
  return { guide, example }
}

async function shot(name) {
  await page.evaluate(() => document.fonts.ready)
  if (name !== 'failure') {
    await page.evaluate(() => window.scrollTo(0, 0))
    await page.locator('.toast').waitFor({ state: 'hidden' })
    await page
      .locator('main img')
      .evaluateAll((images) => Promise.all(images.map((image) => image.decode())))
  }
  await page.mouse.move(1, 1)
  await page.screenshot({ path: join(out, 'style-' + name + '.png'), fullPage: true })
}

try {
  browser = await launchBrowser()
  const context = await browser.newContext({
    viewport: { width: 1440, height: 940 },
    serviceWorkers: 'block'
  })
  const external = [],
    errors = []
  await context.route('**/*', (route) => {
    const target = route.request().url()
    if (new URL(target).origin === url) return route.continue()
    external.push(target)
    return route.abort()
  })
  const { guide, example } = await fixtures(context)
  const { id: projectId } = await store.create({
    name: 'Weekly digest',
    template: 'walkthrough'
  })
  const source = join(tmp, 'Welcome.png')
  await writeFile(source, example)
  const asset = await store.addFile(projectId, { kind: 'asset' }, source)
  const initialPrivacy = 'Use demo data only.'
  await store.update(projectId, { style: { privacy: initialPrivacy } })
  const globalVoice = 'Use plain language.'
  await store.configure({ style: { voice: globalVoice } })
  page = await context.newPage()
  page.setDefaultTimeout(7500)
  page.on('pageerror', (error) => errors.push(error.message))
  const button = (name) => page.getByRole('button', { name, exact: true }).first()
  const click = (name) => button(name).click()
  const tab = (name) => page.getByRole('link', { name, exact: true }).first().click()
  const card = (title) =>
    page
      .locator('article.ref-card')
      .filter({ has: page.getByRole('heading', { name: title, exact: true }) })
  const modal = page.locator('dialog')
  const field = (name) => modal.locator('[name="' + name + '"]')
  async function saveRef(title, role, instructions) {
    await field('title').fill(title)
    await field('role').selectOption(role)
    await field('instructions').fill(instructions)
    await click('Save reference')
    await modal.waitFor({ state: 'hidden' })
    await card(title).waitFor()
  }
  async function confirm(action) {
    await click(action)
    await modal.locator('.primary').click()
    await modal.waitFor({ state: 'hidden' })
  }
  client = new Client({ name: 'style-handoff', version: '1' })
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['bin/storybench.js', 'mcp', '--root', root]
    })
  )
  const ask = async (name, args) => {
    const result = await client.callTool({ name, arguments: args })
    const text = result.content[0].text
    assert(!result.isError, text)
    return JSON.parse(text)
  }
  const references = (projectId, params = {}) => ask('style_references', { projectId, ...params })
  async function analyze(projectId, ref, findings) {
    const { version, status } = await ask('record_findings', {
      projectId,
      id: ref.id,
      version: ref.version,
      findings
    })
    assert.equal(status, 'analyzed')
    assert.notEqual(version, ref.version)
  }

  async function checkBrief(scope) {
    // Exercise the copy fallback without needing clipboard permissions.
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }))
    await click('Copy agent brief')
    const brief = await modal.locator('textarea').inputValue()
    assert(brief.includes('projectId ' + JSON.stringify(scope)))
    assert.match(brief, /record_findings/)
    assert.match(brief, /guidance/)
    assert.match(brief, /profile unchanged/)
    assert.doesNotMatch(brief, /propos|approv/i)
    await click('Close dialog')
  }
  async function checkOldLink(path, tabs) {
    await page.goto(url + '/#' + path + '/proposal')
    await page.locator('#styles').waitFor()
    assert.equal(await page.locator('.style-nav .active').innerText(), 'Profile')
    assert.deepEqual(
      await page.locator('.style-nav a').evaluateAll((links) => links.map((a) => a.ariaLabel)),
      tabs
    )
  }

  await page.goto(url)
  await tab('Global style')
  await tab('References')
  const linkTitle = 'Editorial inspiration'
  const link = 'https://example.invalid/inspiration'
  await page.locator('.ref-drop').waitFor()
  await page.evaluate((link) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', link)
    document.body.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData }))
  }, link)
  await field('url').waitFor()
  assert.equal(await field('url').inputValue(), link)
  await saveRef(linkTitle, 'inspiration', 'Look only at spacing. Do not copy the artwork.')
  const guideTitle = 'Field Notes brand guide'
  const instruction = 'Capture the rules for headlines and abbreviations.'
  await click('Add files')
  await modal
    .locator('input[type=file]')
    .setInputFiles({ name: 'Brand guide.pdf', mimeType: 'application/pdf', buffer: guide })
  await saveRef(guideTitle, 'requirement', instruction)
  await click('View reference')
  await modal.getByRole('img', { name: 'First page' }).evaluate((image) => image.decode())
  await click('Close dialog')
  const pending = await references(null)
  assert.equal(pending.total, 2)
  assert(pending.items.every((r) => r.status === 'new'))
  for (const { id } of pending.items) {
    const [item] = (await references(null, { id })).items
    assert(!item.path && !item.url, 'Unprepared sources should not be handed to the agent.')
  }
  assert.equal((await references(projectId)).total, 0)
  await click('Prepare all')
  await button('Prepare all').waitFor({ state: 'hidden' })
  const prepared = await references(null, { status: 'ready' })
  assert.equal(prepared.total, 2)
  const detail = async (scope, id) => (await references(scope, { id })).items[0]
  const pdf = await detail(null, prepared.items.find((r) => r.title === guideTitle).id)
  const web = await detail(null, prepared.items.find((r) => r.title === linkTitle).id)
  assert.equal(web.url, link)
  assert.equal(web.role, 'inspiration')
  assert.equal(pdf.instructions, instruction)
  assert.deepEqual(await readFile(pdf.path), guide)
  // Only process the local PDF. The link remains prepared but is never fetched.
  const { stdout: text } = await promisify(execFile)('pdftotext', [pdf.path, '-'], { env: runtimeEnv() })
  assert.match(text.replace(/\s+/g, ' '), /Define acronyms on first use/)
  const finding = 'The guide asks for short sentence-case headings and expanded acronyms.'
  await analyze(null, pdf, finding)
  assert.equal((await detail(null, pdf.id)).findings, finding)
  await page.reload()
  await card(guideTitle).waitFor()
  await card(guideTitle).getByText('Findings', { exact: true }).click()
  await card(guideTitle).getByText(finding, { exact: true }).waitFor()
  await shot('references')
  await checkBrief(null)
  await checkOldLink('style', ['Profile', 'References'])
  assert.equal(await page.locator('#styles [name=voice]').inputValue(), globalVoice)
  assert.deepEqual((await store.list()).style, { voice: globalVoice })
  console.log(
    'PASS global guide upload, URL isolation, explicit preparation, PDF extraction, MCP findings and preserved profile'
  )

  await tab('Projects')
  await page.locator('.production').click()
  await tab('Style')
  await tab('References')
  const exampleTitle = 'Product education'
  await click('Use asset')
  await field('fileId').selectOption(asset.id)
  await saveRef(exampleTitle, 'example', 'Use the palette only.')
  await click('Edit reference')
  const direction = 'Adopt the palette and type hierarchy. Keep examples original.'
  await saveRef(exampleTitle, 'example', direction)
  await click('Prepare')
  await button('Prepare').waitFor({ state: 'hidden' })
  const ready = await references(projectId, { status: 'ready' })
  assert.equal(ready.total, 1)
  const local = await detail(projectId, ready.items[0].id)
  assert.equal(local.instructions, direction)
  assert.deepEqual(await readFile(local.path), example)
  await checkBrief(projectId)
  const palette = 'Cream serif titles sit above short instructions on a dark teal field.'
  await analyze(projectId, local, palette)
  await page.reload()
  await card(exampleTitle).getByText('Findings', { exact: true }).click()
  await card(exampleTitle).getByText(palette, { exact: true }).waitFor()
  assert.deepEqual((await store.get(projectId)).style, { privacy: initialPrivacy })
  await checkOldLink('p/' + projectId + '/direction', ['Profile', 'Decisions', 'References'])
  const visuals = 'Use dark teal backgrounds and cream serif headings.'
  await page.locator('#styles [name=visuals]').fill(visuals)
  await click('Save style')
  await page.getByText('Style saved', { exact: true }).waitFor()
  await page.reload()
  assert.equal(await page.locator('#styles [name=visuals]').inputValue(), visuals)
  const style = await ask('project_context', { projectId, scope: 'style' })
  assert.equal(style.effective.visuals, visuals)
  assert.equal(style.effective.voice, globalVoice)
  assert.equal(style.overrides.privacy, initialPrivacy)
  assert.deepEqual((await store.list()).style, { voice: globalVoice })
  await tab('References')
  await card(exampleTitle).waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await shot('mobile')
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await confirm('Prepare again')
  await card(exampleTitle).getByText('Ready for agent').waitFor()
  assert.equal((await detail(projectId, local.id)).findings, undefined)
  await confirm('Remove reference')
  assert.equal((await references(projectId)).total, 0)
  assert.deepEqual(await readFile(await store.path(projectId, asset.id)), example)
  assert.equal((await references(null)).total, 2)
  // Field attachments save with the text and follow the owning style into a production.
  const production = await store.create({
    name: 'Screenshot style',
    projectOnly: true,
    initial: { name: 'Film', mode: 'video' }
  })
  const tile = page.locator('[data-field=visuals]')
  const shots = tile.locator('.style-shot')
  await page.goto(url + '/#style')
  const description = 'Use the light heading against the dark background.'
  await tile.locator('textarea').fill(description)
  await tile
    .locator('input[type=file]')
    .setInputFiles({ name: 'Typography.png', mimeType: 'image/png', buffer: example })
  await tile.getByLabel('Prepare for agent').check()
  await click('Preview Typography.png')
  await modal.getByRole('img').evaluate((img) => img.decode())
  await modal.getByText(description).waitFor()
  await click('Close dialog')
  await click('Save style')
  await tile.getByText('Ready for agent').waitFor()
  await page.reload()
  await shots.getByRole('img').evaluate((img) => img.decode())
  assert.equal(await tile.locator('textarea').inputValue(), description)
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  const projectUrl = url + '/#p/' + production.productionId + '/direction'
  await page.goto(projectUrl)
  await shots.getByText('Global style').waitFor()
  assert.equal(await tile.locator('.shot-remove').count(), 0)
  const note = 'For this project, use the accent shape on the right.'
  await tile.locator('textarea').fill(note)
  await tile.locator('textarea').evaluate((el, base64) => {
    const clipboardData = new DataTransfer()
    clipboardData.items.add(
      new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], 'Accent.png', {
        type: 'image/png'
      })
    )
    el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData }))
  }, example.toString('base64'))
  assert.equal(await shots.count(), 2)
  await tile.evaluate((el, base64) => {
    const dataTransfer = new DataTransfer()
    dataTransfer.items.add(
      new File([Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))], 'Extra.png', {
        type: 'image/png'
      })
    )
    el.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer }))
  }, example.toString('base64'))
  assert.equal(await shots.count(), 3)
  await click('Remove Extra.png')
  assert.equal(await tile.locator('textarea').inputValue(), note)
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.setViewportSize({ width: 1440, height: 960 })
  await tile.screenshot({ path: join(out, 'style-screenshots.png') })
  await click('Save style')
  await page.getByText('Style saved', { exact: true }).waitFor()
  await page.goto(url + '/#p/' + production.id + '/direction')
  await shots.getByText('Project style').waitFor()
  const readStyle = () => ask('project_context', { projectId: production.id, scope: 'style' })
  const result = await readStyle()
  assert.equal(result.effective.visuals, note)
  assert.deepEqual(
    result.screenshots.map((r) => [r.scope, r.field, r.status]),
    [
      ['global', 'visuals', 'ready'],
      ['project', 'visuals', 'new']
    ]
  )
  const readImage = (screenshotId) =>
    client.callTool({
      name: 'project_context',
      arguments: { projectId: production.id, scope: 'style', screenshotId }
    })
  assert.equal((await readImage(result.screenshots[1].id)).isError, true)
  const image = (await readImage(result.screenshots[0].id)).content[1]
  assert.equal(image.type, 'image')
  assert.deepEqual(Buffer.from(image.data, 'base64'), example)
  await page.goto(projectUrl)
  await click('Remove Accent.png')
  await click('Save style')
  await page.getByText('Style saved', { exact: true }).waitFor()
  assert.equal((await readStyle()).screenshots.length, 1)
  assert.equal((await readStyle()).effective.visuals, note)
  console.log(
    'PASS style screenshots, clipboard, scoped inheritance, agent preparation, preview and unlink'
  )
  assert.deepEqual(external, [])
  assert.deepEqual(errors, [])
  console.log(
    'PASS project asset edit, agent guidance, legacy links, manual profile edits and mobile unlink'
  )
} catch (error) {
  if (page) {
    await shot('failure')
    console.error((await page.locator('body').innerText()).slice(-1400))
  }
  throw error
} finally {
  await client?.close()
  await browser?.close()
  server.closeAllConnections()
  server.close()
  await rm(tmp, { recursive: true, force: true })
}
