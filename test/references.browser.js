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

// Produce a synthetic style guide and two independent slides on this machine.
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
  await card(
    'PRODUCT EDUCATION    /    02',
    'Schedule a digest',
    'Pick a delivery time for your weekly summary.'
  )
  const specimen = await frame.screenshot()
  await frame.close()
  return { guide, example, specimen }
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
  const { guide, example, specimen } = await fixtures(context)
  const { id: projectId, folder } = await store.create({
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
    const { id, version, status } = await ask('record_findings', {
      projectId,
      id: ref.id,
      version: ref.version,
      findings
    })
    assert.equal(status, 'analyzed')
    assert.notEqual(version, ref.version)
    return { id, version }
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
  const globalSource = await analyze(null, pdf, finding)
  assert.equal((await detail(null, pdf.id)).findings, finding)
  const globalSummary = 'Apply the writing guide across the library.'
  await ask('propose_style', {
    projectId: null,
    style: { voice: 'Expand acronyms on first use.' },
    summary: globalSummary,
    sources: [globalSource]
  })
  await page.reload()
  await card(guideTitle).waitFor()
  await card(guideTitle).getByText('Findings', { exact: true }).click()
  await card(guideTitle).getByText(finding, { exact: true }).waitFor()
  await shot('references')
  await tab('Proposal')
  await page.getByText(globalSummary, { exact: false }).first().waitFor()
  await confirm('Dismiss proposal')
  assert.equal((await references(null)).proposal, null)
  assert.deepEqual((await store.list()).style, { voice: globalVoice })
  console.log(
    'PASS global guide upload, URL isolation, explicit preparation, PDF extraction, MCP findings and dismissal'
  )

  await tab('Productions')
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
  const samplePath = 'Drafts/Slides/Weekly digest.png'
  await writeFile(join(root, folder, samplePath), specimen)
  const draft = await ask('register_artifact', { projectId, path: samplePath })
  const sourceRef = await analyze(
    projectId,
    local,
    'Cream serif titles sit above short instructions on a dark teal field.'
  )
  const visuals = 'Use dark teal backgrounds, cream serif headings and apricot accents.'
  const privacy = 'Keep account names out of screenshots.'
  const summary = 'Match the approved training deck while preserving our existing privacy rules.'
  await ask('propose_style', {
    projectId,
    style: { visuals, privacy },
    summary,
    sources: [sourceRef],
    specimens: [{ projectId, fileId: draft.fileId }]
  })
  await page.reload()
  await tab('Proposal')
  await page.getByText(summary, { exact: false }).first().waitFor()
  await page.locator('.specimen img').evaluate((image) => image.decode())
  await page.locator('.evidence summary').click()
  await page.getByText('Cream serif titles sit above short instructions on a dark teal field.').waitFor()
  assert.deepEqual((await store.get(projectId)).style, { privacy: initialPrivacy })
  const desktop = page.viewportSize()
  await page.setViewportSize({
    width: desktop.width,
    height: await page.evaluate(() => document.documentElement.scrollHeight)
  })
  await shot('proposal')
  await page.setViewportSize(desktop)
  await tab('Review specimen')
  const specimenImage = page.locator('.rv-frame img')
  await specimenImage.waitFor()
  assert.equal(await specimenImage.getAttribute('src'), '/media/' + projectId + '/' + draft.fileId)
  // This is a slide sample inside a video project. Reviewing it must not change the default mode.
  assert.equal((await store.get(projectId)).mode, 'video')
  await page.getByRole('button', { name: 'Close review' }).click()
  await tab('Style')
  await tab('Proposal')
  await confirm('Approve style')
  await page.locator('#styles').waitFor()
  await page.reload()
  assert.equal(await page.locator('#styles [name=visuals]').inputValue(), visuals)
  const approved = await ask('project_context', { projectId, scope: 'style' })
  assert.equal(approved.effective.visuals, visuals)
  assert.equal(approved.effective.voice, globalVoice)
  assert(approved.overrides.privacy.includes(initialPrivacy))
  assert(approved.overrides.privacy.includes(privacy))
  assert.equal((await references(projectId)).proposal, null)
  assert.deepEqual((await store.list()).style, { voice: globalVoice })
  // The agent replaces a specimen after its proposal. The creator must be
  // able to dismiss that obsolete proposal, but not accidentally approve it.
  await ask('propose_style', {
    projectId,
    style: { visuals: 'Change the heading size.' },
    summary: 'A new title treatment.',
    sources: [sourceRef],
    specimens: [{ projectId, fileId: draft.fileId }]
  })
  await writeFile(join(root, folder, samplePath), example)
  await page.reload()
  await tab('Proposal')
  await page.locator('.warning').filter({ hasText: 'specimen' }).waitFor()
  assert.equal(await button('Approve style').count(), 0)
  await confirm('Dismiss proposal')
  await page.locator('#styles').waitFor()
  assert.equal((await store.get(projectId)).style.visuals, visuals)
  await page.reload()
  console.log('PASS replaced specimen invalidates pending approval')
  await tab('References')
  await card(exampleTitle).waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await shot('mobile')
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await confirm('Prepare again')
  await card(exampleTitle).getByText('Ready for agent').waitFor()
  assert.equal((await detail(projectId, sourceRef.id)).findings, undefined)
  await confirm('Remove reference')
  assert.equal((await references(projectId)).total, 0)
  assert.deepEqual(await readFile(await store.path(projectId, asset.id)), example)
  assert.equal((await references(null)).total, 2)
  assert.deepEqual(external, [])
  assert.deepEqual(errors, [])
  console.log(
    'PASS project asset edit, MCP proposal, draft review, human approval, privacy merge, persistence and mobile unlink'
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
