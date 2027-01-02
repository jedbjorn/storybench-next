// Run with node --test test/import-now.browser.js after cargo build --bin storybench.
// Linux drives the real picker command through PATH, without opening a user's desktop.
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'

const binary = resolve(
  process.env.STORYBENCH_BIN ||
    join(process.env.CARGO_TARGET_DIR || join(import.meta.dirname, '../target'), 'debug/storybench')
)
const cache = resolve(process.env.STORYBENCH_TEST_CACHE || join(homedir(), '.cache/storybench-next'))

test(
  'Source imports run when selected or called, with no pending UI',
  { skip: process.platform !== 'linux', timeout: 60000 },
  checkImports
)

async function checkImports(t) {
  await mkdir(cache, { recursive: true })
  const trial = await mkdtemp(join(cache, 'import-now-'))
  // Use visible input paths for Store and a short Chromium socket path.
  const alias = await mkdtemp('/tmp/storybench-picker-')
  const camera = join(alias, 'Camera')
  const root = join(trial, 'Library')
  const bin = join(trial, 'bin')
  const env = { HOME: trial, PATH: bin, TMPDIR: trial, TOKIO_WORKER_THREADS: '2' }
  let browser, child, exited
  t.after(async () => {
    try {
      await browser?.close()
    } finally {
      if (child) {
        child.stdin.end()
        const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
        const [code] = await exited.finally(() => clearTimeout(timer))
        assert.equal(code, 0)
      }
    }
  })
  t.after(async () => {
    await rm(alias, { recursive: true, force: true })
    await rm(trial, { recursive: true, force: true })
  })
  await mkdir(join(trial, 'input'))
  await symlink(join(trial, 'input'), camera)
  await symlink(trial, join(alias, 'tmp'))
  await mkdir(bin)
  await writeFile(
    join(bin, 'kdialog'),
    '#!/bin/sh\n/bin/cat "$HOME/selection"\nexit "$(/bin/cat "$HOME/status")"\n',
    { mode: 0o700 }
  )
  child = spawn(binary, ['serve', '--root', root, '--port', '0', '--shutdown-on-stdin-close'], {
    cwd: trial,
    env,
    stdio: ['pipe', 'pipe', 'inherit']
  })
  exited = once(child, 'close')
  const lines = createInterface({ input: child.stdout })
  const [first] = await once(lines, 'line', { signal: AbortSignal.timeout(15000) })
  const url = first.match(/http:\/\/127\.0\.0\.1:\d+/)[0]
  const api = (path, body) => {
    const headers = { Origin: url, 'X-Storybench': '1' }
    const post = { method: 'POST', headers, body: JSON.stringify(body) }
    return fetch(url + '/api/' + path, body === undefined ? {} : post)
  }
  assert.deepEqual(await (await api('identity')).json(), { app: 'storybench-next', root })
  const project = await (await api('create', { name: 'Rushes', template: 'walkthrough' })).json()
  const shared = await (await api('create', { name: 'Series', projectOnly: true })).json()
  const { id } = project
  const destination = join(root, project.folder, 'Source')
  const take = join(camera, 'Day 1.txt')
  await writeFile(take, 'first')
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || '/usr/bin/chromium',
    env: { ...env, PATH: '/usr/bin:/bin', LANG: 'C.UTF-8', TMPDIR: join(alias, 'tmp') }
  })
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  page.setDefaultTimeout(10000)
  const errors = []
  const requests = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('dialog', async (dialog) => {
    errors.push(dialog.message())
    await dialog.dismiss()
  })
  await page.route('**/*', (route) => {
    const { origin, pathname } = new URL(route.request().url())
    if (origin !== url) return route.abort()
    if (/^\/api\/(pick-source|import-|inbox)/.test(pathname)) requests.push(pathname)
    return route.continue()
  })
  await page.goto(url + '/#p/' + id + '/assets')
  const field = page.getByLabel('Folder in Source (optional)')
  const button = page.getByRole('button', { name: 'Import from disk…' })
  const toast = (text) => page.locator('.toast').filter({ hasText: text }).waitFor()
  async function pick(projectId, paths, status = 0) {
    // KDialog's --getopenurl displays spaces but escapes literal percents,
    // URL delimiters and line breaks inside each path.
    const urls = paths.map((path) => pathToFileURL(path).href.replaceAll('%20', ' '))
    await writeFile(join(trial, 'selection'), urls.join('\n') + '\n')
    await writeFile(join(trial, 'status'), String(status))
    const path = '/api/pick-source/' + projectId
    const response = page.waitForResponse(url + path)
    await button.click()
    const result = await response
    assert.deepEqual(requests.splice(0), [path])
    assert.equal(await page.locator('dialog[open], .import-requests').count(), 0)
    return result
  }

  await field.fill(' /recordings/day 1/ ')
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  // Even if a cancelled picker printed a path, leave the original in place.
  const cancelled = await pick(id, [take], 1)
  assert.deepEqual(await cancelled.json(), { files: [], skipped: [], bytes: 0 })
  await toast('Import cancelled')
  assert.equal(await readFile(take, 'utf8'), 'first')
  const pickerError = await pick(id, [take], 2)
  assert(!pickerError.ok())
  assert.equal(await readFile(take, 'utf8'), 'first')
  const failed = await pick(id, [take, join(camera, 'missing.txt')])
  assert.equal(failed.status(), 404)
  await toast('Not found')
  assert.equal(await readFile(take, 'utf8'), 'first')
  assert(!existsSync(join(destination, 'recordings')))
  const untouched = await (await api('history/' + id)).json()
  assert.equal(untouched.at(-1).revision, project.revision)

  const picked = await pick(id, [take])
  assert.deepEqual(picked.request().postDataJSON(), { folder: 'recordings/day 1' })
  const receipt = await picked.json()
  assert.equal(receipt.files[0].path, 'Source/recordings/day 1/Day 1.txt')
  assert.equal(receipt.files[0].originalRemoved, true)
  assert(!('token' in receipt) && !existsSync(take))
  assert.equal(await readFile(join(destination, 'recordings/day 1/Day 1.txt'), 'utf8'), 'first')
  await toast('Moved 1 file into Source/recordings/day 1')
  await page.locator('[data-path="source/recordings/day 1/day 1.txt"]').waitFor()
  assert.equal(await field.inputValue(), '')
  const history = await (await api('history/' + id)).json()
  assert.equal(history.at(-1).actor, 'user')

  // An external MCP call commits immediately while Assets is open.
  await field.fill('next shoot')
  await writeFile(take, 'second')
  const request = {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'import_source', arguments: { projectId: id, paths: [take] } }
  }
  const output = execFileSync(binary, ['mcp', '--root', root], {
    cwd: trial,
    env,
    input: JSON.stringify(request) + '\n',
    encoding: 'utf8',
    timeout: 10000
  })
  const { result } = JSON.parse(output)
  assert.equal(JSON.parse(result.content[0].text).files[0].path, 'Source/Day 1.txt')
  assert(!existsSync(take))
  assert.equal(await readFile(join(destination, 'Day 1.txt'), 'utf8'), 'second')
  await page.locator('[data-path="source/day 1.txt"]').waitFor()
  assert.equal(await field.inputValue(), 'next shoot')
  assert.equal(await page.locator('dialog[open], .import-requests, [data-approve]').count(), 0)
  assert(!existsSync(join(root, '.storybench/import-requests')))
  for (const route of ['import-request', 'import-source'])
    assert.equal((await api(route + '/' + id, {})).status, 404)
  assert.equal((await api('import-requests/' + id)).status, 404)

  // Give the selected file a similarly named neighbor in a directory whose
  // whitespace was removed. Neither URL decoding nor splitting may pick it.
  const spaced = join(camera, 'Day 2 \n')
  const neighbor = join(camera, 'Day 2')
  await mkdir(spaced)
  await mkdir(neighbor)
  const name = 'Camera %0A #+.txt'
  const unselected = join(neighbor, name)
  await writeFile(unselected, 'leave me')
  const batch = [
    { from: join(spaced, name), path: 'Source/next shoot/' + name, text: 'wide shot' },
    {
      from: join(camera, 'Second angle.txt'),
      path: 'Source/next shoot/Second angle.txt',
      text: 'close shot'
    }
  ]
  for (const { from, text } of batch) await writeFile(from, text)
  const multiple = await pick(
    id,
    batch.map(({ from }) => from)
  )
  assert.equal(multiple.status(), 200)
  const selected = await multiple.json()
  assert.deepEqual(selected.skipped, [])
  assert.deepEqual(
    selected.files.map(({ from, path, originalRemoved }) => ({ from, path, originalRemoved })),
    batch.map(({ from, path }) => ({ from, path, originalRemoved: true }))
  )
  for (const { from, path, text } of batch) {
    assert(!existsSync(from))
    assert.equal(await readFile(join(root, project.folder, path), 'utf8'), text)
  }
  assert.equal(await readFile(unselected, 'utf8'), 'leave me')
  await toast('Moved 2 files into Source/next shoot')

  // A file in the destination blocks the second item after the first has
  // staged. Neither original should move, and no partial import should remain.
  const blocked = join(camera, 'Day 1.txt')
  const good = join(camera, 'Other.txt')
  await mkdir(blocked)
  await writeFile(join(blocked, 'clip.txt'), 'blocked')
  await writeFile(good, 'preserve')
  await field.clear()
  const conflict = await pick(id, [good, blocked])
  assert(!conflict.ok())
  assert.equal(await readFile(good, 'utf8'), 'preserve')
  assert.equal(await readFile(join(blocked, 'clip.txt'), 'utf8'), 'blocked')
  assert.equal(await readFile(join(destination, 'Day 1.txt'), 'utf8'), 'second')
  assert(!existsSync(join(destination, 'Other.txt')))

  // Hold the first refresh after a successful move, then fail only that read.
  const clip = join(camera, 'Final.txt')
  await writeFile(clip, 'last take')
  await field.fill('finals')
  const refresh = Promise.withResolvers()
  await page.route(url + '/api/state?project=' + id, refresh.resolve, { times: 1 })
  const moved = await pick(id, [clip])
  assert.equal((await moved.json()).files[0].originalRemoved, true)
  const route = await refresh.promise
  const message = 'Moved 1 file into Source/finals'
  await toast(message)
  await route.fulfill({ status: 503, json: { error: 'State unavailable' } })
  await toast(message + ' · Could not refresh Assets · State unavailable')
  assert(!existsSync(clip))
  assert.equal(await readFile(join(destination, 'finals/Final.txt'), 'utf8'), 'last take')
  // Page synchronization retries the read without replaying the picker.
  await page.locator('[data-path="source/finals/final.txt"]').waitFor()
  assert.deepEqual(requests, [])

  await page.goto(url + '/#p/' + shared.id + '/assets')
  await page.getByRole('heading', { name: /Shared assets/ }).waitFor()
  await writeFile(join(blocked, '.sidecar'), 'skip')
  const folder = await pick(shared.id, [blocked])
  assert.equal((await folder.json()).skipped[0].reason, 'hidden')
  await toast('1 skipped · .sidecar (hidden)')
  assert.equal(await readFile(join(blocked, '.sidecar'), 'utf8'), 'skip')
  const readOnly = process.getuid() !== 0
  if (readOnly) await chmod(camera, 0o555)
  try {
    const imported = await pick(shared.id, [good])
    assert.deepEqual(imported.request().postDataJSON(), {})
    assert.equal((await imported.json()).files[0].originalRemoved, !readOnly)
    await toast(readOnly ? '1 original kept' : 'Moved 1 file into Source')
    assert.equal(existsSync(good), readOnly)
    assert.equal(await readFile(join(root, shared.folder, 'Source/Other.txt'), 'utf8'), 'preserve')
  } finally {
    await chmod(camera, 0o700)
  }
  assert.deepEqual(requests, [])
  assert.deepEqual(errors, [])
}
