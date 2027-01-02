import assert from 'node:assert/strict'
import test from 'node:test'
import { nativeFixture } from './page-changes/fixture.js'

const timeout = 15_000
const provider = 'fixture-openai'
const otherProvider = 'fixture-anthropic'
const otherUrl = 'https://other-provider.invalid/v1'
const firstUrl = 'https://provider-one.invalid/v1'
const nextUrl = 'https://provider-two.invalid/v1'
const firstKey = 'storybench-browser-test-key-one'
const nextKey = 'storybench-browser-test-key-two'
const otherKey = 'storybench-browser-test-key-other'
const endpoint = '/api/opencode/keys'

test('MCP setup saves, replaces and removes managed OpenCode keys without exposing them', async (t) => {
  const { origin, browserFor } = await nativeFixture(t, timeout)
  const page = await (await browserFor()).newPage({ viewport: { width: 1366, height: 900 } })
  page.setDefaultTimeout(timeout)
  const keyRequests = []
  const pageErrors = []
  const dialogs = []
  const external = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === endpoint) keyRequests.push(request)
  })
  page.on('pageerror', (error) => pageErrors.push(error.message))
  page.on('dialog', (dialog) => {
    dialogs.push(dialog.type())
    return dialog.dismiss()
  })
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin === origin) return route.continue()
    external.push(url.origin)
    return route.abort()
  })
  await page.route(
    origin + endpoint,
    (route) => {
      return route.fulfill({ status: 400, json: { error: firstKey } })
    },
    { times: 1 }
  )

  const link = (name) => page.getByRole('link', { name, exact: true })
  const panel = page.getByRole('article', { name: 'OpenCode API keys' })
  const button = (name) => panel.getByRole('button', { name, exact: true })
  const status = (message) => panel.getByRole('status').filter({ hasText: message }).waitFor()
  const providerInput = panel.getByLabel('OpenCode provider ID', { exact: true })
  const urlInput = panel.getByLabel('Provider base URL', { exact: true })
  const keyInput = panel.getByLabel('New API key', { exact: true })
  const assertFocus = async (locator, message) => {
    assert.ok(await locator.evaluate((el) => el === document.activeElement), message)
  }
  async function response(method, action) {
    const [result] = await Promise.all([
      page.waitForResponse(
        (response) => response.url() === origin + endpoint && response.request().method() === method
      ),
      action()
    ])
    return result
  }
  async function metadata(result, keys) {
    assert.ok(result.ok(), `Managed keys returned HTTP ${result.status()}`)
    assert.deepEqual(await result.json(), { keys })
  }
  async function assertNoSecrets() {
    const visibleState = await page.evaluate(() =>
      JSON.stringify([
        location.href,
        document.documentElement.outerHTML,
        Object.entries(localStorage),
        Object.entries(sessionStorage)
      ])
    )
    assert.ok(![firstKey, nextKey, otherKey].some((key) => visibleState.includes(key)))
    assert.equal(await keyInput.inputValue(), '')
  }

  await page.goto(origin)
  await link('Connect agents').click()
  await page.getByRole('heading', { name: 'Production plugins' }).waitFor()
  assert.equal(keyRequests.length, 0)
  const firstRead = await response('GET', () => link('MCP setup').click())
  assert.equal(firstRead.status(), 400)
  await panel.getByRole('alert').filter({ hasText: 'Could not load saved keys.' }).waitFor()
  assert.equal(await panel.getByText(firstKey).count(), 0)
  await metadata(await response('GET', () => button('Try again').click()), [])
  await panel.getByText('No saved keys.').waitFor()
  await assertFocus(providerInput)
  await page.getByRole('button', { name: 'Copy setup', exact: true }).first().waitFor()
  assert.equal(await keyInput.getAttribute('type'), 'password')

  await providerInput.fill(provider)
  await urlInput.fill(firstUrl)
  await keyInput.fill(firstKey)
  await page.route(
    origin + endpoint,
    (route) => {
      return route.fulfill({ status: 400, json: { error: firstKey } })
    },
    { times: 1 }
  )
  const failedSave = await response('POST', () => button('Save key').click())
  assert.equal(failedSave.status(), 400)
  await panel.getByRole('alert').waitFor()
  await assertFocus(keyInput)
  assert.equal(await providerInput.inputValue(), provider)
  assert.equal(await urlInput.inputValue(), firstUrl)
  await assertNoSecrets()
  await keyInput.fill(firstKey)
  const firstSave = await response('POST', () => button('Save key').click())
  await metadata(firstSave, [{ provider, baseUrl: firstUrl }])
  assert.ok(firstSave.request().postDataJSON().key === firstKey)
  await status('Key saved.')
  await assertFocus(button('Save key'))
  await assertNoSecrets()

  const reload = await response('GET', () => page.reload())
  await metadata(reload, [{ provider, baseUrl: firstUrl }])
  const replace = button('Replace key for ' + provider)
  await replace.click()
  await assertFocus(keyInput)
  assert.equal(await providerInput.inputValue(), provider)
  assert.equal(await providerInput.isEditable(), false)
  assert.equal(await urlInput.inputValue(), firstUrl)
  await urlInput.fill(nextUrl)
  const before = keyRequests.length
  await button('Replace key').click()
  assert.equal(await keyInput.evaluate((input) => input.validity.valueMissing), true)
  assert.equal(keyRequests.length, before)
  await assertFocus(keyInput)
  await keyInput.fill(nextKey)
  const replaced = await response('POST', () => button('Replace key').click())
  await metadata(replaced, [{ provider, baseUrl: nextUrl }])
  const replacement = replaced.request().postDataJSON()
  assert.equal(replacement.baseUrl, nextUrl)
  assert.ok(replacement.key === nextKey)
  await status('Key saved.')
  await assertNoSecrets()

  await providerInput.fill(otherProvider)
  await urlInput.fill(otherUrl)
  await keyInput.fill(otherKey)
  await metadata(await response('POST', () => button('Save key').click()), [
    { provider: otherProvider, baseUrl: otherUrl },
    { provider, baseUrl: nextUrl }
  ])
  await status('Key saved.')
  await assertNoSecrets()

  await replace.press('Enter')
  await assertFocus(keyInput)
  await urlInput.fill(firstUrl)
  const removedOther = await response('POST', () =>
    button('Remove key for ' + otherProvider).press('Enter')
  )
  assert.deepEqual(removedOther.request().postDataJSON(), { provider: otherProvider, remove: true })
  await metadata(removedOther, [{ provider, baseUrl: nextUrl }])
  await status('Key removed.')
  await assertFocus(button('Remove key for ' + provider))
  assert.equal(await providerInput.inputValue(), provider)
  assert.equal(await urlInput.inputValue(), firstUrl)
  const beforeCancel = keyRequests.length
  await button('Cancel').press('Enter')
  await assertFocus(replace, 'Cancel returns focus to the remaining provider’s Replace button')
  await button('Save key').waitFor()
  assert.equal(await providerInput.inputValue(), '')
  assert.equal(await providerInput.isEditable(), true)
  assert.equal(await urlInput.inputValue(), '')
  assert.equal(keyRequests.length, beforeCancel)
  await assertNoSecrets()

  await replace.click()
  await keyInput.fill(firstKey)
  const removed = await response('POST', () => button('Remove key for ' + provider).click())
  assert.deepEqual(removed.request().postDataJSON(), { provider, remove: true })
  await metadata(removed, [])
  await status('Key removed.')
  await assertFocus(providerInput)
  await assertNoSecrets()

  await link('Plugins').click()
  await page.getByRole('heading', { name: 'Production plugins' }).waitFor()
  const reopened = await response('GET', () => link('MCP setup').click())
  await metadata(reopened, [])
  await panel.getByText('No saved keys.').waitFor()
  assert.deepEqual(
    keyRequests.map((request) => request.method()),
    ['GET', 'GET', 'POST', 'POST', 'GET', 'POST', 'POST', 'POST', 'POST', 'GET']
  )
  assert.ok(keyRequests.every((request) => request.url() === origin + endpoint))
  assert.deepEqual(dialogs, [])
  assert.deepEqual(pageErrors, [])
  assert.deepEqual(external, [])
})
