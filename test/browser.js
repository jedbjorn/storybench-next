import { fixturePDF, launchBrowser, codec, movieType } from './browser-driver.js'
import { runtimeEnv } from '../lib/platform.js'
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { start } from '../lib/server.js'
import { fixtureClient } from './test-platform.js'

const tmp = await mkdtemp(join(tmpdir(), 'storybench-browser-')),
  root = join(tmp, 'Studio')
const out = process.env.STORYBENCH_TEST_OUTPUT || 'test-results'
await mkdir(out, { recursive: true })
let videoHandoff
await fixtureClient(tmp, 'codex')
const { url, store, server } = await start(root, 0, {
  home: tmp,
  env: { PATH: tmp },
  listModels: async () => [],
  runAgent: async (input) => {
    videoHandoff = JSON.parse(input.prompt.split('\n')[1])
    input.onText('Reviewed the marked range')
  }
})
let browser, page, client
const shot = async (label) => {
  await page.evaluate(() => document.fonts.ready)
  await page.mouse.move(1, 1)
  await page.screenshot({ path: join(out, label + '.png'), fullPage: true })
}
try {
  browser = await launchBrowser()
  page = await browser.newPage({ viewport: { width: 1440, height: 940 }, acceptDownloads: true })
  page.setDefaultTimeout(5500)
  const errors = []
  page.on('pageerror', (e) => {
    errors.push(e.message)
    console.error(e.message)
  })
  page.on('console', (m) => {
    if (m.type() === 'error') console.error(m.text())
  })
  const $ = (q) => page.locator(q)
  const button = (name) => page.getByRole('button', { name, exact: true }).first()
  const click = (name) => button(name).click()
  const tab = (name) => page.getByRole('link', { name, exact: true }).first().click()
  const fill = (key, value) => $(`[name="${key}"]`).fill(value)
  const wait = (text) => page.getByText(text, { exact: true }).first().waitFor()
  let currentId
  const project = async () => {
    const [, id] = new URL(page.url()).hash.split('/')
    if (id) currentId = id
    return store.get(currentId)
  }
  const file = (name, text) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(text) })
  async function upload(btn, files, kind) {
    await click(btn)
    if (kind) await $('select[name="kind"]').selectOption(kind)
    await $('input[type=file]').setInputFiles(files)
    await click('Add to production')
    await $('dialog').waitFor({ state: 'hidden' })
  }
  await page.goto(url)
  await wait('Start with a template')
  await shot('01-library')
  await tab('Global style')
  await fill('voice', 'Plain language. Use the customer’s terminology.')
  await click('Save style')
  await wait('Style saved')
  await tab('Projects')
  await $('[data-id=walkthrough]').click()
  await fill('name', 'Product education')
  await fill('initialName', 'Smart notifications')
  await fill('brief', 'Show account owners how to set up a weekly digest and verify the first delivery.')
  await click('Create project')
  await wait('Check the result')
  await click('Add beat')
  await fill('title', 'Schedule a digest')
  await fill('body', 'Open notification settings and choose a weekly schedule.')
  await click('Save beat')
  await wait('Schedule a digest')
  await $('.beat').last().getByLabel('Move up').click()
  await page.waitForFunction(
    () => document.querySelector('.beat:last-child strong')?.innerText === 'Next steps'
  )
  await tab('Style')
  await fill('voice', 'Speak to administrators.')
  await click('Save style')
  await wait('Style saved')
  assert.equal((await project()).style.voice, 'Speak to administrators.')
  await tab('Assets')
  await tab('Compare images')
  await button('Add option').waitFor()
  await tab('Assets')
  await upload('Add files', [file('outline.md', 'Key ideas')])
  await page.getByLabel('Find files').fill('RUBBISH')
  await wait('No matching files.')
  await page.getByLabel('Find files').fill('outline')
  await click('Preview outline.md')
  await wait('Key ideas')
  await click('Close dialog')
  await click('Pin to keep')
  await wait('Pinned')
  await tab('Story')
  await click('Edit beat')
  const toggle = $('.beat-resources summary')
  const resource = $('input[name=assets]')
  assert.equal(await resource.isVisible(), false)
  await toggle.click()
  await resource.check()
  assert.match(await toggle.innerText(), /1 selected/)
  await toggle.click()
  await click('Save beat')
  await $('.chip').waitFor()
  await click('Edit beat')
  assert.equal(await resource.isVisible(), false)
  await toggle.click()
  assert(await resource.isChecked())
  await click('Cancel')
  await shot('02-story')
  console.log('PASS profile, production, beats, style override, asset attachment and pin')
  const movie = join(tmp, 'walkthrough-v1.' + movieType)
  const frame = await browser.newPage({ viewport: { width: 1280, height: 720 } })
  await frame.setContent(`<style>body{background:linear-gradient(125deg,#102149,#295297);font:24px/1.5 sans-serif;color:white;margin:77px 95px}h1{font-size:52px;margin:12px 0 42px;letter-spacing:-.03em}.panel{padding:42px;border-radius:20px;background:white;color:#1c2952;box-shadow:0 12px 34px #152857}p{color:#677395;margin:5px 0 32px}strong{background:#dbf8e9;color:#186443;padding:6px 18px;border-radius:100px;float:right;font-size:20px}small{color:#aad9ff;letter-spacing:.16em;font-size:17px;font-weight:bold}.field{background:#f2f5fc;border:2px solid #cad2e9;border-radius:10px;padding:15px 20px;display:inline-block;width:300px;margin-right:15px}.field span{float:right}b{font-size:30px}.cta{background:#3054c7;padding:15px 48px;display:inline-block;border-radius:10px;color:white}</style>
<small>02 &nbsp; / &nbsp; ACCOUNT SETTINGS</small><h1>Choose your weekly digest</h1><div class="panel"><strong>Enabled</strong><b>Email notifications</b><p>Receive a single summary of your team's activity.</p>
<div class="field">Every Friday<span>⌄</span></div><div class="field">09:00 AM<span>⌄</span></div><div class="cta">Save changes</div></div>`)
  const slide = join(tmp, 'schedule.png')
  await frame.screenshot({ path: slide })
  await frame.close()
  execFileSync(
    'ffmpeg',
    [
      '-loglevel',
      'error',
      '-loop',
      '1',
      '-framerate',
      '10',
      '-i',
      slide,
      '-t',
      '5',
      '-threads',
      '2',
      '-c:v',
      ...codec,
      '-crf',
      '12',
      '-b:v',
      '1M',
      '-pix_fmt',
      'yuv420p',
      movie
    ],
    { env: runtimeEnv() }
  )
  await tab('Review')
  await upload('Upload draft', movie)
  await click('Mark start')
  await page.getByLabel('Seek').fill('2')
  await click('Draw box')
  const box = await $('.review-overlay').boundingBox()
  await page.mouse.move(box.x + box.width * 0.096, box.y + box.height * 0.515)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * 0.385, box.y + box.height * 0.673, { steps: 10 })
  await page.mouse.up()
  await page.getByLabel('Feedback', { exact: true }).fill('Hold on the day selector a little longer.')
  const mac = process.platform === 'darwin'
  assert.equal(await $('.rv-submit span').innerText(), mac ? '⌘ + Enter' : 'Ctrl + Enter')
  await page.getByLabel('Feedback', { exact: true }).press(mac ? 'Meta+Enter' : 'Control+Enter')
  await $('.rv-note').waitFor()
  await $('.rv-jump').click()
  const note = (await project()).notes[0]
  assert(note.box.w > 0.2 && note.end === 2 && note.time === 0)
  await click('Agent')
  await page.locator('.agent-source').filter({ hasText: '0:00–0:02 · Box · Feedback' }).waitFor()
  await page.getByLabel('Message agent').fill('Address this comment.')
  await click('Send message')
  await page.getByText('Reviewed the marked range').waitFor()
  assert.equal(videoHandoff.feedback.id, note.id)
  assert.equal(videoHandoff.feedback.text, note.text)
  assert.equal(videoHandoff.draft.end, 2)
  assert.deepEqual(videoHandoff.draft.box, note.box)
  await click('Close chat')
  console.log('PASS video range, box and active feedback attached to the sidebar turn')
  // The agent reads the very note just created through the browser.
  client = new Client({ name: 'browser-handoff', version: '1' })
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ['bin/storybench.js', 'mcp', '--root', root]
    })
  )
  const ask = async (name, args) => {
    const r = await client.callTool({ name, arguments: args })
    assert(!r.isError, r.content[0].text)
    return JSON.parse(r.content[0].text)
  }
  const pid = (await project()).id
  const feedback = await ask('project_context', { projectId: pid, scope: 'feedback' })
  assert.equal(feedback.items[0].text, note.text)
  assert.deepEqual(feedback.items[0].box, note.box)
  assert.equal(feedback.items[0].path, 'Drafts/Video/walkthrough-v1.' + movieType)
  await $('video').evaluate(
    (v) => v.readyState >= 2 || new Promise((resolve) => (v.onloadeddata = resolve))
  )
  await $('.toast').waitFor({ state: 'hidden' })
  await shot('03-review')
  const marked = join(tmp, 'marked.png')
  execFileSync(process.execPath, [
    'bin/storybench.js',
    'frame',
    '--root',
    root,
    '--project',
    pid,
    '--note',
    note.id,
    '--output',
    marked
  ])
  assert.equal((await readFile(marked)).subarray(1, 4).toString(), 'PNG')
  await click('Mark addressed')
  await wait('Addressed')
  assert.equal((await project()).notes[0].resolved, false)
  assert.equal((await project()).notes[0].addressed, true)
  await click('Request changes again')
  await button('Mark addressed').waitFor()
  assert.equal((await project()).notes[0].addressed, false)
  await click('Resolve')
  await click('Resolved')
  await click('Reopen')
  await click('Open')
  await $('.rv-jump').waitFor()
  // Simulate the agent delivering a second cut on disk and notifying MCP.
  const version = 'Drafts/Video/walkthrough-v2.' + movieType
  await writeFile(join(root, (await project()).folder, version), await readFile(movie))
  await ask('register_artifact', { projectId: pid, path: version })
  await button('Library changed · Refresh').click({ timeout: 11000 })
  await page.waitForFunction(
    () => document.querySelectorAll('select[aria-label="Draft version"] option').length === 2
  )
  // Our original version is still selected. Switching versions must not move any feedback.
  await page.getByLabel('Draft version').selectOption({ index: 0 })
  await $('.rv-note').waitFor({ state: 'detached' })
  assert.equal(await $('.rv-note').count(), 0)
  await page.getByLabel('Draft version').selectOption({ index: 1 })
  await $('.rv-note').waitFor()
  await page.getByLabel('Draft version').selectOption({ index: 0 })
  await $('.rv-note').waitFor({ state: 'detached' })
  await click('Edit details')
  await $('dialog [name=title]').fill('Weekly digest')
  await $('dialog [name=format]').selectOption('long')
  await $('dialog [name=tags]').fill('Tutorial, setup')
  await $('dialog [name=previousId]').selectOption({ index: 1 })
  await click('Save changes')
  await tab('Previous version')
  await $('.ga-retired').waitFor()
  assert.equal(await $('.rv-note').count(), 0)
  await tab('Next version')
  await page.locator('.rv-versions').filter({ hasText: 'Weekly digest' }).waitFor()
  await wait('From walkthrough-v1.' + movieType)
  assert.equal(await $('.rv-box, .rv-markers button').count(), 0)
  await page.getByLabel('Seek').fill('3')
  await $('.rv-jump').click()
  assert.equal(await page.getByLabel('Seek').inputValue(), '3')
  await click('Agent')
  await page.locator('.agent-source').filter({ hasText: 'Weekly digest · Feedback' }).waitFor()
  await click('Close chat')
  await click('Resolve')
  await $('.rv-note').waitFor({ state: 'detached' })
  assert.equal((await project()).notes[0].resolved, true)
  assert.equal(await $('.tabs em').count(), 0)
  console.log('PASS video range, rectangle, addressed, resolve, reopen, linked draft history')
  await click('Close review')
  await $('.production-menu summary').click()
  await click('Create companion slide deck')
  await click('Create companion')
  await wait('Smart notifications · Slide deck')
  await tab('Review')
  await wait('Review a slide deck')
  const deck = await browser.newPage()
  await deck.setContent(
    '<style>@page{size:11in 6in;margin:1in}h1{font:64px sans-serif;color:#14264e;break-after:page}</style><h1>Choose a schedule</h1><h1>Check the result</h1>'
  )
  const pdf = await fixturePDF(deck, { preferCSSPageSize: true })
  await deck.close()
  // Hold the page count until we have observed the loading controls.
  let resumePDF
  const waiting = new Promise((resume) => (resumePDF = resume))
  await page.route(/\/pdf\/[^/]+\/[^/]+$/, async (route) => {
    await waiting
    await route.continue()
  })
  await upload('Upload draft', [{ name: 'Walkthrough.pdf', buffer: pdf, mimeType: 'application/pdf' }])
  try {
    assert(await button('Next slide').isDisabled())
    assert(await button('Previous slide').isDisabled())
  } finally {
    resumePDF()
  }
  await click('Next slide')
  await page.getByLabel('Feedback', { exact: true }).fill('Add a link to the documentation.')
  await click('Add note')
  await $('.rv-note').waitFor()
  assert.equal((await project()).notes.at(-1).slide, 2)
  await $('.rv-frame img').waitFor()
  await shot('04-slides')
  await click('Copy to Release')
  await $('dialog .primary').click()
  await wait('Added to Release')
  await click('Close review')
  await tab('Story')
  await wait('Schedule a digest')
  await tab('Release')
  await upload('Add files', [file('summary.txt', 'Final notes')])
  for (const b of await $('input[name=pick]').all()) await b.check()
  await click('ZIP selected (2)')
  const download = page.waitForEvent('download')
  await $('dialog a[download]').click()
  const d = await download
  assert.equal((await readFile(await d.path())).subarray(0, 2).toString(), 'PK')
  await click('Close dialog')
  console.log('PASS companion deck, real PDF page annotation and ZIP delivery')
  await tab('Assets')
  await upload('Add files', file('scratch.txt', 'temporary'), 'work')
  await $('.rail-settings summary').click()
  await tab('Storage')
  await fill('workDays', '0')
  await click('Save retention')
  await wait('Retention settings saved')
  await click('Review cleanup')
  await click('Delete files')
  await wait('No files eligible for cleanup.')
  assert(!(await project()).files.find((f) => f.kind === 'work'))
  assert.equal((await project()).files.length, 4)
  assert.equal((await store.get(pid)).files.length, 3)
  await tab('Connect agents')
  await wait('OpenCode')
  await tab('Projects')
  await $('.production').click()
  await page.getByLabel('Find files').waitFor()
  await tab('Story')
  await wait('Schedule a digest')
  await page.reload()
  await wait('Schedule a digest')
  await tab('History')
  await $('.timeline').waitFor()
  await page.setViewportSize({ width: 390, height: 840 })
  await tab('Story')
  await $('.beat').first().waitFor()
  await shot('05-mobile')
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await page.setViewportSize({ width: 1280, height: 800 })
  await tab('All projects')
  await $('.production').waitFor()
  await click('New project')
  await $('.production-options summary').click()
  await $('dialog [name=template]').selectOption('youtube')
  await fill('name', 'Inside the studio')
  await click('Create project')
  await wait('The hook')
  // Register two local options, inspecting them without any request to the external editor.
  const network = []
  page.on('request', (req) => {
    if (!req.url().startsWith(url + '/')) network.push(req.url())
  })
  const video = await project()
  const editUrl = 'https://www.canva.com/design/SAMPLE/edit'
  const draw = (
    bg,
    fg,
    t,
    position
  ) => `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">
 <rect width="1280" height="720" fill="${bg}"/><circle cx="${position}" cy="358" r="290" fill="${fg}"/>
 <g fill="${bg}"><path d="M${position - 150} 285h300v215h-300Z"/><rect x="${position - 150}" y="218" width="300" height="42" transform="rotate(-14 ${position - 150} 260)"/></g>
 <path d="M${position - 30} 335l86 57-86 57Z" fill="${fg}"/>
 <g font-family="DejaVu Sans" font-weight="bold" fill="${fg}" transform="translate(${position > 600 ? 58 : 690},0)"><text y="204" font-size="32" letter-spacing="9">STUDIO LOG</text><text y="339" font-size="112">${t}</text><text y="465" font-size="112">STUDIO</text><path d="M0 520h490v10H0Z"/></g></svg>`
  await writeFile(
    join(root, video.folder, 'Assets', 'proof-a.svg'),
    draw('#262139', '#feb359', 'INSIDE', 933)
  )
  await writeFile(
    join(root, video.folder, 'Assets', 'proof-b.svg'),
    draw('#c0ecf4', '#132a68', 'MY', 341)
  )
  const a = await ask('register_artifact', {
    projectId: video.id,
    path: 'Assets/proof-a.svg',
    option: { title: 'Inside the studio', page: 1, editUrl: editUrl + '?source=example' }
  })
  await tab('Assets')
  await tab('Compare images')
  await click('Add option')
  await fill('title', 'My studio')
  await click('Save option')
  await wait('My studio')
  await click('168 px')
  assert.equal((await $('.proof img').first().boundingBox()).width, 168)
  await click('320 px')
  assert.equal((await $('.proof img').first().boundingBox()).width, 320)
  await click('Fit')
  await click('Choose')
  await button('Selected').waitFor()
  const choices = await ask('project_context', { projectId: video.id, scope: 'options' })
  assert.equal(choices.choice, a.fileId)
  assert.equal(choices.total, 2)
  assert.equal(await $('a[target=_blank]').getAttribute('href'), editUrl)
  await tab('All projects')
  await $('.resume').click()
  await button('Selected').waitFor()
  await page.reload()
  await button('Selected').waitFor()
  await click('Enlarge My studio')
  await click('Close dialog')
  await shot('07-compare')
  assert.deepEqual(network, [])
  console.log('PASS offline comparison, size previews, edit link, saved comparison and MCP handoff')

  await tab('All projects')
  await $('.production').nth(1).waitFor()
  await shot('06-projects')
  assert.deepEqual(errors, [])
  console.log('PASS cleanup, agent settings, persistence, mobile layout and second project')
} catch (err) {
  if (page) {
    await shot('failure')
    console.error((await page.locator('body').innerText()).slice(-900))
  }
  throw err
} finally {
  await client?.close()
  await browser?.close()
  server.closeAllConnections()
  server.close()
  await rm(tmp, { recursive: true, force: true })
}
