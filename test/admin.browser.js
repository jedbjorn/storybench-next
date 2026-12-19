import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { start } from '../lib/server.js'
import { launchBrowser } from './browser-driver.js'
import { fixtureClient } from './test-platform.js'

const home = await realpath(await mkdtemp(join(tmpdir(), 'Storybench administration ')))
const out = process.env.STORYBENCH_TEST_OUTPUT || 'test-results'
await mkdir(out, { recursive: true })
const folder = join(home, 'Sources')
await mkdir(folder)
await writeFile(join(folder, 'references.txt'), 'Notes')
await writeFile(join(folder, 'script.txt'), 'Script')
await fixtureClient(home, 'codex')
const errors = [],
  messages = [],
  answers = []
let browser, page, projectId, productionId
const { url, store, server } = await start(join(home, 'Library'), 0, {
  home,
  env: { HOME: home, PATH: home },
  listModels: async () => [],
  runAgent: async ({ mcp, ask, approve, onText, prompt }) => {
    const client = new Client({ name: 'admin-test', version: '1' })
    async function run(operation, parameters) {
      const result = await client.callTool({
        name: 'workspace_admin',
        arguments: { operation, parameters }
      })
      assert.ok(!result.isError, result.content[0]?.text)
      const value = JSON.parse(result.content[0].text)
      assert.ok(!value.failed, result.content[0].text)
      return value
    }
    try {
      if (prompt.endsWith('One more question')) {
        answers.push(await ask({ title: 'Audience', prompt: 'Who is this for?' }))
        answers.push(await approve({ title: 'Make another project?', detail: 'Extra project' }))
        onText('Finished checking.')
        return
      }
      await client.connect(new StdioClientTransport(mcp))
      const mode = mcp.env.STORYBENCH_CHAT_MODE
      const ids = [...prompt.matchAll(/ · ([a-f0-9-]{36})/g)].map((m) => m[1])
      const inbox = await run('inbox', {})
      const chosen = inbox.items.filter((row) => row.name !== 'ignore.txt')
      assert.deepEqual(ids.sort(), chosen.map((row) => row.id).sort())
      assert.equal(ids.length, mode === 'project' ? 2 : 1)
      if (mode === 'library') {
        projectId = (await run('create_project', { name: 'Atlas' })).projectId
      } else if (mode === 'project') {
        productionId = (
          await run('create_productions', { projectId, items: [{ name: 'Opening', mode: 'video' }] })
        ).items[0].productionId
      } else assert.equal(mode, 'video')
      await run('import_files', {
        items: ids.map((id) => ({
          id,
          productionId: mode === 'library' ? projectId : productionId,
          kind: mode === 'project' ? 'source' : 'asset'
        }))
      })
      onText('Imported for ' + mode + '.')
    } catch (e) {
      errors.push(e)
      onText(e.message)
    } finally {
      await client.close()
    }
  }
})
try {
  browser = await launchBrowser()
  page = await browser.newPage({ viewport: { width: 1460, height: 900 } })
  page.setDefaultTimeout(11000)
  page.on('pageerror', (e) => errors.push(e))
  page.on('request', (req) => {
    const path = new URL(req.url()).pathname
    if (!path.startsWith('/api/chat/') || req.method() !== 'POST') return
    const data = req.postDataJSON()
    if (data.action === 'send') messages.push({ path, ...data })
  })
  const click = (name) => page.getByRole('button', { name, exact: true }).click()
  const chat = page.locator('#agent-pane')
  const composer = page.getByLabel('Message agent')
  const file = (name) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(name) })
  async function pick(name, files) {
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), click(name)])
    await chooser.setFiles(files)
  }
  async function attach(files, expected) {
    await pick(Array.isArray(files) ? 'Attach files' : 'Attach folder', files)
    await chat
      .locator('.agent-files-list > div')
      .nth(expected - 1)
      .waitFor()
    await chat.locator('.agent-upload').waitFor({ state: 'hidden' })
    assert.doesNotMatch(await composer.inputValue(), /[a-f0-9-]{36}/)
    assert.equal(await composer.isEditable(), true)
  }
  async function send(mode) {
    await click('Send message')
    await chat.getByText('Imported for ' + mode + '.', { exact: true }).waitFor()
    if (mode !== 'video') assert.deepEqual(messages.at(-1).surface, { mode, page: mode })
    assert.equal(await chat.locator('.agent-files').isVisible(), false)
    assert.equal(await chat.locator('.agent-attached[open]').count(), 0)
    assert.doesNotMatch(await chat.locator('.agent-user').innerText(), /[a-f0-9-]{36}/)
    await chat.locator('.agent-attached summary').click()
    assert.match(await chat.locator('.agent-attached').innerText(), /txt/)
    await chat.locator('.agent-attached summary').click()
  }
  async function fits() {
    assert(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <= innerWidth &&
          document.querySelector('#agent-pane').scrollWidth <= innerWidth
      )
    )
  }

  await page.goto(url)
  await click('Agent')
  await chat.getByText('Organize your library').waitFor()
  await pick(
    'Attach files',
    Array.from({ length: 101 }, (_, i) => file('notes' + i + '.txt'))
  )
  await chat.getByText('Choose up to 100 files at a time.').waitFor()
  await attach([file('.invalid'), file('Guide & goals.txt'), file('ignore.txt')], 2)
  await chat.locator('.agent-error').filter({ hasText: 'Skipped 1' }).waitFor()
  await click('Remove ignore.txt')
  await click('Help me set up a new project.')
  assert.equal(await composer.inputValue(), 'Help me set up a new project.')
  assert.equal(messages.length, 0)
  await composer.fill('Create Atlas with this shared asset.')
  await page.screenshot({ path: join(out, 'library-agent.png') })
  await send('library')
  assert.equal(messages.at(-1).path, '/api/chat/library')
  await page.locator('.production').filter({ hasText: 'Atlas' }).click()
  await chat.waitFor({ state: 'hidden' })
  await click('Agent')
  await chat.getByText('Plan this project').waitFor()
  assert.equal(await composer.inputValue(), '')
  await composer.fill('Create the Opening video with these sources.')
  await attach(folder, 2)
  await chat.getByText('Sources/script.txt').waitFor()
  await page.goto(url + '/#home')
  await chat.waitFor({ state: 'hidden' })
  await click('Agent')
  await chat.getByText('Imported for library.', { exact: true }).waitFor()
  assert.equal(await chat.locator('.agent-files').isVisible(), false)
  await page.locator('.production').filter({ hasText: 'Atlas' }).click()
  await chat.waitFor({ state: 'hidden' })
  await click('Agent')
  await chat.getByText('Plan this project').waitFor()
  assert.equal(await composer.inputValue(), 'Create the Opening video with these sources.')
  await chat.getByText('Sources/script.txt').waitFor()
  await send('project')
  assert.equal(messages.at(-1).path, '/api/chat/' + projectId)
  await page.locator('.production-row a').filter({ hasText: 'Opening' }).click()
  await chat.waitFor({ state: 'hidden' })
  await click('Agent')
  await click('Suggest story options')
  await chat.getByText('Video · Story · Proposed options').waitFor()
  assert.ok(await chat.getByRole('button', { name: 'Attach files' }).isDisabled())
  await composer.fill('')
  assert.ok(await chat.getByRole('button', { name: 'Attach files' }).isEnabled())
  await composer.fill('Import this as an asset.')
  await attach([file('scene.txt')], 1)
  await send('video')
  assert.equal(messages.at(-1).path, '/api/chat/' + productionId)
  assert.equal(messages.at(-1).surface.page, 'story')
  assert.equal((await store.get(productionId)).files.length, 3)
  await page.goto(url + '/#home')
  await chat.waitFor({ state: 'hidden' })
  await click('Agent')
  await chat.getByText('Imported for library.', { exact: true }).waitFor()
  await click('Chat settings')
  await page.getByRole('checkbox', { name: 'Ask each time', exact: true }).check()
  await click('Close settings')
  await composer.fill('One more question')
  await click('Send message')
  await chat.getByText('Who is this for?').waitFor()
  await page.locator('.production').filter({ hasText: 'Atlas' }).click()
  await chat.waitFor({ state: 'hidden' })
  await page.setViewportSize({ width: 390, height: 790 })
  await click('Answer question · Library')
  await page.getByLabel('Your answer').fill('Designers')
  await click('Answer')
  await click('Deny')
  await chat.getByText('Finished checking.', { exact: true }).waitFor()
  assert.deepEqual(answers, [['Designers'], false])
  await fits()
  await page.screenshot({ path: join(out, 'library-agent-mobile.png') })
  await click('Close chat')
  await fits()
  await page.screenshot({ path: join(out, 'library-with-agent-mobile.png') })
  assert.deepEqual(errors, [])
  console.log(
    'PASS library, project and production chat, scoped file and folder imports, refresh, questions and mobile permissions'
  )
} catch (e) {
  console.error(errors)
  if (page) console.error((await page.locator('#agent-pane').innerText()).slice(-1100))
  throw e
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  await rm(home, { recursive: true, force: true })
}
