import assert from 'node:assert/strict'
import { join } from 'node:path'
import { start } from '../lib/server.js'
import { clientName } from './test-platform.js'

// A fresh browser origin with real picker, library, history and HTTP requests.
// Hold catalog responses to exercise both immediate sends and stale lookups.
export async function checkChatLeads(browser, fixtures, output) {
  const home = join(fixtures, 'Lead choices')
  const calls = []
  const checks = []
  const astra = { id: 'gpt-6.3-astra', default: true, efforts: ['medium', 'high'] }
  const sol = { id: 'gpt-6.2-sol', efforts: ['low', 'high'], defaultEffort: 'low' }
  const models = {
    codex: [astra, sol],
    claude: [
      { id: 'default', name: 'Opus', default: true },
      { id: 'sonnet', name: 'Sonnet 5.5' }
    ],
    opencode: [{ id: 'local/offline', default: true }, { id: 'other/sonnet' }]
  }
  const { url, store, server } = await start(join(home, 'Library'), 0, {
    home,
    env: { PATH: fixtures },
    listModels: async ({ executable }) => models[clientName(executable)],
    async runAgent({ executable, model, effort, automatic, onSession, onText }) {
      calls.push([clientName(executable), model, effort])
      checks.push(automatic)
      onSession('lead-' + calls.length)
      onText('Lead reply ' + calls.length)
    }
  })
  const page = await browser.newPage({ viewport: { width: 1380, height: 910 } })
  page.setDefaultTimeout(9000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  const button = (name) => page.getByRole('button', { name, exact: true }).first()
  const click = (name) => button(name).click()
  const provider = page.getByLabel('Coding agent')
  const picker = page.getByLabel('Model', { exact: true })
  const field = page.getByLabel('Message agent')
  const ready = async (id, model) => {
    await page.waitForFunction(
      ([id, model]) => {
        const area = document.querySelector('#agent-pane')
        return (
          area.querySelector('[aria-label="Coding agent"]').value === id &&
          area.querySelector('[aria-label="Model"]').value === model &&
          !area.querySelector('[data-settings="refresh"]').disabled
        )
      },
      [id, model]
    )
  }
  const finish = async (n, expected) => {
    await page.getByText('Lead reply ' + n, { exact: true }).waitFor()
    await button('Stop agent').waitFor({ state: 'hidden' })
    assert.equal(calls.length, n)
    assert.deepEqual(calls.at(-1), expected)
  }
  const ask = async (text) => {
    await field.fill(text)
    await click('Send message')
  }
  const fresh = async () => {
    await click('New chat')
    await page.locator('.agent-intro').waitFor()
  }
  const pref = 'storybench.agent.' + store.root + '.'
  const hold = () => {
    const received = Promise.withResolvers()
    const released = Promise.withResolvers()
    const done = Promise.withResolvers()
    block = { received, released, done }
    return {
      waiting: received.promise,
      release: async () => {
        released.resolve()
        await done.promise
      }
    }
  }
  let block
  try {
    const project = await store.create({ name: 'New chat choices', template: 'blank' })
    await page.route('**/api/chat/' + project.id, async (route) => {
      const data = route.request().postDataJSON()
      if (data.action !== 'catalog' || !block) return route.continue()
      const gate = block
      block = undefined
      const response = await route.fetch()
      gate.received.resolve()
      await gate.released.promise
      await route.fulfill({ response })
      gate.done.resolve()
    })
    await page.goto(url + '/#p/' + project.id + '/story')
    const first = hold()
    await click('Agent')
    await first.waiting
    await field.fill('Default chat')
    assert.equal(await provider.inputValue(), '')
    assert(await button('Send message').isDisabled())
    await first.release()
    await ready('codex', sol.id)
    await click('Model settings')
    assert.match(await picker.locator('option:checked').innerText(), /Recommended/)
    assert.match(await button('Model settings').innerText(), /gpt-6.2-sol · low/)
    await page.screenshot({ path: join(output, 'chat-recommended.png') })
    await click('Send message')
    await finish(1, ['codex', sol.id, ''])
    assert.equal(await page.evaluate((p) => localStorage.getItem(p + 'provider'), pref), null)

    // A previous release stored blank preferences on every send. Press
    // Send while its now-recommended model is still being looked up.
    await page.evaluate((p) => {
      localStorage.setItem(p + 'provider', 'codex')
      for (const field of ['model', 'effort']) localStorage.setItem(p + field + '.codex', '')
    }, pref)
    const fast = hold()
    await fresh()
    await fast.waiting
    await click('Chat history')
    await ask('Quick first message')
    assert(await button('Send message').isDisabled())
    assert(await page.locator('.agent-history').isHidden())
    assert.equal(calls.length, 1)
    await fast.release()
    await finish(2, ['codex', sol.id, ''])

    await fresh()
    await ready('codex', sol.id)
    await click('Model settings')
    await picker.selectOption(astra.id)
    await page.getByLabel('Effort', { exact: true }).selectOption('high')
    await ask('Pinned lead')
    await finish(3, ['codex', astra.id, 'high'])
    await click('Chat history')
    await page.locator('[data-chat=resume]').filter({ hasText: 'Default chat' }).click()
    await ready('codex', sol.id)
    await ask('Still the same conversation')
    await finish(4, ['codex', sol.id, ''])
    await fresh()
    await ready('codex', astra.id)
    assert.equal(await page.getByLabel('Effort', { exact: true }).inputValue(), 'high')

    await click('Model settings')
    await picker.selectOption('')
    await ask('Use CLI settings')
    await finish(5, ['codex', '', ''])
    await fresh()
    await ready('codex', '')
    await provider.selectOption('claude')
    await ready('claude', 'sonnet')
    await ask('Preferred client')
    await finish(6, ['claude', 'sonnet', ''])
    await fresh()
    await ready('claude', 'sonnet')
    await provider.selectOption('opencode')
    await ready('opencode', '')

    // A late discovery reply must not undo an explicit CLI selection.
    await page.evaluate((p) => {
      for (const key of Object.keys(localStorage)) if (key.startsWith(p)) localStorage.removeItem(key)
    }, pref)
    const late = hold()
    await fresh()
    await late.waiting
    await provider.selectOption('claude')
    await ready('claude', 'sonnet')
    await late.release()
    await ask('Keep my choice')
    await finish(7, ['claude', 'sonnet', ''])

    // A fresh user without Sol gets Sonnet even if Codex is installed.
    await page.evaluate((p) => localStorage.removeItem(p + 'provider'), pref)
    models.codex = [astra]
    await fresh()
    await ready('codex', sol.id)
    await click('Model settings')
    await click('Refresh client and models')
    await ready('codex', '')
    await fresh()
    await ready('claude', 'sonnet')
    await ask('Pick the available recommendation')
    await finish(8, ['claude', 'sonnet', ''])
    await fresh()
    await ready('claude', 'sonnet')
    await provider.selectOption('opencode')
    await ready('opencode', '')
    models.opencode = [{ id: 'account/sonnet' }]
    await click('Model settings')
    await click('Refresh client and models')
    await ready('opencode', 'account/sonnet')
    await ask('Verify this account')
    await finish(9, ['opencode', 'account/sonnet', ''])
    assert.equal(checks.at(-1), true)
    const manual = hold()
    await fresh()
    await manual.waiting
    await click('Model settings')
    await picker.selectOption('*')
    await page.getByLabel('Custom model ID').fill('private/other')
    await manual.release()
    await ready('opencode', '*')
    await ask('My own model')
    await finish(10, ['opencode', 'private/other', ''])
    assert.equal(checks.at(-1), false)
    assert.deepEqual(errors, [])
    console.log(
      'PASS automatic Sol and Sonnet, fast sends, stale discovery, explicit client, saved effort and history'
    )
  } catch (error) {
    console.error(await page.locator('#agent-pane').innerText(), errors)
    throw error
  } finally {
    await page.close()
    server.closeAllConnections()
    server.close()
  }
}
