import { launchBrowser } from './browser-driver.js'
import { runtimeEnv } from '../lib/platform.js'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, rm, readFile, appendFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { start } from '../lib/server.js'
import { nativePlugin } from '../lib/agents.js'
import { python } from './test-platform.js'

const plugin = nativePlugin('storybench-slides')
if (!existsSync(join(plugin, 'tools/build.py'))) {
  throw Error('Missing bundled deck builder.')
}

const exec = promisify(execFile)
const run = (tool, args, options) => exec(tool, args, { env: runtimeEnv(), ...options })
const tmp = await mkdtemp(join(tmpdir(), 'storybench-deck-'))
const root = join(tmp, 'Library')
const out = process.env.STORYBENCH_TEST_OUTPUT || 'test-results'
await mkdir(out, { recursive: true })
const { url, deckOrigin, store, server } = await start(root, 0, { home: tmp })
let browser, page, client
const external = [],
  errors = []

try {
  // Use the plugin's own offline specimen, including the native notes window.
  const { id: projectId, folder } = await store.create({
    name: 'Introducing the workflow',
    template: 'presentation'
  })
  const version = 'Drafts/Slides/Workflow v1'
  await run(
    python,
    [
      '-B',
      join(plugin, 'tools/build.py'),
      join(plugin, 'templates/specimen'),
      '--brand',
      join(plugin, 'templates/brand/brand.json'),
      '--out',
      join(root, folder, version)
    ],
    { cwd: tmp }
  )
  client = new Client({ name: 'deck-review', version: '1' })
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['bin/storybench.js', 'mcp', '--root', root]
    })
  )
  const ask = async (name, args) => {
    const result = await client.callTool({ name, arguments: { projectId, ...args } })
    const text = result.content[0].text
    assert(!result.isError, text)
    return JSON.parse(text)
  }
  const path = version + '/index.html'
  const { fileId } = await ask('register_artifact', { path })
  assert(fileId)
  browser = await launchBrowser()
  const context = await browser.newContext({
    viewport: { width: 1440, height: 940 },
    serviceWorkers: 'block'
  })
  context.setDefaultTimeout(7500)
  context.on('page', (p) => p.on('pageerror', (error) => errors.push(error.message)))
  await context.route('**/*', (route) => {
    const target = route.request().url()
    if ([url, deckOrigin].includes(new URL(target).origin)) return route.continue()
    external.push(target)
    return route.abort()
  })
  page = await context.newPage()
  const click = (name) => page.getByRole('button', { name, exact: true }).first().click()
  const link = (name) => page.getByRole('link', { name, exact: true }).first()
  await page.goto(url)
  await page.locator('.production').click()
  await click('Add beat')
  const beat = {
    title: 'Organise the work',
    body: 'Keep customer materials together.',
    visualIdea: 'Reveal the centre card after the capture step.',
    speakerNotes: 'Pause and invite the audience to name their current tools.'
  }
  for (const [name, value] of Object.entries(beat))
    await page.locator('dialog [name="' + name + '"]').fill(value)
  await click('Save beat')
  await page.locator('dialog').waitFor({ state: 'hidden' })
  const story = await ask('project_context', { scope: 'story' })
  const saved = story.items.find((b) => b.title === beat.title)
  for (const [name, value] of Object.entries(beat)) assert.equal(saved?.[name], value)
  console.log('PASS offline plugin build, MCP registration and human beat handoff')

  await link('Review').click()
  await page.locator('.ga-open').first().click()
  const frame = page.frameLocator('iframe[title="Live deck"]')
  const slide = page.getByLabel('Slide number', { exact: true })
  await slide.fill('3')
  await slide.press('Enter')
  await click('Next stage')
  const anchor = page.locator('.rv-anchor span').filter({ hasText: 'Slide 3 · Stage 2' })
  const reveal = frame.locator('#story [data-story][data-stage="2"]')
  await anchor.waitFor()
  await reveal.waitFor()
  await click('Draw box')
  const target = frame.locator('#story tspan').filter({ hasText: /^Organise$/ })
  const label = await target.boundingBox()
  assert(label)
  const plane = await page.locator('.review-overlay').boundingBox()
  const pad = plane.width * 0.02
  await page.mouse.move(label.x - pad, label.y - pad)
  await page.mouse.down()
  await page.mouse.move(label.x + label.width + pad, label.y + label.height + pad, { steps: 10 })
  await page.mouse.up()
  const text = 'Make the Organise label bolder as this step appears.'
  await page.getByLabel('Feedback', { exact: true }).fill(text)
  await click('Add note')
  await page.locator('.rv-note').waitFor()
  await page.locator('.rv-jump').click()
  await reveal.waitFor()
  await click('Next stage')
  await frame.locator('#story [data-story][data-stage="3"]').waitFor()
  await page.locator('.rv-box').waitFor({ state: 'hidden' })
  await page.locator('.rv-jump').click()
  await reveal.waitFor()
  await anchor.waitFor()
  await page.locator('.rv-box').waitFor()
  const feedback = await ask('project_context', { scope: 'feedback', mode: 'slides', fileId })
  assert.equal(feedback.total, 1)
  const [note] = feedback.items
  assert.equal(note.path, path)
  assert.equal(note.fileId, fileId)
  assert.equal(note.text, text)
  assert.equal(note.slide, 3)
  assert.equal(note.stage, 2)
  assert.equal(note.slideKey, 'story')
  assert.match(note.stageLabel, /Organise/i)
  assert(Math.abs(note.box.x - (label.x - pad - plane.x) / plane.width) < 0.01)
  assert(Math.abs(note.box.y - (label.y - pad - plane.y) / plane.height) < 0.01)
  assert(Math.abs(note.box.w - (label.width + 2 * pad) / plane.width) < 0.01)
  assert(Math.abs(note.box.h - (label.height + 2 * pad) / plane.height) < 0.01)
  await page.evaluate(() => document.fonts.ready)
  await page.evaluate(() => window.scrollTo(0, 0))
  await page.locator('.toast').waitFor({ state: 'hidden' })
  await page.mouse.move(1, 1)
  await page.screenshot({ path: join(out, 'deck-review.png'), fullPage: true, animations: 'disabled' })
  // Keep the text coordinates from the browser to check the CLI PNG independently.
  const labels = await frame
    .locator('#story tspan')
    .filter({ hasText: /^(Gather|Organise|Use)$/ })
    .evaluateAll((nodes) =>
      nodes.map((node) => {
        const { x, y, width, height } = node.getBoundingClientRect()
        return [x / innerWidth, y / innerHeight, width / innerWidth, height / innerHeight]
      })
    )
  assert.equal(labels.length, 3)
  console.log('PASS live reveal, stage-specific box, jump and MCP feedback')

  // Rehearsal must keep the original two-window deck runtime intact, with sync in both directions.
  const [audience] = await Promise.all([context.waitForEvent('page'), link('Rehearse').click()])
  await audience.waitForFunction(() => window.Deck)
  assert.equal(new URL(audience.url()).origin, deckOrigin)
  assert.notEqual(deckOrigin, url)
  const [presenter] = await Promise.all([context.waitForEvent('page'), audience.keyboard.press('n')])
  await presenter.locator('#connection').filter({ hasText: 'Connected' }).waitFor()
  await presenter.locator('#slide-select').selectOption('2')
  await audience.locator('#story.is-active').waitFor()
  await presenter
    .locator('#notes')
    .filter({ hasText: 'Left and Right move through the stages' })
    .waitFor()
  await audience.locator('#story [data-story-stage="2"]').click()
  await presenter.locator('#subnav-label').filter({ hasText: '2 / 3 · Organise it' }).waitFor()
  await presenter.locator('#sub-next').click()
  await audience.locator('#story [data-story][data-stage="3"]').waitFor()
  await audience.keyboard.press('ArrowDown')
  await presenter.locator('#slide-title').filter({ hasText: 'Split' }).waitFor()
  await presenter.close()
  await audience.close()
  console.log('PASS native rehearsal, N presenter notes and two-way navigation')

  await click('Download deck')
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('dialog a[download]').click()
  ])
  assert.equal(download.suggestedFilename(), 'Workflow v1.zip')
  assert.equal(
    new URL(download.url()).searchParams.get('revision'),
    String((await store.get(projectId)).revision)
  )
  const zip = join(tmp, 'workflow.zip')
  await download.saveAs(zip)
  await run(python, [
    '-B',
    '-c',
    `
from pathlib import Path
import sys, zipfile
deck = Path(sys.argv[2])
with zipfile.ZipFile(sys.argv[1]) as archive:
    expected = {str(f.relative_to(deck)): f for f in deck.rglob('*')
                if f.is_file() and f.name != '.built-by-presentation-pipeline'}
    assert set(archive.namelist()) == set(expected), set(archive.namelist()) ^ set(expected)
    for member, file in expected.items():
        assert archive.read(member) == file.read_bytes()
`,
    zip,
    join(root, folder, version)
  ])
  assert.deepEqual(external, [])
  assert.deepEqual(errors, [])
  console.log('PASS complete offline deck ZIP')

  const png = join(tmp, 'marked.png')
  await run(process.execPath, [
    'bin/storybench.js',
    'frame',
    '--root',
    root,
    '--project',
    projectId,
    '--note',
    note.id,
    '--output',
    png
  ])
  const data = await readFile(png)
  assert.equal(data.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  const pixels = await page.evaluate(
    async ({ png, labels, box }) => {
      const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0))
      const image = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
      const { width: w, height: h } = image
      const canvas = new OffscreenCanvas(w, h)
      const ctx = canvas.getContext('2d')
      ctx.drawImage(image, 0, 0)
      const ink = labels.map(([x, y, width, height]) => {
        const rgba = ctx.getImageData(x * w, y * h, width * w, height * h).data
        return Math.min(...rgba.filter((_, i) => i % 4 === 0))
      })
      const edge = ctx.getImageData(box.x * w + 1, (box.y + box.h / 2) * h, 1, 1).data
      return { ink, marked: edge[0] > 220 && edge[1] < 110 && edge[2] < 110 }
    },
    { png: data.toString('base64'), labels, box: note.box }
  )
  assert(pixels.marked, 'Missing annotation at the saved coordinates')
  // Stage two has dark Gather and Organise labels, with Use still faded.
  const [first, second, third] = pixels.ink
  assert(Math.max(first, second) + 50 < third, 'Wrong reveal in PNG: ' + pixels.ink)
  console.log('PASS marked reveal PNG via frame CLI')

  await page.keyboard.press('Escape')
  await click('Publish deck')
  const dialog = page.locator('dialog[open]')
  await dialog.getByText(/includes speaker notes/).waitFor()
  await dialog.getByText('presenter.html', { exact: false }).waitFor()
  await store.update(projectId, { brief: 'New brief while the dialog was open.' })
  await dialog.getByRole('button', { name: /Publish deck/ }).click()
  await dialog.getByText(/Check the updated file list/).waitFor()
  assert.ok(
    !(await store.get(projectId)).files.some((f) => f.sourceId === fileId && f.kind === 'release')
  )
  await dialog.getByRole('button', { name: /Publish deck/ }).click()
  const direct = link('Download ZIP')
  await direct.waitFor()
  const published = (await store.get(projectId)).files.find(
    (f) => f.sourceId === fileId && f.kind === 'release'
  )
  assert.equal(published.path, 'Release/Slides/Workflow v1.zip')
  assert.ok(page.url().endsWith('/release/' + published.id))
  const [delivery] = await Promise.all([page.waitForEvent('download'), direct.click()])
  assert.equal(delivery.suggestedFilename(), 'Workflow v1.zip')
  const staged = join(tmp, 'published.zip')
  await delivery.saveAs(staged)
  assert.deepEqual(await readFile(staged), await readFile(zip))
  assert.deepEqual(errors, [])
  assert.deepEqual(external, [])
  console.log('PASS publish deck to Slides Release and download the complete original ZIP')

  // The thumbnail renderer must not run draft JS or reach the main app.
  const probes = []
  server.on('request', (req) => {
    if (req.url === '/poster-probe') probes.push(req.url)
  })
  await appendFile(
    join(root, folder, version, 'index.html'),
    `<script>document.getElementById('title').remove()</script><img src="${url}/poster-probe" hidden>`
  )
  async function thumbnail() {
    const response = await fetch(url + '/poster/' + projectId + '/' + fileId)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'image/png')
    const bytes = Buffer.from(await response.arrayBuffer())
    assert.equal(bytes.readUInt32BE(16), 683)
    assert.equal(bytes.readUInt32BE(20), 384)
    return bytes
  }
  const [cover, duplicate] = await Promise.all([thumbnail(), thumbnail()])
  assert.deepEqual(duplicate, cover)
  await appendFile(join(root, folder, version, 'deck.css'), '\n#title.is-active {background:lime}')
  assert.notDeepEqual(await thumbnail(), cover)
  assert.deepEqual(probes, [])
  console.log('PASS isolated first-slide thumbnails and cache invalidation after a stylesheet edit')
} catch (error) {
  if (page) {
    await page.screenshot({ path: join(out, 'deck-failure.png'), fullPage: true })
    console.error((await page.locator('body').innerText()).slice(-1200), errors, external)
  }
  throw error
} finally {
  await client?.close()
  await browser?.close()
  server.closeAllConnections()
  server.close()
  await rm(tmp, { recursive: true, force: true })
}
