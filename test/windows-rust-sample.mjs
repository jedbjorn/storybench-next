import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdtemp, realpath, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const [exe, dependencies] = process.argv.slice(2)
assert.ok(exe && dependencies, 'Pass the staged Storybench executable and npm directory')
const binary = resolve(exe)
await access(binary)
const { chromium } = createRequire(resolve(dependencies, 'package.json'))('playwright-core')
const local = createServer()
local.listen(0, '127.0.0.1')
await once(local, 'listening')
const port = String(local.address().port)
local.close()
await once(local, 'close')
const url = 'http://127.0.0.1:' + port
const work = await mkdtemp(join(tmpdir(), 'storybench windows sample '))
const root = join(work, 'Sample library')
const flags = ['--root', root, '--port', port]
const probe = () => execFileSync(binary, ['probe', ...flags], { cwd: work, encoding: 'utf8' }).trim()
let child
let closed
let browser
let stderr = ''
try {
  assert.equal(probe(), 'start')
  child = spawn(binary, ['serve', ...flags, '--shutdown-on-stdin-close'], {
    cwd: work,
    stdio: ['pipe', 'ignore', 'pipe']
  })
  closed = new Promise((done) => {
    child.once('close', (...status) => done(status))
  })
  child.on('error', (error) => { stderr += error.message })
  child.stdin.on('error', () => {})
  child.stderr.setEncoding('utf8').on('data', (data) => { stderr += data })

  let identity
  for (let attempt = 0; attempt < 60; attempt++) {
    assert.equal(child.exitCode, null, stderr)
    try {
      const response = await fetch(url + '/api/identity', { signal: AbortSignal.timeout(1000) })
      if (response.ok) identity = await response.json()
    } catch (error) {
      if (error.cause?.code !== 'ECONNREFUSED' && error.name !== 'TimeoutError') throw error
    }
    if (identity) break
    await delay(250)
  }
  assert.equal(identity?.app, 'storybench-next', stderr)
  assert.equal(identity.root.replace(/^\\\\\?\\/, ''), await realpath(root))
  assert.equal(probe(), 'open')
  for (const asset of ['templates.js', 'arc-choice.js', 'lucide.js', 'inter.woff2', 'manrope.woff2']) {
    const response = await fetch(url + '/' + asset)
    assert.ok(response.ok && (await response.arrayBuffer()).byteLength > 0, asset)
  }

  browser = await chromium.launch(process.env.CHROMIUM
    ? { executablePath: process.env.CHROMIUM }
    : { channel: 'msedge' })
  const context = await browser.newContext()
  await context.route('**/*', (route) => new URL(route.request().url()).hostname === '127.0.0.1'
    ? route.continue()
    : route.abort())
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(url)
  const click = (name) => page.getByRole('button', { name, exact: true }).click()
  await click('Try sample deck')
  await click('Create sample')
  const deck = page.frameLocator('iframe[title="Live deck"]')
  await deck.locator('#departure.is-active').waitFor()
  await click('Next slide')
  await deck.locator('#route.is-active').waitFor()
  await click('Next stage')
  await deck.locator('#route [data-stage="2"]').waitFor()
  assert.deepEqual(errors, [])
  console.log('PASS native probe, packaged assets, sample deck and slide controls')
} finally {
  try {
    await browser?.close()
  } finally {
    try {
      if (child) {
        child.stdin.end()
        const status = await Promise.race([closed, delay(15000, null, { ref: false })])
        if (!status) {
          child.kill()
          await closed
          throw Error('Native server did not stop when stdin closed')
        }
        assert.deepEqual(status, [0, null], stderr)
        assert.equal(probe(), 'start')
      }
    } finally {
      await rm(work, { recursive: true, force: true })
    }
  }
}
