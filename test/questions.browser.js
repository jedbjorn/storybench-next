import { launchBrowser } from './browser-driver.js'
import { start } from '../lib/server.js'
import { fixtureClient } from './test-platform.js'
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const home = await realpath(await mkdtemp(join(tmpdir(), 'Storybench questions ')))
const out = process.env.STORYBENCH_TEST_OUTPUT || 'test-results'
await mkdir(out, { recursive: true })
await fixtureClient(home, 'codex')
const errors = [],
  answers = []
let browser, page, projectId
const { url, store, server } = await start(join(home, 'Library'), 0, {
  env: { PATH: home, HOME: home },
  home,
  listModels: async () => [],
  runAgent: async ({ mcp, ask, approve, onText, prompt }) => {
    if (prompt.endsWith('Skip or stop')) {
      answers.push(await ask({ title: 'Last detail', prompt: 'Which accent color?' }))
      onText('Finished.')
      return
    }
    const client = new Client({ name: 'question-test', version: '1' })
    try {
      assert.match(prompt, /ask_creator/)
      await client.connect(new StdioClientTransport(mcp))
      const q = await client.callTool({
        name: 'ask_creator',
        arguments: {
          projectId,
          title: 'Opening scene',
          prompt: 'Where should the route first appear?',
          choices: [
            { label: 'At departure', description: 'Draw it as we leave Alder Quay.' },
            { label: 'At sunrise', description: 'Wait for the first reveal at Fern Pass.' }
          ]
        }
      })
      assert.ok(!q.isError, q.content[0]?.text)
      answers.push(JSON.parse(q.content[0].text).answers)
      answers.push(
        await ask({
          title: 'Delivery',
          prompt: 'Which versions should I prepare?',
          multiple: true,
          choices: [{ label: 'Slide deck' }, { label: 'Video' }]
        })
      )
      answers.push(await ask({ title: 'Narration', prompt: 'Any changes to the first line?' }))
      answers.push(await approve({ title: 'Write the outline?', detail: 'outline.txt' }))
      onText('I’ll show the route at sunrise.')
    } catch (error) {
      errors.push(error)
      onText(error.message)
    } finally {
      await client.close()
    }
  }
})
try {
  projectId = (await store.createSample()).id
  browser = await launchBrowser()
  page = await browser.newPage({ viewport: { width: 1460, height: 950 } })
  page.setDefaultTimeout(9000)
  page.on('pageerror', (e) => errors.push(e.message))
  const button = (name) => page.getByRole('button', { name, exact: true }).first()
  const click = (name) => button(name).click()
  const done = () => button('Stop agent').waitFor({ state: 'hidden' })
  async function send(text) {
    await page.getByLabel('Message agent').fill(text)
    await click('Send message')
  }
  await page.goto(url + '/#p/' + projectId + '/review', { timeout: 30000 })
  await page.locator('.ga-open').first().click()
  await click('Next slide')
  await click('Agent')
  await click('Chat settings')
  await page.getByRole('checkbox', { name: 'Ask each time', exact: true }).check()
  await click('Close settings')
  await send('Let’s plan the route reveal together.')
  await page.getByRole('radio', { name: /At sunrise/ }).check()
  await page.screenshot({ path: join(out, 'in-app-question.png') })
  await click('Answer')
  await page.getByRole('checkbox', { name: 'Slide deck', exact: true }).check()
  await page.getByRole('checkbox', { name: 'Video', exact: true }).check()
  await click('Answer')
  await page.getByText('Any changes to the first line?', { exact: true }).waitFor()
  await page.getByLabel('Your answer').fill('Shorten it to four words.')
  await click('Answer')
  await click('Deny')
  await done()
  assert.deepEqual(answers, [
    ['At sunrise'],
    ['Slide deck', 'Video'],
    ['Shorten it to four words.'],
    false
  ])
  await page.reload()
  await click('Agent')
  await page.locator('.agent-exchanges summary').first().click()
  await page.locator('.agent-exchanges div').filter({ hasText: 'At sunrise' }).waitFor()
  await page.setViewportSize({ width: 390, height: 790 })
  await send('Skip or stop')
  await click('Skip')
  await done()
  await send('Skip or stop')
  await button('Skip').waitFor()
  await click('Stop agent')
  await done()
  assert.deepEqual(answers.slice(-2), [null, null])
  assert.deepEqual(errors, [])
  console.log(
    'PASS real ask_creator MCP, choice, multiple answers, typed answer, separate denial, history, mobile skip and stop'
  )
} catch (e) {
  console.error(errors)
  if (page) console.error((await page.locator('#agent-pane').innerText()).slice(-900))
  throw e
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  await rm(home, { recursive: true, force: true })
}
