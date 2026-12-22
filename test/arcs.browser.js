import assert from 'node:assert/strict'
import { appendFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { start } from '../lib/server.js'
import { saveArcRound } from '../lib/arc-store.js'
import { captureVideoInput } from '../lib/video-input.js'
import { fixtureClient } from './test-platform.js'
import { launchBrowser } from './browser-driver.js'

const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'storybench-arcs-ui-')))
await fixtureClient(home, 'codex')
let deck
const { url, store, server } = await start(path.join(home, 'Library'), 0, {
  home,
  env: { PATH: home },
  listModels: async () => [{ id: 'local-fixture', name: 'Local fixture', default: true }],
  runAgent: async ({ onText, onSession, mcp, prompt }) => {
    onSession('arcs-browser')
    if (mcp.env.STORYBENCH_CHAT_MODE === 'slides') {
      assert.match(prompt, /Show the finished model first/)
      const client = new Client({ name: 'deck-test', version: '1' })
      try {
        await client.connect(new StdioClientTransport(mcp))
        const names = (await client.listTools()).tools.map((tool) => tool.name)
        assert.ok(names.includes('story_options'))
        assert.ok(!names.includes('video_arcs') && !names.includes('update_project'))
        const options = async (args) => {
          const result = await client.callTool({
            name: 'story_options',
            arguments: { projectId: deck.id, ...args }
          })
          assert.ok(!result.isError, result.content[0]?.text)
          return JSON.parse(result.content[0].text)
        }
        const { revision } = await options({})
        await options({
          baseRevision: revision,
          documents: [
            arc('A guided tour', 'Work through each component.'),
            arc('Questions first', 'Open with the question the deck answers.')
          ]
        })
      } finally {
        await client.close()
      }
    }
    onText('I can help refine that story.')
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
  const project = await store.create({
    name: 'Studio builds',
    projectOnly: true,
    initial: { name: 'The Field Atlas', mode: 'video', template: 'walkthrough', brief }
  })
  const folder = store.projectFolder(project.id)
  await mkdir(path.join(folder, 'Source'), { recursive: true })
  const file = path.join(folder, 'Source', 'field-transcript.json')
  await writeFile(file, JSON.stringify({ segments: [] }))
  const transcript = captureVideoInput(folder, 'Source/field-transcript.json', 'json')
  const urlFor = (round = '') => url + '/#p/' + project.id + '/story' + (round ? '/' + round : '')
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

  const showOptions = () => page.getByRole('button', { name: /Proposed options/ }).click()
  const select = (title) => page.locator('.arc-option').filter({ hasText: title }).click()
  const collapsed = () => page.locator('[data-arc=toggle][aria-expanded=false]').waitFor()
  await page.goto(urlFor().replace('/story', '/arcs'))
  await page.getByRole('heading', { name: 'Proposed options' }).waitFor()
  assert.ok(page.url().endsWith('/story'))
  assert.equal(await page.getByRole('link', { name: 'Arcs', exact: true }).count(), 0)
  await button('Suggest story options').click()
  await waitDraft('Suggest story options')
  assert.match(await field.inputValue(), /Suggest story options/)
  await button('Close chat').click()

  assert.equal(await page.getByRole('navigation', { name: 'Story format' }).count(), 0)
  await page.getByLabel('Suggest options for').selectOption('both')
  await button('Suggest story options').click()
  await waitDraft('three separate plans')
  await field.fill('')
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
  await button('Refresh story options').click()
  await button('Compare').click()
  assert.equal(await page.locator('.arc-comparison th').count(), 2)
  assert.equal(await page.locator('.arc-comparison li').count(), 4)
  await button('Close comparison').click()
  assert.match(await page.locator('.arc-options').innerText(), /Let each material explain the decision/)
  await page.locator('.arc-option').filter({ hasText: 'Follow the materials' }).click()
  await doc.getByRole('heading', { name: 'Follow the materials' }).waitFor()
  assert.equal(await doc.locator('li strong').textContent(), 'the design choice')
  if (process.env.STORYBENCH_TEST_OUTPUT)
    await page.screenshot({ path: path.join(process.env.STORYBENCH_TEST_OUTPUT, 'arcs-desktop.png') })
  await page.locator('.arc-more summary').click()
  const downloadWait = page.waitForEvent('download')
  await button('Download .md').click()
  const download = await downloadWait
  assert.equal(download.suggestedFilename(), 'field-cut-option-B.md')
  assert.match(await readFile(await download.path(), 'utf8'), /Follow the materials/)

  await page.getByLabel('Proposal round').selectOption('#p/' + project.id + '/story/' + first.round.id)
  await doc.getByRole('heading', { name: 'The first look' }).waitFor()
  assert.ok(page.url().endsWith('/story/' + first.round.id))
  await page.getByLabel('Proposal round').selectOption('#p/' + project.id + '/story/' + newest.round.id)
  await page.locator('.arc-option').filter({ hasText: 'Follow the materials' }).click()
  await button('Use these beats').waitFor()
  await button('Use these beats').click()
  await collapsed()
  const endpoint = url + '/api/arcs/' + project.id
  assert.deepEqual((await (await page.request.get(endpoint)).json()).chosen, {
    round: newest.round.id,
    index: 1
  })
  await collapsed()
  await page.locator('.story-notes summary').click()
  await page.locator('.brief').getByText(brief).waitFor()
  const beats = page.locator('.beat')
  const editBeat = async (text) => {
    await beats.nth(1).getByRole('button', { name: 'Edit beat' }).click()
    await page.getByLabel('Story or script').fill(text)
    await button('Save beat').click()
    await beats.nth(1).getByText(text).waitFor()
  }
  assert.deepEqual(await beats.locator('.beat-content strong').allTextContents(), [
    'Open',
    'Show the design choice.',
    'Reveal the result.',
    'Close'
  ])
  await beats.nth(1).getByRole('button', { name: 'Move down' }).click()
  await beats.nth(1).getByText('Reveal the result.').waitFor()
  await editBeat('Reveal it slowly.')
  await showOptions()
  await select('Follow the materials')
  await button('Reapply beats').click()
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
  await waitDraft('Make a new video draft')
  await editBeat('Reveal one layer at a time.')
  await collapsed()
  await showOptions()
  await select('Follow the materials')
  assert.doesNotMatch(await page.locator('.agent-source').innerText(), /Option B/)
  assert.match(
    await field.inputValue(),
    /^Keep this note before the next request\.\n\nMake a new video draft.*latest edits/
  )
  assert.equal(sends, 0)
  await field.fill('')
  await button('Discuss').click()
  await waitDraft('Let’s discuss')
  await page
    .locator('.agent-source')
    .getByText(/Option B/)
    .waitFor()
  await button('Refine').click()
  await waitDraft('refined version')
  await page.locator('.arc-more summary').click()
  await doc.getByText('A stronger-model run may cost more and starts only with your approval.').waitFor()
  await button('Explore with a stronger model').click()
  await waitDraft('approval before starting')
  assert.match(await field.inputValue(), /approval before starting/)
  const unsent = await field.inputValue()
  await editBeat('Reveal a final detail.')
  await collapsed()
  await showOptions()
  await select('Build in reverse')
  assert.match(await page.locator('.agent-source').innerText(), /Option B/)
  const sibling = await store.createOutput(project.id, { name: 'A different story', mode: 'video' })
  await page.goto(url + '/#p/' + sibling.id + '/story')
  await page.getByRole('heading', { name: sibling.name, exact: true }).waitFor()
  assert.equal(await field.inputValue(), '')
  assert.doesNotMatch(await page.locator('.agent-source').innerText(), /Option B/)
  await page.goto(urlFor())
  await collapsed()
  await waitDraft('approval before starting')
  assert.equal(await field.inputValue(), unsent)
  assert.match(await page.locator('.agent-source').innerText(), /Option B/)
  assert.equal(sends, 0)
  await button('Send message').click()
  assert.equal(
    await page.getByRole('link', { name: 'Open proposed options' }).getAttribute('href'),
    '#p/' + project.id + '/story/' + newest.round.id
  )
  await page.getByRole('link', { name: 'Open story options', exact: true }).click()
  await doc.getByRole('heading', { name: 'The first look' }).waitFor()
  assert.deepEqual(surface, {
    page: 'story',
    mode: 'video',
    arc: { round: newest.round.id, index: 1, revision: 3 }
  })
  assert.equal(sends, 1)
  await button('Close chat').click()
  await page.getByLabel('Proposal round').selectOption('#p/' + project.id + '/story/' + newest.round.id)
  await button('Make draft').waitFor()
  await button('Reapply beats').click()
  await store.update(project.id, { beats: [{ title: 'Concurrent edit' }] })
  await button('Replace beats').click()
  await page.locator('.toast').filter({ hasText: 'production changed' }).waitFor()
  assert.equal((await store.get(project.id)).beats[0].title, 'Concurrent edit')
  await collapsed()
  await showOptions()
  await select('Follow the materials')
  await button('Reapply beats').click()
  await button('Replace beats').click()
  await page.locator('.toast').filter({ hasText: 'Story beats updated' }).waitFor()
  const applied = await store.get(project.id)
  assert.equal(applied.beats[1].title, 'Show the design choice.')
  assert.equal(applied.brief, brief)
  await collapsed()
  await showOptions()
  await select('Build in reverse')
  await page.locator('.arc-more summary').click()
  await button('Use sources only').click()
  await page.getByRole('dialog').getByRole('button', { name: 'Use sources only' }).click()
  await collapsed()
  const kept = await store.get(project.id)
  assert.equal(kept.revision, applied.revision)
  assert.deepEqual(kept.beats, applied.beats)
  await showOptions()
  assert.equal(sends, 1)
  await button('Clear choice').click()
  await collapsed()
  assert.deepEqual((await store.get(project.id)).beats, applied.beats)

  await appendFile(file, '\n')
  await showOptions()
  await select('Follow the materials')
  await button('Refresh story options').click()
  await page.getByRole('status').filter({ hasText: 'Transcript changed' }).waitFor()
  assert.equal(await button('Use these beats').isDisabled(), true)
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
  await button('Restore previous beats').click()
  await button('Restore beats').click()
  await beats.first().getByText('Concurrent edit').waitFor()
  await collapsed()
  await page.setViewportSize({ width: 1440, height: 900 })
  const series = await store.create({ name: 'Series', mode: 'video', template: 'youtube' })
  const seriesFolder = store.projectFolder(series.id)
  await writeFile(path.join(seriesFolder, 'Source', 'one.mp4'), 'synthetic video')
  const one = arc('Miniatures', 'Two quick builds.')
  const pair = one.replace(
    '## Why this arc',
    one.slice(one.indexOf('## Open'), one.indexOf('## Why this arc')) + '## Why this arc'
  )
  const plans = {
    baseRevision: 0,
    name: 'series',
    model: 'fixture',
    inputs: { sources: [captureVideoInput(seriesFolder, 'Source/one.mp4', 'source')] },
    documents: [pair, arc('Single', 'One short.'), arc('Alternate', 'Another short.')]
  }
  saveArcRound(seriesFolder, series.id, { ...plans, storyFormat: 'short' })
  const seriesUrl = url + '/#p/' + series.id + '/story'
  await page.goto(seriesUrl)
  await page.getByRole('heading', { name: /Story beats for shorts/ }).waitFor()
  assert.equal(await page.getByRole('navigation', { name: 'Story format' }).count(), 0)
  assert.equal(await beats.count(), 0)
  await button('Compare').click()
  await page.locator('.arc-comparison').getByText('Short 2 · Opening').waitFor()
  await button('Close comparison').click()
  await select('Miniatures')
  await button('Use these beats').click()
  await collapsed()
  await page.getByRole('heading', { name: 'Short 2', exact: true }).waitFor()
  assert.equal(await beats.count(), 8)
  await editBeat('Just for shorts.')
  await button('Make draft').click()
  await page.locator('dialog select[name=episode]').selectOption('2')
  await button('Prepare message').click()
  await waitDraft('Draft only Short 2')
  await field.fill('')
  await button('Close chat').click()
  saveArcRound(seriesFolder, series.id, { ...plans, documents: [arc('Feature', 'A longer story.')] })
  await page.goto(seriesUrl)
  await select('Feature')
  await button('Use these beats').click()
  await collapsed()
  await page.getByRole('link', { name: 'Shorts', exact: true }).click()
  await beats.nth(1).getByText('Just for shorts.').waitFor()
  assert.equal(await beats.count(), 8)
  await page.getByRole('link', { name: 'Long videos', exact: true }).click()
  await page.locator('.arc-formats [aria-current="page"]').filter({ hasText: 'Long videos' }).waitFor()
  assert.equal(await beats.count(), 4)
  assert.equal((await store.get(series.id)).shortBeats[1].body, 'Just for shorts.')

  const picks = await store.create({ name: 'Picks', mode: 'video', template: 'youtube' })
  const picksFolder = store.projectFolder(picks.id)
  await writeFile(path.join(picksFolder, 'Source', 'one.mp4'), 'synthetic video')
  saveArcRound(picksFolder, picks.id, {
    ...plans,
    inputs: { sources: [captureVideoInput(picksFolder, 'Source/one.mp4', 'source')] },
    documents: [arc('Alpha', 'One.'), arc('Beta', 'Two.'), arc('Gamma', 'Three.')]
  })
  await page.goto(url + '/#p/' + picks.id + '/story')
  const pick = (letter) => page.getByLabel('Pick option ' + letter, { exact: true })
  await pick('C').check()
  await button('Use 1 option').waitFor()
  await pick('A').check()
  if (process.env.STORYBENCH_TEST_OUTPUT)
    await page.screenshot({ path: path.join(process.env.STORYBENCH_TEST_OUTPUT, 'arcs-pick.png') })
  await button('Use 2 options').click()
  await collapsed()
  await page.getByRole('heading', { name: 'Video 2', exact: true }).waitFor()
  assert.equal(await beats.count(), 8)
  await showOptions()
  assert.equal(await page.locator('.arc-selected').count(), 2)
  for (const letter of ['A', 'B', 'C']) await pick(letter).check()
  await button('Use 3 options').click()
  assert.equal(await page.locator('.arc-preview li').count(), 12)
  await button('Replace beats').click()
  await page.getByRole('heading', { name: 'Video 3', exact: true }).waitFor()
  assert.equal(await beats.count(), 12)

  deck = await store.create({
    name: 'Designs',
    projectOnly: true,
    initial: {
      name: 'Model deck',
      mode: 'slides',
      template: 'blank',
      brief: 'Show the finished model first.'
    }
  })
  await page.goto(url + '/#p/' + deck.id + '/story')
  await button('Suggest story options').click()
  await waitDraft('deck structures')
  await button('Send message').click()
  await page.locator('.arc-option').filter({ hasText: 'A guided tour' }).waitFor()
  await page.getByRole('link', { name: 'Open proposed options' }).click()
  await doc.getByRole('heading', { name: 'A guided tour' }).waitFor()
  await button('Close chat').click()
  assert.equal((await store.get(deck.id)).beats.length, 0)
  await button('Use these beats').click()
  await collapsed()
  assert.equal((await store.get(deck.id)).beats.length, 4)
  await button('Make draft').click()
  await waitDraft('Make a new slide deck draft')
  assert.deepEqual(errors, [])
  console.log(
    'PASS Story options, deck proposals from a brief, history, comparison, download, editing, scoped chat, stale inputs, restoration and mobile views'
  )
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  await rm(home, { recursive: true, force: true })
}
