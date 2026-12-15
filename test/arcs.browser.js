import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { start } from '../lib/server.js'
import { saveArcRound } from '../lib/arc-store.js'
import { captureVideoInput } from '../lib/video-input.js'
import { fixtureClient } from './test-platform.js'
import { launchBrowser } from './browser-driver.js'

const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'storybench-arcs-ui-')))
await fixtureClient(home, 'codex')
const { url, store, server } = await start(path.join(home, 'Library'), 0, {
  home,
  env: { PATH: home },
  listModels: async () => [{ id: 'local-fixture', name: 'Local fixture', default: true }],
  runAgent: async ({ onText, onSession }) => {
    onSession('arcs-browser')
    onText('I can help refine that arc.')
  }
})

function arc(title, summary) {
  return `# ${title}

## TLDR Summary

${summary}

## Open

Start with the model in motion.

## Beats

1. Show **the design choice**.
2. Reveal the result.

## Close

Bring it back to the first image.

## Why this arc

The ending makes the opening easier to understand.
`
}

let browser, page
try {
  const brief = 'Show how the pieces fit together.'
  const project = await store.create({ name: 'The Field Atlas', template: 'walkthrough', brief })
  const folder = store.projectFolder(project.id)
  await mkdir(path.join(folder, 'Source'), { recursive: true })
  const file = path.join(folder, 'Source', 'field-transcript.json')
  await writeFile(file, JSON.stringify({ segments: [] }))
  const transcript = captureVideoInput(folder, 'Source/field-transcript.json', 'json')
  const urlFor = (round = '') => url + '/#p/' + project.id + '/arcs' + (round ? '/' + round : '')
  browser = await launchBrowser()
  page = await browser.newPage({ viewport: { width: 1440, height: 900 }, acceptDownloads: true })
  page.setDefaultTimeout(7500)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  const button = (name) => page.getByRole('button', { name, exact: true })
  const doc = page.locator('.arc-document')
  const field = page.getByLabel('Message agent')
  const waitDraft = (text) =>
    page.waitForFunction(
      (value) => document.querySelector('.agent-composer textarea').value.includes(value),
      text
    )

  await page.goto(urlFor())
  await page.getByRole('heading', { name: 'No story arcs yet' }).waitFor()
  await page.getByRole('link', { name: 'Arcs', exact: true }).waitFor()
  await button('Propose story arcs').click()
  await waitDraft('Propose story arcs')
  assert.match(await field.inputValue(), /Propose story arcs/)
  await button('Close chat').click()

  const first = saveArcRound(folder, project.id, {
    baseRevision: 0,
    name: 'initial-cut',
    model: 'Local fixture',
    inputs: { sources: [], transcript },
    documents: [arc('The first look', 'A compact look at the build.')]
  })
  const newest = saveArcRound(folder, project.id, {
    baseRevision: 1,
    name: 'field-cut',
    model: 'Local fixture',
    parent: first.round.id,
    inputs: { sources: [], transcript },
    documents: [
      arc('Build in reverse', 'Start with the finished build and uncover the steps.'),
      arc('Follow the materials', 'Let each material explain the decision.')
    ]
  })
  await button('Refresh arcs').click()
  await doc.getByRole('heading', { name: 'Build in reverse' }).waitFor()
  assert.match(await page.locator('.arc-options').innerText(), /Let each material explain the decision/)
  await page.locator('.arc-option').filter({ hasText: 'Follow the materials' }).click()
  await doc.getByRole('heading', { name: 'Follow the materials' }).waitFor()
  assert.equal(await doc.locator('li strong').textContent(), 'the design choice')
  if (process.env.STORYBENCH_TEST_OUTPUT)
    await page.screenshot({ path: path.join(process.env.STORYBENCH_TEST_OUTPUT, 'arcs-desktop.png') })
  const downloadWait = page.waitForEvent('download')
  await button('Download .md').click()
  const download = await downloadWait
  assert.equal(download.suggestedFilename(), 'field-cut-arc-B.md')
  assert.match(await readFile(await download.path(), 'utf8'), /Follow the materials/)

  await page.getByLabel('Proposal round').selectOption('#p/' + project.id + '/arcs/' + first.round.id)
  await doc.getByRole('heading', { name: 'The first look' }).waitFor()
  assert.ok(page.url().endsWith('/arcs/' + first.round.id))
  await page.getByLabel('Proposal round').selectOption('#p/' + project.id + '/arcs/' + newest.round.id)
  await page.locator('.arc-option').filter({ hasText: 'Follow the materials' }).click()
  await doc.getByText('Choosing is free.', { exact: true }).waitFor()
  await button('Choose this arc').click()
  await button('Make draft').waitFor()
  const endpoint = url + '/api/arcs/' + project.id
  assert.deepEqual((await (await page.request.get(endpoint)).json()).chosen, {
    round: newest.round.id,
    index: 1
  })
  await page.getByRole('link', { name: 'Edit Story' }).click()
  await page.locator('.brief').getByText(brief).waitFor()
  const beats = page.locator('.beat')
  assert.deepEqual(await beats.locator('.beat-content strong').allTextContents(), [
    'Open',
    'Show the design choice.',
    'Reveal the result.',
    'Close'
  ])
  await beats.nth(1).getByRole('button', { name: 'Move down' }).click()
  await beats.nth(1).getByText('Reveal the result.').waitFor()
  await beats.nth(1).getByRole('button', { name: 'Edit beat' }).click()
  await page.getByLabel('Story or script').fill('Reveal it slowly.')
  await button('Save beat').click()
  await beats.nth(1).getByText('Reveal it slowly.').waitFor()
  await page.getByRole('link', { name: 'Story arcs', exact: true }).click()
  await button('Reapply to Story').click()
  await page.getByRole('heading', { name: 'Replace Story beats?' }).waitFor()
  assert.equal(await page.locator('.arc-preview li').count(), 4)
  await button('Cancel').click()
  assert.equal((await store.get(project.id)).beats[1].body, 'Reveal it slowly.')

  let sends = 0
  let surface
  await page.route('**/api/chat/' + project.id, async (route) => {
    const input = route.request().postDataJSON()
    if (input.action === 'send') {
      sends++
      surface = input.surface
    }
    const response = await route.fetch()
    const result = await response.json()
    const turn = result.delta ?? result.turns?.at(-1)
    if (turn) {
      turn.arcRound = newest.round.id
      turn.workers = [
        {
          role: 'research',
          status: 'Completed',
          provider: 'codex',
          task: 'Review first round',
          finished: true,
          arcRound: first.round.id
        }
      ]
    }
    await route.fulfill({ response, json: result })
  })
  await button('Agent').click()
  await field.fill('Keep this note before the next request.')
  await button('Close chat').click()
  await button('Make draft').click()
  await page.locator('.agent-source').getByText(/Arc B/).waitFor()
  await waitDraft('Make a video draft')
  assert.match(
    await field.inputValue(),
    /^Keep this note before the next request\.\n\nMake a video draft.*Follow the materials/
  )
  assert.equal(sends, 0)
  await page.locator('.arc-more summary').click()
  await doc.getByText('A stronger-model run may cost more and starts only with your approval.').waitFor()
  await button('Explore with a stronger model').click()
  await waitDraft('approval before starting')
  assert.match(await field.inputValue(), /approval before starting/)
  assert.equal(sends, 0)
  await button('Send message').click()
  assert.equal(
    await page.getByRole('link', { name: 'Open revised story arcs' }).getAttribute('href'),
    '#p/' + project.id + '/arcs/' + newest.round.id
  )
  await page.getByRole('link', { name: 'Open story arcs', exact: true }).click()
  await doc.getByRole('heading', { name: 'The first look' }).waitFor()
  assert.deepEqual(surface, {
    page: 'arcs',
    mode: 'video',
    arc: { round: newest.round.id, index: 1, revision: 3 }
  })
  assert.equal(sends, 1)
  await button('Close chat').click()
  await page.getByLabel('Proposal round').selectOption('#p/' + project.id + '/arcs/' + newest.round.id)
  await button('Make draft').waitFor()
  await button('Reapply to Story').click()
  await store.update(project.id, { beats: [{ title: 'Concurrent edit' }] })
  await button('Replace beats').click()
  await page.locator('.toast').filter({ hasText: 'output changed' }).waitFor()
  assert.equal((await store.get(project.id)).beats[0].title, 'Concurrent edit')
  await button('Reapply to Story').click()
  await button('Replace beats').click()
  await page.locator('.toast').filter({ hasText: 'Story beats updated' }).waitFor()
  const applied = await store.get(project.id)
  assert.equal(applied.beats[1].title, 'Show the design choice.')
  assert.equal(applied.brief, brief)
  await page.locator('.arc-option').filter({ hasText: 'Build in reverse' }).click()
  await button('Choose this arc').click()
  assert.equal(await page.getByLabel('Keep my beats').isChecked(), true)
  await button('Choose arc').click()
  await button('Apply to Story').waitFor()
  const kept = await store.get(project.id)
  assert.equal(kept.revision, applied.revision)
  assert.deepEqual(kept.beats, applied.beats)
  await page.locator('.arc-option').filter({ hasText: 'Follow the materials' }).click()
  assert.equal(sends, 1)
  await page.locator('.arc-more summary').click()
  await button('Dismiss arc selection').click()
  await page.locator('.arc-status').filter({ hasText: 'Selection dismissed' }).waitFor()
  assert.deepEqual((await store.get(project.id)).beats, applied.beats)

  await appendFile(file, '\n')
  await button('Refresh arcs').click()
  await page.getByRole('status').filter({ hasText: 'Transcript changed' }).waitFor()
  assert.equal(await button('Choose this arc').isDisabled(), true)
  await page.setViewportSize({ width: 390, height: 844 })
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  await doc.getByRole('heading', { name: 'Follow the materials' }).waitFor()
  if (process.env.STORYBENCH_TEST_OUTPUT)
    await page.screenshot({ path: path.join(process.env.STORYBENCH_TEST_OUTPUT, 'arcs-mobile.png') })
  const sources = ['Source/assembly.mp4', 'Source/details.mp4']
  for (const relative of sources) await writeFile(path.join(folder, relative), 'Synthetic arc input')
  const { revision } = await (await page.request.get(endpoint)).json()
  const visualTitle = 'Track the assembly from loose components to the first finished prototype'
  const visualSummary =
    'Open with the parts spread out on the bench, then follow the visible changes as they are brought together. ' +
    'Return to the matching angle at the end so the viewer can compare the first and last image. ' +
    'Use the wider camera when the close shot hides the other components.'
  const visual = saveArcRound(folder, project.id, {
    baseRevision: revision,
    name: 'visual-cut',
    model: 'Local fixture',
    inputs: { sources: sources.map((relative) => captureVideoInput(folder, relative, 'source')) },
    documents: [arc(visualTitle, visualSummary)]
  })
  await page.goto(urlFor(visual.round.id))
  await doc.getByRole('heading', { name: visualTitle }).waitFor()
  const summary = page.locator('.arc-option .arc-summary')
  assert.equal(await summary.innerText(), visualSummary)
  assert.ok(await summary.evaluate((node) => node.scrollHeight <= node.clientHeight + 1))
  await page
    .locator('.arc-evidence')
    .getByText(/sampled frames and may miss events.*Drafts start muted/)
    .waitFor()
  await doc.locator('.arc-inputs summary').click()
  assert.deepEqual(
    await doc.getByRole('list', { name: 'Source index' }).getByRole('listitem').allTextContents(),
    sources
  )
  assert.deepEqual(errors, [])
  console.log(
    'PASS arc history, comparison, Markdown download, editable Story, preview, stale and kept beats, reapply, dismiss, draft-safe composer, scope, chat link and mobile views'
  )
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  await rm(home, { recursive: true, force: true })
}
