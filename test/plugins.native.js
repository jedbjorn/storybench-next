// Confirm onboarding actually reaches the installed clients in empty user profiles.
import { launchBrowser } from './browser-driver.js'
import { start } from '../lib/server.js'
import { copyFile, mkdtemp, mkdir, realpath, rm, symlink, readFile } from 'node:fs/promises'
import { delimiter, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { windows } from './test-platform.js'
const home = await realpath(await mkdtemp(join(tmpdir(), 'Storybench onboarding ')))
let browser, page, server
try {
  const bin = join(home, 'bin')
  await mkdir(bin)
  const clis = {}
  for (const id of ['codex', 'claude', 'opencode']) {
    const client = process.env['STORYBENCH_TEST_' + id.toUpperCase()]
    assert.ok(client, 'Set STORYBENCH_TEST_' + id.toUpperCase() + ' to an installed CLI.')
    clis[id] = join(bin, id + (windows ? '.exe' : ''))
    if (windows) await copyFile(resolve(client), clis[id])
    else await symlink(resolve(client), clis[id])
  }
  const env = {
    PATH: bin + delimiter + process.env.PATH,
    HOME: home,
    TMPDIR: home,
    CODEX_HOME: join(home, '.codex'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local/share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_STATE_HOME: join(home, '.local/state'),
    NO_PROXY: '127.0.0.1,localhost',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    HTTP_PROXY: 'http://127.0.0.1:1',
    ALL_PROXY: 'http://127.0.0.1:1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    OPENCODE_DISABLE_AUTOUPDATE: 'true',
    OPENCODE_DISABLE_MODELS_FETCH: 'true',
    ...(windows && {
      SystemRoot: process.env.SystemRoot,
      USERPROFILE: home,
      APPDATA: join(home, 'AppData/Roaming'),
      LOCALAPPDATA: join(home, 'AppData/Local'),
      TEMP: home,
      TMP: home
    })
  }
  for (const dir of [env.CODEX_HOME, env.CLAUDE_CONFIG_DIR, 'test-results'])
    await mkdir(dir, { recursive: true })
  const root = join(home, 'Library')
  const app = await start(root, 0, {
    home,
    env,
    runAgent() {
      throw new Error('The native plugin fixture never runs a model.')
    },
    listModels: async () => [
      { id: 'astra-fixture', name: 'Astra fixture', efforts: ['medium', 'high'], default: true },
      { id: 'sonnet-fixture', name: 'Sonnet fixture', efforts: ['medium', 'high'] }
    ]
  })
  server = app.server
  browser = await launchBrowser()
  page = await browser.newPage({ viewport: { width: 1366, height: 960 } })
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
  await page.screenshot({ path: 'test-results/native-plugins.png' })
  const { stdout } = await promisify(execFile)(clis.opencode, ['debug', 'skill'], {
    env,
    cwd: root,
    timeout: 30000
  })
  for (const name of ['storybench-video', 'storybench-slides']) {
    assert.ok(stdout.includes(name))
    assert.ok(
      (await readFile(join(root, '.opencode/skills', name, 'SKILL.md'), 'utf8')).includes(
        'pipeline_skill'
      )
    )
  }
  await link('Delegation')
  await click('Customize preset')
  if (!(await page.getByLabel('Creative design choice 1 Model', { exact: true }).count()))
    await page.locator('.dg-role').first().getByRole('button', { name: 'Add choice' }).click()
  const models = await page
    .getByLabel('Creative design choice 1 Model', { exact: true })
    .locator('option')
    .count()
  assert.ok(models > 1)
  await page.evaluate(() => document.querySelector('.dg-table-heading').scrollIntoView())
  await page.waitForTimeout(500)
  await page.screenshot({ path: 'test-results/native-routing.png' })
  await page.getByLabel('Creative design choice 1 Model', { exact: true }).selectOption({ index: 1 })
  await click('Save preset')
  await page.getByText('Customized', { exact: true }).waitFor()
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
  await browser?.close()
  if (server) {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
  await rm(home, { recursive: true, force: true })
}
