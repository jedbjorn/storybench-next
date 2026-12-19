import { launchBrowser } from './browser-driver.js'
import { mkdtemp, mkdir, rm, realpath } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { start } from '../lib/server.js'
import { clientName, fixtureClient } from './test-platform.js'
import { checkChatLeads } from './chat-leads.js'

// Exercise the entire UI and real project-bound stdio MCP. No subscription or external traffic.
const home = await realpath(await mkdtemp(path.join(tmpdir(), 'Storybench sidebar ')))
const out = process.env.STORYBENCH_TEST_OUTPUT || 'test-results'
await mkdir(out, { recursive: true })
for (const x of ['codex', 'opencode', 'claude']) await fixtureClient(home, x)
const turns = []
let browser, page, openCompaction
const compactionGate = new Promise((resolve) => (openCompaction = resolve))
async function runAgent(input) {
  const { onSession, onText, approve, signal } = input
  if (input.compact) {
    await compactionGate
    return { after: 24000 }
  }
  if (input.prompt.endsWith('Remember this')) {
    onSession('fixture-compaction')
    input.onContext(230000)
    return onText('Noted')
  }
  if (input.prompt.endsWith('After the break')) return onText('Welcome back')
  if (input.prompt.endsWith('Test default permissions')) {
    onText((await approve({ title: 'Run a tool?', detail: 'fixture' })) ? 'Tool allowed' : 'Blocked')
    return
  }
  turns.push(input)
  onSession('fixture-' + clientName(input.executable))
  if (input.prompt.endsWith('Stop this')) return delay(60000, null, { signal })
  if (turns.length === 1) {
    onText('The second reveal shows Fern Pass.')
    const ok = await approve({
      title: 'Read the marked frame?',
      detail: 'surface_frame · slide 2, stage 2'
    })
    onText(ok ? ' I’ll keep the route visible and bring the label in a beat later.' : ' Declined.')
  } else if (turns.length === 2) {
    const ok = await approve({ title: 'Change files?', detail: 'test action' })
    onText(ok ? 'Allowed' : 'Declined')
  } else onText('Received selection')
}
const { url, store, server } = await start(path.join(home, 'Library'), 0, {
  home,
  env: { PATH: home },
  listModels: async ({ executable }) =>
    clientName(executable) === 'codex' ? [{ id: 'gpt-6.2-sol', efforts: ['high', 'low'] }] : [],
  runAgent
})
try {
  const sample = await store.createSample()
  const other = await store.createOutput(sample.id, {
    name: 'Other production',
    mode: 'video',
    template: 'walkthrough'
  })
  browser = await launchBrowser()
  page = await browser.newPage({ viewport: { width: 1440, height: 920 } })
  page.setDefaultTimeout(7500)
  const errors = []
  page.on('pageerror', (e) => {
    errors.push(e.message)
    console.error(e.message)
  })
  const button = (name) => page.getByRole('button', { name, exact: true }).first()
  const click = (name) => button(name).click()
  const tab = (name) => page.getByRole('link', { name, exact: true }).first().click()
  const field = page.getByLabel('Message agent')
  const permissions = page.getByRole('checkbox', { name: 'Ask each time', exact: true })
  const ask = async (text) => {
    await field.fill(text)
    await click('Send message')
  }
  const label = (selector) => page.locator('.agent-source').filter({ hasText: selector }).waitFor()
  const done = () => button('Stop agent').waitFor({ state: 'hidden' })
  const permissionTest = await store.create({ name: 'Permissions check', template: 'blank' })
  await page.goto(url + '/#p/' + permissionTest.id + '/story')
  await click('Agent')
  const intro = page.locator('.agent-intro')
  await intro.getByText('Allow all', { exact: true }).waitFor()
  assert.match(await intro.innerText(), /edit files, run commands and share data without another prompt/)
  await click('Chat settings')
  assert.equal(await permissions.isChecked(), false)
  await click('Close settings')
  await ask('Test default permissions')
  await page.getByText('Tool allowed', { exact: true }).waitFor()
  await done()
  await click('New chat')
  await ask('Remember this')
  await page.getByText('Noted', { exact: true }).waitFor()
  await done()
  // Simulate a 21-minute idle on a large Codex session.
  const history = new DatabaseSync(path.join(home, '.local/state/storybench-next/chats.sqlite'))
  history.prepare('UPDATE chat_context SET idle=idle-?').run(21 * 60000)
  history.close()
  await ask('After the break')
  const line = page.locator('.agent-compaction:not([hidden])')
  await page.locator('.agent-compaction[data-state=running]').waitFor()
  await page.locator('.agent-progress[data-state=compacting]').waitFor()
  assert.equal(await line.innerText(), 'Compacting after 21 min idle…')
  assert.equal(await page.locator('.agent-progress b').innerText(), 'Compacting conversation')
  await page.screenshot({ path: path.join(out, 'chat-compacting.png') })
  openCompaction()
  await page.getByText('Welcome back', { exact: true }).waitFor()
  await done()
  await page.locator('.agent-compaction[data-state=done]').waitFor()
  assert.equal(await line.innerText(), 'Compacted after 21 min idle · 230k → 24k tokens')
  assert.equal(await line.count(), 1)
  await page.screenshot({ path: path.join(out, 'chat-compacted.png') })
  await click('Close chat')
  await page.goto(url + '/#p/' + sample.id + '/review')
  await page.locator('.ga-open').first().click()
  await click('Next slide')
  await click('Next stage')
  await click('Agent')
  await label('Slide 2 · Stage 2')
  await page.getByText('Review this moment').waitFor()
  await page.screenshot({ path: path.join(out, 'chat-open.png') })
  await click('Draw box')
  const box = await page.locator('.review-overlay').boundingBox()
  await page.mouse.move(box.x + box.width * 0.39, box.y + box.height * 0.22)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width * 0.62, box.y + box.height * 0.55, { steps: 10 })
  await page.mouse.up()
  await label('Box')
  await click('Chat settings')
  await permissions.check()
  await intro.getByText('Ask each time', { exact: true }).waitFor()
  await page.getByText(/Applies to new turns across this library/).waitFor()
  await click('Close settings')
  await ask('Could the label appear a beat later?')
  await page.getByText('The second reveal shows Fern Pass.', { exact: true }).waitFor()
  await button('Allow once').waitFor()
  await page.screenshot({ path: path.join(out, 'chat-permission.png') })
  const t = turns[0]
  assert.equal(t.model, 'gpt-6.2-sol')
  assert.equal(t.effort, 'high')
  assert.equal(t.cwd, path.join(store.root, sample.folder))
  const selection = JSON.parse(t.prompt.split('\n')[1])
  assert.equal(selection.draft.stage, 2)
  assert.equal(selection.draft.slide, 2)
  assert.ok(selection.draft.box.w > 0.2)
  await click('Allow once')
  await done()
  await page.screenshot({ path: path.join(out, 'chat-review.png') })
  const client = new Client({ name: 'chat-integration', version: '1' })
  try {
    await client.connect(new StdioClientTransport(t.mcp))
    const listed = JSON.parse(
      (await client.callTool({ name: 'project_context', arguments: { projectId: sample.id } }))
        .content[0].text
    )
    assert.equal(listed.id, sample.id)
    assert.ok(!(await client.listTools()).tools.some((tool) => tool.name === 'workspace_overview'))
    const otherAccess = await client.callTool({
      name: 'project_context',
      arguments: { projectId: other.id }
    })
    assert.ok(otherAccess.isError)
    const frame = await client.callTool({ name: 'surface_frame', arguments: {} })
    assert.ok(!frame.isError, frame.content[0]?.text)
    assert.equal(frame.content[0].mimeType, 'image/png')
    assert.equal(Buffer.from(frame.content[0].data, 'base64').toString('ascii', 1, 4), 'PNG')
  } finally {
    await client.close()
  }
  console.log(
    'PASS streaming and approval, live boxed slide handoff and real on-demand MCP still, scoped tools'
  )
  await click('Close review')
  await tab('Story')
  await click('Ask about beat')
  await label('Departure')
  await ask('Review this beat.')
  await click('Deny')
  await done()
  assert.equal(turns[1].model, 'gpt-6.2-sol')
  assert.equal(turns[1].sessionId, 'fixture-codex')
  assert.equal(JSON.parse(turns[1].prompt.split('\n')[1]).beat.id, sample.beats[0].id)
  await click('New chat')
  await page.getByText('Shape the story').waitFor()
  await tab('Assets')
  await page.locator('input[name=pick]').first().check()
  await label('1 selected')
  await ask('Use this file.')
  await page.getByText('Received selection').waitFor()
  await done()
  assert.equal(turns[2].sessionId, undefined)
  assert.equal(clientName(turns[2].executable), 'codex')
  assert.equal(JSON.parse(turns[2].prompt.split('\n')[1]).selected.length, 1)
  await click('Chat history')
  await page.locator('[data-chat=resume]').filter({ hasText: 'Could the label' }).click()
  await page.getByText('Declined', { exact: true }).waitFor()
  await ask('Stop this')
  await button('Stop agent').waitFor()
  await click('Stop agent')
  await page.getByText('Stopped', { exact: true }).waitFor()
  await field.fill('Keep this draft')
  await tab('Other production')
  await page.getByText('Shape the story').waitFor()
  await intro.getByText('Ask each time', { exact: true }).waitFor()
  assert.equal(await field.inputValue(), '')
  assert.equal(await page.locator('.agent-user').count(), 0)
  await tab(sample.name)
  await page.getByText('Stopped', { exact: true }).waitFor()
  assert.equal(await field.inputValue(), 'Keep this draft')
  await page.setViewportSize({ width: 390, height: 844 })
  await page.reload()
  await click('Agent')
  await click('Chat settings')
  assert.equal(await permissions.isChecked(), true)
  const endpoint = '**/api/chat/' + sample.id
  await page.route(endpoint, (route) =>
    route.request().postDataJSON().action === 'set-permissions'
      ? route.fulfill({ status: 409, json: { error: 'Could not save tool permissions.' } })
      : route.continue()
  )
  // A fast rejection can restore the checkbox before uncheck() verifies it.
  await permissions.click()
  await page.getByText('Could not save tool permissions.').waitFor()
  assert.equal(await permissions.isChecked(), true)
  await page.unroute(endpoint)
  await permissions.uncheck()
  await page.getByText(/without another prompt\. Applies to new turns/).waitFor()
  await page.screenshot({ path: path.join(out, 'chat-settings-mobile.png') })
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await click('Close chat')
  assert.deepEqual(errors, [])
  console.log(
    'PASS default tool access, saved library permissions, beat and asset selection, deny, stop, history, production isolation and mobile'
  )
  await checkChatLeads(browser, home, out)
} catch (error) {
  if (page) {
    await page.screenshot({ path: path.join(out, 'chat-failure.png') })
    console.error(await page.locator('#agent-pane').innerText())
  }
  throw error
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  await rm(home, { recursive: true, force: true })
}
