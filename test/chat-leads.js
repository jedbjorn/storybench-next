import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { start } from '../lib/server.js'
import { clientName } from './test-platform.js'

const balanced = { preset: 'balanced', client: 'Codex', model: 'gpt-6.2-sol · low' }
const quality = { ...balanced, preset: 'quality' }
const edited = { ...quality, model: 'gpt-6.3-astra · high' }
const fallback = { ...balanced, client: 'Claude Code', model: 'claude-sonnet-5' }

export async function checkChatLeads(browser, fixtures, output) {
  const home = join(fixtures, 'Lead choices')
  const stateDir = join(home, '.local', 'state', 'storybench-next')
  const legacyPresetPath = join(stateDir, 'delegation-presets.json')
  const legacy = JSON.stringify({
    preset: 'iteration',
    edits: { iteration: [{ id: 'design', label: 'Old design', choices: [] }] }
  })
  await mkdir(stateDir, { recursive: true })
  await writeFile(legacyPresetPath, legacy)
  const calls = []
  const models = {
    codex: [
      { id: 'gpt-6.3-astra', default: true, efforts: ['medium', 'high'] },
      { id: 'gpt-6.2-sol', efforts: ['low', 'high'], defaultEffort: 'low' }
    ],
    claude: [
      { id: 'claude-opus-5', default: true, efforts: ['medium', 'high'] },
      { id: 'claude-sonnet-5', efforts: ['medium', 'high'] }
    ],
    opencode: [{ id: 'local/offline', default: true }, { id: 'other/sonnet' }]
  }
  let signedOut = false
  const { url, store, server } = await start(join(home, 'Library'), 0, {
    home,
    env: { PATH: fixtures },
    listModels: async ({ executable, onSignInRequired }) => {
      const client = clientName(executable)
      if (client === 'codex' && signedOut) onSignInRequired()
      return models[client]
    },
    async runAgent({ executable, model, effort, sessionId, cwd, onSession, onText }) {
      calls.push({ client: clientName(executable), model, effort, sessionId, cwd })
      onSession(sessionId || 'lead-' + calls.length)
      onText('Lead reply ' + calls.length)
    }
  })
  const context = await browser.newContext({ viewport: { width: 1380, height: 910 } })
  const errors = []
  const newTab = async () => {
    const page = await context.newPage()
    page.setDefaultTimeout(9000)
    page.on('pageerror', (e) => errors.push(e.message))
    const button = (name) => page.getByRole('button', { name, exact: true })
    const field = page.getByLabel('Message agent')
    const pane = page.locator('#agent-pane')
    const send = async (text) => {
      await field.fill(text)
      await button('Send message').click()
    }
    const ready = async (selection) => {
      try {
        await page.waitForFunction(({ preset, client, model }) => {
          const pane = document.querySelector('#agent-pane')
          return (
            pane.querySelector('.agent-presets [aria-pressed=true]')?.dataset.preset === preset &&
            pane.querySelector('[data-chat=client]').textContent === client &&
            pane.querySelector('[data-chat=selection]').textContent === model
          )
        }, selection)
      } catch (error) {
        console.error('Expected chat selection', selection, await pane.innerText(), errors)
        throw error
      }
    }
    const open = async (project) => {
      await page.goto(url + '/#p/' + project.id + '/story')
      await button('Agent').click()
    }
    const finished = async (count, expected) => {
      await page.getByText('Lead reply ' + count, { exact: true }).waitFor()
      await button('Stop agent').waitFor({ state: 'hidden' })
      assert.equal(calls.length, count)
      assert.deepEqual(calls.at(-1), expected)
    }
    return { page, button, field, pane, send, ready, open, finished }
  }
  const firstCatalog = Promise.withResolvers()
  const releaseCatalog = Promise.withResolvers()
  try {
    const project = await store.create({ name: 'Lead choices', template: 'blank' })
    const other = await store.create({ name: 'Second production', template: 'blank' })
    const first = await newTab()
    const second = await newTab()
    const oldKeys = {
      ['storybench.agent.' + store.root + '.provider']: 'claude',
      ['storybench.agent.' + store.root + '.model.claude']: 'claude-opus-5',
      ['storybench.agent.' + store.root + '.effort.claude']: 'high'
    }
    await first.page.addInitScript((values) => {
      for (const [key, value] of Object.entries(values)) localStorage.setItem(key, value)
    }, oldKeys)
    const endpoint = '**/api/chat/' + project.id
    await first.page.route(endpoint, async (route) => {
      const request = route.request()
      const data = request.postDataJSON()
      if (data.action === 'catalog' && !data.override) {
        firstCatalog.resolve(request)
        await releaseCatalog.promise
      }
      await route.continue()
    })

    await first.open(project)
    const request = await firstCatalog.promise
    await first.field.fill('Default chat')
    assert(await first.button('Send message').isDisabled())
    assert.equal(calls.length, 0)
    // Let a newer provider choice finish before the original preset preview.
    await first.button('Chat settings').click()
    await first.pane.getByLabel('Provider', { exact: true }).selectOption('claude')
    await first.ready({ ...fallback, model: 'claude-opus-5' })
    releaseCatalog.resolve()
    await (await request.response()).finished()
    await first.page.unroute(endpoint)
    await first.ready({ ...fallback, model: 'claude-opus-5' })
    await first.button('Follow preset').click()
    await first.ready(balanced)
    await first.button('Close settings').click()
    assert.deepEqual(await first.pane.locator('.agent-presets [data-preset]').allTextContents(), [
      'Balanced',
      'Eco',
      'Quality'
    ])
    assert.equal(await first.pane.getByRole('combobox').count(), 0)
    await first.pane.locator('[data-chat=selection]').click()
    const picker = first.pane.getByRole('group', { name: 'This chat' })
    assert.equal(await picker.getByLabel('Provider').inputValue(), 'codex')
    assert.equal(await picker.getByLabel('Model').inputValue(), 'gpt-6.2-sol')
    // The preview shows low, but the preset requests the client's effort.
    assert.equal(await picker.getByLabel('Effort').inputValue(), '')
    await first.button('Close settings').click()
    assert.deepEqual(
      await first.page.evaluate(
        (keys) => keys.map((key) => localStorage.getItem(key)),
        Object.keys(oldKeys)
      ),
      [null, null, null]
    )
    await first.page.screenshot({ path: join(output, 'chat-recommended.png') })
    await first.button('Send message').click()
    await first.finished(1, {
      client: 'codex',
      model: 'gpt-6.2-sol',
      effort: '',
      sessionId: undefined,
      cwd: join(store.root, project.folder)
    })

    await second.open(other)
    await second.ready(balanced)
    await first.button('Quality').click()
    await first.ready(quality)
    await second.page.bringToFront()
    await second.ready(quality)

    // Hold back preset updates in this tab while the other one edits the global route.
    await second.page.route('**/api/changes', async (route) => {
      const response = await route.fetch()
      const json = await response.json()
      delete json.presetState
      await route.fulfill({ response, json })
    })
    await first.button('Edit presets').click()
    await first.page.waitForURL(/#agents\/delegation\/edit$/)
    await first.page
      .getByLabel('Main chat choice 1 Model', { exact: true })
      .selectOption('gpt-6.3-astra')
    await first.page.getByLabel('Main chat choice 1 Effort', { exact: true }).selectOption('high')
    await first.button('Save preset').click()
    await first.page.waitForURL(/#agents\/delegation$/)

    await first.open(project)
    await first.ready(edited)
    await first.send('Continue with the edited preset')
    await first.finished(2, {
      client: 'codex',
      model: 'gpt-6.3-astra',
      effort: 'high',
      sessionId: 'lead-1',
      cwd: join(store.root, project.folder)
    })

    await second.ready(quality)
    const obsoleteSend = await second.page.evaluate(async (id) => {
      const response = await fetch('/api/chat/' + id, {
        method: 'POST',
        headers: { 'X-Storybench': '1' },
        body: JSON.stringify({
          action: 'send',
          text: 'Obsolete provider override',
          surface: { mode: 'video', page: 'story' },
          provider: 'claude',
          model: 'claude-opus-5',
          effort: 'high'
        })
      })
      return { status: response.status, ...(await response.json()) }
    }, other.id)
    assert.equal(obsoleteSend.status, 400)
    assert.match(obsoleteSend.error, /Edit presets/)
    await second.send('Keep this draft when the preset changes')
    await second.pane.getByText(/preset or client changed/i).waitFor()
    assert.equal(calls.length, 2)
    assert.equal(await second.field.inputValue(), 'Keep this draft when the preset changes')
    await second.ready(edited)
    await second.button('Send message').click()
    await second.finished(3, {
      client: 'codex',
      model: 'gpt-6.3-astra',
      effort: 'high',
      sessionId: undefined,
      cwd: join(store.root, other.folder)
    })
    await second.page.unroute('**/api/changes')

    signedOut = true
    await second.button('Chat settings').click()
    await second.button('Refresh client and models').click()
    await second.ready({ ...fallback, preset: 'quality' })
    await second.button('Close settings').click()
    await second.button('Balanced').click()
    await second.ready(fallback)
    await second.button('Start a new chat').click()
    await second.ready(fallback)
    await second.send('Use the available lead')
    await second.finished(4, {
      client: 'claude',
      model: 'claude-sonnet-5',
      effort: '',
      sessionId: undefined,
      cwd: join(store.root, other.folder)
    })
    await first.page.bringToFront()
    await first.ready(fallback)
    await first.button('Start a new chat').waitFor()
    assert(await first.field.isDisabled())

    await second.page.setViewportSize({ width: 390, height: 844 })
    await second.button('Chat settings').click()
    const permission = second.page.getByRole('checkbox', { name: 'Ask each time' })
    assert.equal(await permission.isChecked(), false)
    await permission.check()
    await second.pane.getByText(/You review each tool permission request/).waitFor()
    const provider = second.pane.getByLabel('Provider', { exact: true })
    const model = second.pane.getByLabel('Model', { exact: true })
    const effort = second.pane.getByLabel('Effort', { exact: true })
    assert.equal(await provider.inputValue(), 'claude')
    assert.equal(await model.inputValue(), 'claude-sonnet-5')
    assert(await second.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    await second.page.screenshot({ path: join(output, 'chat-recommended-mobile.png') })

    await model.focus()
    await model.selectOption('claude-opus-5')
    await second.ready({ ...fallback, model: 'claude-opus-5' })
    assert(await model.evaluate((el) => document.activeElement === el))
    await effort.focus()
    await effort.selectOption('high')
    const custom = { ...fallback, model: 'claude-opus-5 · high' }
    await second.ready(custom)
    assert(await effort.evaluate((el) => document.activeElement === el))
    await second.page.screenshot({ path: join(output, 'chat-custom-mobile.png') })
    await second.page.setViewportSize({ width: 1380, height: 910 })
    await second.button('Eco').click()
    await second.ready({ ...custom, preset: 'eco' })
    await first.ready({ ...fallback, preset: 'eco' })
    await second.send('Only change this conversation')
    const continued = {
      client: 'claude',
      model: 'claude-opus-5',
      effort: 'high',
      sessionId: 'lead-4',
      cwd: join(store.root, other.folder)
    }
    await second.finished(5, continued)
    await second.page.reload()
    await second.button('Agent').click()
    await second.ready({ ...custom, preset: 'eco' })
    await second.button('Balanced').click()
    await second.ready(custom)
    await second.button('Chat settings').click()
    await second.button('Follow preset').click()
    await second.ready(fallback)
    assert(await provider.evaluate((el) => document.activeElement === el))
    await second.send('Use my preset again')
    await second.finished(6, { ...continued, model: 'claude-sonnet-5', effort: '' })
    await second.page.reload()
    await second.button('Agent').click()
    await second.ready(fallback)

    await second.field.fill('Keep this draft when switching providers')
    await second.button('Chat settings').click()
    await provider.selectOption('codex')
    await second.pane.getByText(/is signed out/).waitFor()
    assert(await second.button('Send message').isDisabled())
    await provider.selectOption('opencode')
    const local = { ...balanced, client: 'OpenCode', model: 'local/offline' }
    await second.ready(local)
    assert(await effort.isDisabled())
    assert.equal(await model.inputValue(), '')
    assert(await second.field.isDisabled())
    await model.selectOption('other/sonnet')
    await second.ready({ ...local, model: 'other/sonnet' })
    await second.button('Start a new chat').click()
    await second.pane.getByText('Shape the story').waitFor()
    await second.ready({ ...local, model: 'other/sonnet' })
    assert.equal(await second.field.inputValue(), 'Keep this draft when switching providers')
    await second.button('Chat history').click()
    await second.pane.locator('[data-chat=resume]').filter({ hasText: 'Use the available lead' }).click()
    await second.ready(fallback)
    assert.equal(await second.field.inputValue(), '')
    await second.button('New chat').click()
    await second.ready({ ...local, model: 'other/sonnet' })
    assert.equal(await second.field.inputValue(), 'Keep this draft when switching providers')
    await second.button('Send message').click()
    await second.finished(7, {
      ...continued,
      client: 'opencode',
      model: 'other/sonnet',
      effort: '',
      sessionId: undefined
    })
    await second.button('New chat').click()
    await second.ready(fallback)
    await second.button('Chat history').click()
    await second.pane
      .locator('[data-chat=resume]')
      .filter({ hasText: 'Keep this draft when switching providers' })
      .click()
    await second.ready({ ...local, model: 'other/sonnet' })

    assert.equal(await readFile(legacyPresetPath, 'utf8'), legacy)
    assert.deepEqual(errors, [])
    console.log(
      'PASS app-wide presets, per-chat model choices, signed-out provider, stale tabs, history, mobile and Ask each time'
    )
  } catch (error) {
    console.error(errors)
    for (const page of context.pages())
      console.error(page.url(), (await page.locator('body').innerText()).slice(-1200))
    throw error
  } finally {
    releaseCatalog.resolve()
    await context.close()
    server.closeAllConnections()
    server.close()
  }
}
