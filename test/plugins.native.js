// Confirm onboarding actually reaches the installed clients in empty user profiles.
import { launchBrowser } from './browser-driver.js'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { windows } from './test-platform.js'
import {
  configureCodex,
  localPage,
  nativeClientFixture,
  screenshot,
  startNativeClientServer
} from './native-client-fixture.js'

// OpenCode 2 has no skill debug command. Ask a private server, which loads a
// directory's skills after its first request. No model is called.
async function openCodeSkills(executable, env, cwd) {
  const password = randomBytes(16).toString('hex')
  const child = spawn(executable, ['serve', '--hostname=127.0.0.1', '--port=0'], {
    cwd,
    env: { ...env, OPENCODE_PASSWORD: password, OPENCODE_SERVER_PASSWORD: password },
    stdio: ['ignore', 'pipe', 'ignore'],
    detached: !windows
  })
  const ready = Promise.withResolvers()
  const closed = new Promise((resolve) => child.once('close', resolve))
  child.once('error', ready.reject)
  closed.then(() => ready.reject(Error('OpenCode stopped before listening.')))
  let buffer = ''
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    buffer = (buffer + chunk).slice(-6000)
    const match = /server listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(
      buffer.replace(/\x1b\[[0-9;]*m/g, '')
    )
    if (match) ready.resolve(match[1])
  })
  const timeout = setTimeout(() => ready.reject(Error('OpenCode did not announce a port.')), 15000)
  try {
    const port = await ready.promise.finally(() => clearTimeout(timeout))
    const url =
      'http://127.0.0.1:' + port + '/api/skill?location%5Bdirectory%5D=' + encodeURIComponent(cwd)
    const authorization = 'Basic ' + Buffer.from('opencode:' + password).toString('base64')
    let skills = []
    for (let attempt = 0; attempt < 40; attempt++) {
      const response = await fetch(url, {
        headers: { authorization },
        signal: AbortSignal.timeout(5000)
      })
      assert.ok(response.ok, 'OpenCode skills endpoint: ' + response.status)
      skills = (await response.json()).data ?? []
      if (skills.some((skill) => /^storybench-/.test(skill.id))) break
      await delay(500)
    }
    return skills
  } finally {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try {
        if (windows) child.kill('SIGKILL')
        else process.kill(-child.pid, 'SIGKILL')
      } catch (error) {
        if (error.code !== 'ESRCH') throw error
      }
    }
    await closed
  }
}
const profile = await nativeClientFixture(['codex', 'claude', 'opencode'])
const { clis, env, root } = profile
let browser, page, app
try {
  await configureCodex(env, 'http://127.0.0.1:1')
  app = await startNativeClientServer(profile)
  browser = await launchBrowser()
  page = await localPage(browser, { width: 1366, height: 960 })
  page.setDefaultTimeout(45000)
  const click = (name) => page.getByRole('button', { name, exact: true }).first().click()
  const link = (name) => page.getByRole('link', { name, exact: true }).first().click()
  await page.goto(app.url)
  await link('Set up agents')
  await click('Install for all detected clients')
  await click('Install plugins')
  await page.locator('[data-client] [data-dg=remove]').nth(2).waitFor()
  assert.equal(
    await page.getByText('Installed', { exact: true }).count(),
    3,
    await page.locator('#view').innerText()
  )
  await screenshot(page, 'native-plugins.png')
  const skills = await openCodeSkills(clis.opencode, env, root)
  for (const name of ['storybench-video', 'storybench-slides']) {
    assert.ok(
      skills.some((skill) => skill.id === name && skill.path.includes('.opencode')),
      JSON.stringify(skills.map((skill) => skill.id))
    )
    assert.ok(
      (await readFile(join(root, '.opencode/skills', name, 'SKILL.md'), 'utf8')).includes(
        'pipeline_skill'
      )
    )
  }
  await link('Delegation')
  await click('Edit presets')
  await page.waitForURL(/#agents\/delegation\/edit$/)
  const design = page.locator('.dg-role[data-role=design]')
  await design.waitFor()
  const model = design.getByLabel('Creative design choice 1 Model', { exact: true })
  if (!(await model.count())) await design.getByRole('button', { name: 'Add choice' }).click()
  await design.getByLabel('Creative design choice 1 Client', { exact: true }).selectOption('codex')
  const current = await model.inputValue()
  const choice = await model
    .locator('option')
    .evaluateAll(
      (options, currentValue) =>
        options
          .filter(
            (option) =>
              option.value && option.value !== currentValue && !option.text.endsWith(' · unavailable')
          )
          .map((option) => ({ id: option.value, name: option.text }))[0],
      current
    )
  assert.ok(choice, 'The installed Codex CLI must report a model choice in its local catalog.')
  await page.locator('.dg-table-heading').scrollIntoViewIfNeeded()
  await screenshot(page, 'native-routing.png')
  await model.selectOption(choice.id)
  await click('Save preset')
  await page.waitForURL(/#agents\/delegation$/)
  await page.locator('[data-preset=balanced]').getByText('Custom choices', { exact: true }).waitFor()
  await page
    .locator('.dg-route[data-role=design]')
    .getByText(choice.name, { exact: true })
    .first()
    .waitFor()
  await link('Plugins')
  for (const id of ['codex', 'claude', 'opencode']) {
    const remove = page.locator('[data-client=' + id + '] [data-dg=remove]')
    await remove.click()
    await click('Remove plugins')
    await remove.waitFor({ state: 'hidden' })
  }
  assert.equal(await page.getByText('Installed', { exact: true }).count(), 0)
  console.log(
    'PASS browser installed and removed both Storybench plugins for all three local CLIs and verified OpenCode skill discovery'
  )
} catch (e) {
  if (page) console.error((await page.locator('#view').innerText()).slice(0, 1200))
  throw e
} finally {
  try {
    await browser?.close()
  } finally {
    try {
      await app?.stop()
    } finally {
      await profile.dispose()
    }
  }
}
