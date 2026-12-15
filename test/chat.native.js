// Browser -> Storybench -> installed Codex app-server -> real MCP -> local
// Responses fixture, using an isolated profile, no account, keys or paid model.
import { launchBrowser } from './browser-driver.js'
import { start } from '../lib/server.js'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, writeFile, rm, realpath, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'
const home = await realpath(await mkdtemp(join(tmpdir(), 'Storybench CLI UI ')))
const requests = []
let projectId
const mock = createServer(async (req, res) => {
  if (!req.url.endsWith('/responses')) return res.writeHead(404).end()
  let text = ''
  for await (const chunk of req) text += chunk
  const body = JSON.parse(text)
  requests.push(body)
  const currentTools = body.tools || body.input.find((i) => i.type === 'additional_tools')?.tools || []
  const n = requests.length,
    id = 'local_' + n
  const ns = currentTools.find((x) => x.type === 'namespace' && x.name === 'mcp__storybench')
  const argumentsForContext = JSON.stringify({ projectId })
  const answer = 'Checked the production. Turn ' + Math.ceil(n / 2) + '.'
  const item =
    n % 2
      ? currentTools.some((t) => t.name === 'functions')
        ? {
            type: 'custom_tool_call',
            namespace: 'functions',
            name: 'exec',
            status: 'completed',
            id: 'ct' + n,
            call_id: 'call' + n,
            input: 'text(await tools.mcp__storybench__project_context(' + argumentsForContext + '))'
          }
        : {
            id: 'fc' + n,
            call_id: 'call' + n,
            type: 'function_call',
            name: ns ? 'project_context' : 'mcp__storybench__project_context',
            ...(ns ? { namespace: ns.name } : {}),
            status: 'completed',
            arguments: argumentsForContext
          }
      : {
          id: 'msg' + n,
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: answer, annotations: [] }],
          status: 'completed'
        }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const event = (data) => res.write('event: ' + data.type + '\ndata: ' + JSON.stringify(data) + '\n\n')
  event({ type: 'response.created', response: { id, status: 'in_progress' } })
  event({ type: 'response.output_item.done', output_index: 0, item })
  event({ type: 'response.completed', response: { id, status: 'completed', output: [item] } })
  res.end()
})
mock.listen(0, '127.0.0.1')
await once(mock, 'listening')
let app, browser, page
try {
  const codex = process.env.STORYBENCH_TEST_CODEX
  assert.ok(codex, 'Set STORYBENCH_TEST_CODEX to the installed codex executable')
  const bin = join(home, 'bin')
  await mkdir(bin)
  await symlink(resolve(codex), join(bin, 'codex'))
  await symlink(process.execPath, join(bin, 'node'))
  await writeFile(
    join(home, 'config.toml'),
    `model_provider="local_test"
check_for_update_on_startup=false
[model_providers.local_test]
name="Test"
wire_api="responses"
base_url="http://127.0.0.1:${mock.address().port}/v1"
requires_openai_auth=false
request_max_retries=0
stream_max_retries=0
`
  )
  const env = {
    PATH: bin + ':/usr/bin:/bin',
    HOME: home,
    CODEX_HOME: home,
    NO_PROXY: '127.0.0.1,localhost',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    HTTP_PROXY: 'http://127.0.0.1:1'
  }
  app = await start(join(home, 'Library'), 0, { home, env })
  const project = await app.store.createSample()
  projectId = project.id
  await app.store.create({ name: 'Other project', template: 'walkthrough' })
  const post = async (route, body) => {
    const response = await fetch(app.url + '/api/' + route, {
      method: 'POST',
      headers: { origin: app.url, 'x-storybench': '1', 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30000)
    })
    const data = await response.json()
    assert.ok(response.ok, data.error)
    return data
  }
  const { catalogs } = await post('delegation', { action: 'read', refresh: true })
  const models = catalogs.find((catalog) => catalog.id === 'codex').models
  assert.ok(models.length >= 2)
  const initial = await post('chat/' + projectId, { action: 'catalog', discoverLead: true })
  const recommended = initial.model
  if (models.some(({ id }) => /^gpt-[\d.]+-sol$/.test(id))) assert.match(recommended, /^gpt-[\d.]+-sol$/)
  assert.equal(requests.length, 0)
  browser = await launchBrowser()
  page = await browser.newPage({ viewport: { width: 1470, height: 930 } })
  page.setDefaultTimeout(16000)
  const click = (name) => page.getByRole('button', { name, exact: true }).first().click()
  await page.goto(app.url + '/#p/' + project.id + '/review')
  await page.locator('.ga-open').first().click()
  await click('Next slide')
  await click('Next stage')
  await click('Agent')
  await page.locator('.agent-source').filter({ hasText: 'Stage 2' }).waitFor()
  await page.locator('[data-chat=client]').filter({ hasText: 'Codex' }).waitFor()
  assert.equal(await page.getByLabel('Coding agent').count(), 0)
  const selections = []
  for (const { id, efforts } of models) {
    const value = efforts.find((x) => x !== selections[0]?.value)
    if (!value) continue
    await post('delegation', {
      action: 'save',
      preset: 'balanced',
      roles: [
        {
          id: 'lead',
          label: 'Main chat',
          choices: [{ provider: 'codex', model: id, effort: value }]
        }
      ]
    })
    await click('Chat settings')
    await click('Refresh client and models')
    await page
      .locator('[data-chat=selection]')
      .filter({ hasText: id + ' · ' + value })
      .waitFor()
    await click('Close settings')
    selections.push({ id, value })
    const n = selections.length
    if (n === 1) {
      const output = process.env.STORYBENCH_TEST_OUTPUT || 'test-results'
      await mkdir(output, { recursive: true })
      await page.waitForTimeout(1400)
      await page.screenshot({ path: join(output, 'chat-catalog.png') })
    }
    await page
      .getByLabel('Message agent')
      .fill(n === 1 ? 'Which production am I reviewing?' : 'Check again with this model.')
    await click('Send message')
    await page.getByText('Checked the production. Turn ' + n + '.', { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Stop agent' }).waitFor({ state: 'hidden' })
    assert.equal(requests[(n - 1) * 2].model, id)
    assert.equal(requests[(n - 1) * 2].reasoning?.effort, value)
    const tool = JSON.stringify(
      requests[n * 2 - 1].input.findLast((x) =>
        ['custom_tool_call_output', 'function_call_output'].includes(x.type)
      )
    )
    assert.ok(tool.includes(project.id) && !tool.includes('Other project'))
    if (n === 2) break
  }
  assert.equal(selections.length, 2)
  assert.ok(JSON.stringify(requests[2].input).includes('Turn 1.'))
  assert.ok(JSON.stringify(requests[0].input).includes('Fern Pass'))
  if (recommended) {
    await post('delegation', { action: 'reset', preset: 'balanced' })
    await click('New chat')
    await page.locator('.agent-intro').waitFor()
    await page.getByLabel('Message agent').fill('Review again in a fresh conversation.')
    await click('Send message')
    await page.getByText('Checked the production. Turn 3.', { exact: true }).waitFor()
    await page.getByRole('button', { name: 'Stop agent' }).waitFor({ state: 'hidden' })
    assert.equal(requests[4].model, recommended)
    console.log(
      'PASS untouched new chat sent to',
      recommended,
      'with effort',
      requests[4].reasoning?.effort
    )
  }
  console.log(
    'PASS native Codex sidebar, ' +
      models.length +
      ' live models, app-wide presets, resumed context, scoped MCP'
  )
} catch (error) {
  if (page) console.error((await page.locator('#agent-pane').innerText()).slice(-800))
  throw error
} finally {
  await browser?.close()
  app?.server.closeAllConnections()
  app?.server.close()
  mock.closeAllConnections()
  mock.close()
  await rm(home, { recursive: true, force: true })
}
