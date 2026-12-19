import { launchBrowser } from './browser-driver.js'
import { mkdtemp, mkdir, rm, realpath } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { start } from '../lib/server.js'
import { clientName, fixtureClient } from './test-platform.js'
import { mcpConfig } from '../lib/agents.js'

const home = await realpath(await mkdtemp(path.join(tmpdir(), 'Storybench crew ')))
const out = process.env.STORYBENCH_TEST_OUTPUT || 'test-results'
await mkdir(out, { recursive: true })
const calls = [],
  clients = [],
  errors = []
let browser, page, projectId, other, lead
for (const x of ['codex', 'claude', 'opencode']) await fixtureClient(home, x)
async function connect(config) {
  const client = new Client({ name: 'delegation-test', version: '1' })
  clients.push(client)
  await client.connect(new StdioClientTransport(config))
  return {
    client,
    call: async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: { projectId, ...args } })
      if (r.isError) throw Error(r.content[0].text)
      return JSON.parse(r.content[0].text)
    }
  }
}
async function runAgent(input) {
  const { mcp, signal, model, effort, prompt, approve, onText, executable, onUsage, onStatus } = input
  if (mcp.env.STORYBENCH_WORKER === '1') {
    calls.push({ model, effort, cli: clientName(executable) })
    assert.equal(input.cwd, store.projectFolder(projectId))
    assert.ok(!mcp.env.STORYBENCH_TURN)
    const { client } = await connect(mcp)
    const tools = (await client.listTools()).tools.map((x) => x.name)
    assert.ok(!tools.includes('delegate_task'))
    assert.ok(tools.includes('project_context'))
    if (prompt.includes('Slow job')) {
      onUsage({ input: 3, output: 1, total: 4, complete: false })
      onStatus('Checking the staged clips')
      await delay(60000, null, { signal })
    }
    if (prompt.includes('Read scenes')) {
      if (!(await approve({ title: 'Read scenes?', detail: 'scenes.txt' }))) throw Error('Read denied')
      onText('Scene 2 · Keep the last reveal.')
    } else onText('Verified all three stages.')
    onUsage({ input: 40, output: 5, cachedInput: 30, uncachedInput: 10, total: 45, complete: true })
    return
  }
  lead = await connect(mcp)
  const { call } = lead
  try {
    assert.match(prompt, /delegate_task/)
    assert.match(prompt, /"id":"design"/)
    assert.doesNotMatch(prompt, /"id":"lead"/)
    const plan = await call('delegation_plan')
    assert.equal(plan.preset, 'balanced')
    assert.ok(!plan.roles.some(({ id }) => id === 'lead'))
    assert.equal(plan.externalApproval, false)
    const tools = (await lead.client.listTools()).tools
    const taskShape = tools.find(({ name }) => name === 'delegate_task').inputSchema.properties
    assert.deepEqual(Object.keys(taskShape).sort(), ['agent', 'projectId', 'role', 'task'])
    await assert.rejects(
      call('delegate_task', { projectId: other, role: 'design', task: 'Hidden' }),
      /bound/
    )
    const available = await call('available_agents', { search: 'Opus' })
    assert.equal(available.total, 1)
    for (const override of [{ model: 'opus' }, { provider: 'claude' }, { effort: 'medium' }]) {
      const request = { role: 'design', task: 'Cut', ...override }
      await assert.rejects(call('delegate_task', request), /Unrecognized key/)
      await assert.rejects(
        post(
          'worker',
          {
            name: 'delegate_task',
            root: store.root,
            session: randomUUID(),
            token: mcp.env.STORYBENCH_TURN,
            args: { projectId, ...request }
          },
          null
        ),
        /Unrecognized key/
      )
    }
    await assert.rejects(call('delegate_task', { role: 'lead', task: 'Cut' }), /Choose a worker role/)
    await assert.rejects(
      call('delegate_task', { role: 'bulk', task: 'Cut', agent: 'sonnet' }),
      /sonnet is not in the balanced preset\. Approved agents: local\/sol high/
    )
    assert.equal(calls.length, 0)
    const a = await call('delegate_task', { role: 'design', task: 'Read scenes' })
    const b = await call('delegate_task', { role: 'bulk', task: 'Slow job' })
    await assert.rejects(call('delegate_task', { role: 'bulk', task: 'Extra work' }), /limit/)
    for (const job of [a, b]) {
      const done = await call('agent_status', { workerId: job.workerId, waitSeconds: 15 })
      assert.equal(done.status, job === a ? 'Completed' : 'Stopped', JSON.stringify(done))
    }
    // A creator-named agent from another role runs without reordering the preset.
    const c = await call('delegate_task', { role: 'bulk', task: 'Inspect stages', agent: 'opus' })
    assert.equal(c.role, 'bulk')
    assert.equal(c.model, 'opus')
    const report = await call('agent_status', { workerId: c.workerId, waitSeconds: 15 })
    assert.match(report.report, /Verified/)
    onText('Reviewed the draft and checked each reveal.')
    onUsage({ input: 100, output: 20, total: 120, complete: true })
  } catch (error) {
    errors.push(error)
    onText(error.message)
  }
}
const { server, url, store } = await start(path.join(home, 'Library'), 0, {
  home,
  env: { PATH: home, HOME: home },
  runAgent,
  workerQuietMs: 1800,
  listModels: async ({ executable }) => [
    {
      id: { codex: 'test-astra', claude: 'opus', opencode: 'local/sol' }[clientName(executable)],
      name: clientName(executable),
      efforts: ['medium', 'high'],
      default: true
    }
  ]
})
const post = async (path, data, origin = url) => {
  const response = await fetch(url + '/api/' + path, {
    method: 'POST',
    headers: { ...(origin && { origin }), 'x-storybench': '1' },
    body: JSON.stringify(data)
  })
  const result = await response.json()
  if (!response.ok) throw Error(result.error)
  return result
}
try {
  const p = await store.createSample()
  projectId = p.id
  other = (await store.create({ name: 'Other project', template: 'blank' })).id
  await assert.rejects(
    post('delegation', { action: 'select', preset: 'eco' }, 'https://example.com'),
    /Local use/
  )
  await assert.rejects(post('worker', {}), /local MCP/)
  await post('delegation', {
    action: 'save',
    preset: 'balanced',
    roles: [
      {
        id: 'lead',
        label: 'Main chat',
        choices: [{ provider: 'codex', model: 'test-astra', effort: 'medium' }]
      },
      {
        id: 'bulk',
        label: 'Edit assembly and technical checks',
        choices: [{ provider: 'opencode', model: 'local/sol', effort: 'high' }]
      },
      {
        id: 'review',
        label: 'Output QA',
        choices: [{ provider: 'claude', model: 'opus', effort: 'high' }]
      }
    ]
  })
  await post('chat/' + projectId, { action: 'set-permissions', toolPermissions: 'ask' })
  browser = await launchBrowser()
  page = await browser.newPage({ viewport: { width: 1450, height: 940 } })
  page.setDefaultTimeout(15500)
  page.on('pageerror', (e) => errors.push(e.message))
  const button = (name) => page.getByRole('button', { name, exact: true }).first()
  const click = (name) => button(name).click()
  const card = (text) => page.locator('.agent-worker').filter({ hasText: text })
  const done = () => button('Stop agent').waitFor({ state: 'hidden' })
  await page.goto(url + '/#p/' + projectId + '/review')
  await page.locator('.ga-open').first().click()
  await click('Next slide')
  await click('Agent')
  await page.locator('[data-chat=client]').filter({ hasText: 'Codex' }).waitFor()
  assert.equal(await page.getByLabel('Coding agent').count(), 0)
  await page
    .getByLabel('Message agent')
    .fill('Have the preset workers check the scenes and run the production checks.')
  await click('Send message')
  await button('Allow once').waitFor()
  await page
    .locator('.agent-permission')
    .filter({ hasText: 'test-astra · high · Read scenes?' })
    .waitFor()
  const slow = card('Slow job')
  const advisory = slow.locator('.agent-worker-quiet')
  const keepWaiting = advisory.getByRole('button', { name: 'Keep waiting', exact: true })
  await advisory.getByText('No progress reported for about 1 minute', { exact: true }).waitFor()
  await advisory.getByText('Storybench is still waiting for this worker.', { exact: true }).waitFor()
  await advisory
    .getByText('Last reported activity · Checking the staged clips', { exact: true })
    .waitFor()
  assert.equal(await slow.locator('details').evaluate((node) => node.open), false)
  assert.equal(await slow.getAttribute('data-status'), 'Running')
  const banner = await advisory.elementHandle()
  await page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/chat/' + projectId) &&
      response.request().postDataJSON()?.action === 'read'
  )
  assert.ok(await banner.evaluate((node) => node.isConnected))
  assert.equal(
    await advisory.locator('p').evaluate((node) => getComputedStyle(node).backgroundColor),
    'rgba(0, 0, 0, 0)'
  )
  const reset = page.waitForRequest(
    (request) =>
      request.url().endsWith('/api/chat/' + projectId) &&
      request.postDataJSON()?.action === 'keep-waiting'
  )
  await keepWaiting.press('Enter')
  const request = (await reset).postDataJSON()
  assert.equal(request.workerId, await slow.getAttribute('data-worker'))
  assert.ok(request.turn)
  await advisory.waitFor({ state: 'hidden' })
  assert.equal(await slow.getAttribute('data-status'), 'Running')
  await advisory.waitFor({ state: 'visible' })
  assert.equal(await slow.locator('.agent-worker-quiet').count(), 1)
  await page.screenshot({ path: path.join(out, 'worker-approval.png') })
  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.ok(await page.locator('#agent-pane').evaluate((node) => node.scrollWidth <= node.clientWidth))
  await advisory.getByRole('button', { name: 'Stop worker', exact: true }).click()
  await slow.getByText('Stopped', { exact: true }).waitFor()
  await advisory.waitFor({ state: 'hidden' })
  await page.setViewportSize({ width: 1450, height: 940 })
  await click('Allow once')
  await done()
  assert.deepEqual(errors, [])
  assert.deepEqual(calls, [
    { cli: 'codex', model: 'test-astra', effort: 'high' },
    { cli: 'opencode', model: 'local/sol', effort: 'high' },
    { cli: 'claude', model: 'opus', effort: 'high' }
  ])
  await page.reload()
  await click('Agent')
  await card('Slow job').locator('.agent-worker-quiet').waitFor({ state: 'hidden' })
  const chatUsage = page.locator('.agent-chat-usage')
  await chatUsage.getByText('214 tokens reported', { exact: true }).waitFor()
  await chatUsage.locator('summary').click()
  await chatUsage.getByText('Workers · 94 tokens reported', { exact: true }).waitFor()
  await chatUsage.getByText('Mark acceptable cut').click()
  await chatUsage.getByText('Through acceptable cut · 214 tokens reported').waitFor()
  await chatUsage.getByText('Clear cut marker').click()
  await chatUsage.getByText('Mark acceptable cut').waitFor()
  const download = page.waitForEvent('download')
  await chatUsage.getByText('Download production usage').click()
  assert.equal((await download).suggestedFilename(), 'storybench-usage-' + projectId + '.json')
  await chatUsage.getByText(/Partial coverage/).waitFor()
  await chatUsage.locator('summary').click()
  const turnUsage = page.locator('.agent-feed .agent-usage')
  await turnUsage.getByText('214 tokens reported', { exact: true }).waitFor()
  await card('Read scenes').locator('summary').click()
  await page.getByText('Scene 2 · Keep the last reveal.', { exact: true }).waitFor()
  await page.screenshot({ path: path.join(out, 'worker-history.png') })
  await assert.rejects(lead.call('delegate_task', { role: 'design', task: 'Late' }), /ended/)
  console.log(
    'PASS three CLI adapters, permission, quiet worker, keep waiting, mobile cancellation, scoped tools, durable reports'
  )
  await post('chat/' + projectId, { action: 'set-permissions', toolPermissions: 'allow' })
  const config = mcpConfig(store.root)
  config.env = { ...config.env, STORYBENCH_PORT: new URL(url).port }
  const external = await connect(config)
  const unrelated = await connect(config)
  const task = { role: 'bulk', task: 'Check printed stages' }
  const pending = await external.call('delegate_task', task)
  assert.equal(pending.status, 'Needs permission')
  const workerId = pending.workerId
  await assert.rejects(unrelated.call('cancel_agent', { workerId }), /another connection/)
  await assert.rejects(external.call('agent_status', { workerId, projectId: other }), /unavailable/)
  await page.getByRole('button', { name: /Review permission/ }).click()
  await click('Deny')
  await done()
  const denied = await external.call('agent_status', { workerId, waitSeconds: 2 })
  assert.equal(denied.status, 'Denied')
  assert.equal(calls.length, 3)
  const allowed = await external.call('delegate_task', task)
  await page.reload()
  await click('Agent')
  await click('Allow once')
  await done()
  assert.equal((await external.call('agent_status', { workerId: allowed.workerId })).status, 'Completed')
  await assert.rejects(
    post('delegation', { action: 'select', projectId, preset: 'eco' }),
    /Invalid delegation/
  )
  await page.setViewportSize({ width: 390, height: 844 })
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.deepEqual(errors, [])
  console.log(
    'PASS external MCP requires permission, connection isolation, deny and allow, rejected production override and mobile'
  )
} catch (e) {
  console.error(errors)
  if (page) console.error((await page.locator('#agent-pane').innerText()).slice(-900))
  throw e
} finally {
  await browser?.close()
  await Promise.all(clients.map((c) => c.close()))
  server.close()
  server.closeAllConnections()
  await rm(home, { recursive: true, force: true })
}
