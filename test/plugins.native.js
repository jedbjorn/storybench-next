// Confirm onboarding actually reaches the installed clients in empty user profiles.
import { launchBrowser } from './browser-driver.js'
import { start } from '../lib/server.js'
import { copyFile, mkdtemp, mkdir, realpath, rm, symlink, readFile } from 'node:fs/promises'
import { delimiter, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { windows } from './test-platform.js'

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
  try {
    const port = await new Promise((resolve, reject) => {
      let buffer = ''
      child.once('exit', () => reject(Error('OpenCode stopped before listening.')))
      child.stdout.setEncoding('utf8').on('data', (chunk) => {
        buffer += chunk.replace(/\x1b\[[0-9;]*m/g, '')
        const match = /server listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(buffer)
        if (match) resolve(match[1])
      })
    })
    const url =
      'http://127.0.0.1:' + port + '/api/skill?location%5Bdirectory%5D=' + encodeURIComponent(cwd)
    const authorization = 'Basic ' + Buffer.from('opencode:' + password).toString('base64')
    let skills = []
    for (let attempt = 0; attempt < 40; attempt++) {
      const response = await fetch(url, { headers: { authorization } })
      skills = (await response.json()).data ?? []
      if (skills.some((skill) => /^storybench-/.test(skill.id))) break
      await delay(500)
    }
    return skills
  } finally {
    try {
      if (windows) child.kill()
      else process.kill(-child.pid)
    } catch {
      /* already stopped */
    }
  }
}
const home = await realpath(await mkdtemp(join(tmpdir(), 'Storybench onboarding ')))
const output = process.env.STORYBENCH_TEST_OUTPUT || 'test-results'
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
    OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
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
  for (const dir of [env.CODEX_HOME, env.CLAUDE_CONFIG_DIR, output])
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
  await page.screenshot({ path: join(output, 'native-plugins.png') })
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
  assert.ok((await model.locator('option').count()) > 1)
  await page.locator('.dg-table-heading').scrollIntoViewIfNeeded()
  await page.screenshot({ path: join(output, 'native-routing.png') })
  await model.selectOption('sonnet-fixture')
  await click('Save preset')
  await page.waitForURL(/#agents\/delegation$/)
  await page.locator('[data-preset=balanced]').getByText('Custom choices', { exact: true }).waitFor()
  await page
    .locator('.dg-route[data-role=design]')
    .getByText('Sonnet fixture', { exact: true })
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
  await browser?.close()
  if (server) {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
  await rm(home, { recursive: true, force: true })
}
