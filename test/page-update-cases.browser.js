// cargo build --offline --locked --bin storybench
// node --test test/page-update-cases.browser.js  (Node 24+, Chromium, FFmpeg with libvpx)
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { chromium } from 'playwright-core'
import { chromiumExecutable } from '../lib/platform.js'
import { localPage, nativeClientFixture, startNativeClientServer } from './native-client-fixture.js'
import { shellFixture, windows } from './test-platform.js'
import { fixtures } from './rust/fixtures.mjs'

const binary = resolve(
  process.env.STORYBENCH_BIN ||
    join(
      process.env.CARGO_TARGET_DIR || join(import.meta.dirname, '../target'),
      'debug',
      windows ? 'storybench.exe' : 'storybench'
    )
)
const button = (page, name) => page.getByRole('button', { name, exact: true })
const route = (p, view) => '#p/' + p.id + '/' + view

async function setup(t, agent) {
  const cleanup = new AsyncDisposableStack()
  t.after(() => cleanup.disposeAsync())
  const fixture = await nativeClientFixture([])
  cleanup.defer(fixture.dispose)
  const { dir, root, env } = fixture
  const isolated = { ...env, PATH: join(dir, 'bin') }
  if (agent) cleanup.defer(await agent(dir, isolated))
  const server = await startNativeClientServer({ ...fixture, env: isolated }, binary)
  cleanup.defer(server.stop)
  const browser = await chromium.launch({
    executablePath: chromiumExecutable({ bundled: chromium.executablePath() }),
    env: {
      ...env,
      // Chromium's SingletonSocket exceeds the Unix path limit in nested caches.
      TMPDIR: windows ? env.TMPDIR : '/tmp',
      DISPLAY: process.env.DISPLAY,
      XAUTHORITY: process.env.XAUTHORITY
    },
    headless: !process.env.HEADED,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
  })
  cleanup.defer(() => browser.close())
  const { request, url } = server
  async function open(hash) {
    const page = await localPage(browser, { width: 1440, height: 900 })
    page.setDefaultTimeout(12_000)
    const errors = []
    let reads = 0
    page.on('pageerror', (err) => errors.push(err.message))
    page.on('request', (req) => {
      if (new URL(req.url()).pathname === '/api/state') reads++
    })
    await page.goto(url + '/' + hash)
    await page.locator('#view').waitFor({ state: 'attached' })
    const document = await page.evaluateHandle(() => window.document)
    cleanup.defer(async () => {
      assert.deepEqual(errors, [])
      assert.ok(await document.evaluate((original) => original === window.document))
      assert.equal(await page.locator('#alert [data-do=refresh]').count(), 0)
    })
    return { page, reads: () => reads, errors }
  }
  async function project(id) {
    return (await request('state?project=' + id)).projects.find((item) => item.id === id)
  }
  return { dir, root, request, project, open }
}

// A poll *starting* from the event's cursor proves that the previous response
// was processed, including any background reads. Never race a click with paint.
async function poll(page, accepts = () => true) {
  let feed
  await page.waitForResponse(async (response) => {
    const url = new URL(response.url())
    if (url.pathname !== '/api/changes' || !url.searchParams.has('since')) return false
    assert.equal(response.status(), 200)
    feed = await response.json()
    assert.equal(feed.reset, false)
    return accepts(feed, Number(url.searchParams.get('since')))
  })
  return feed
}

async function observe(page, change, matches) {
  const [event, result] = await Promise.all([
    poll(page, (feed, since) => feed.cursor > since && feed.changes.some(matches)),
    change()
  ])
  await poll(page, (_, since) => since >= event.cursor)
  assert.equal(await page.locator('#alert [data-do=refresh]').count(), 0)
  return result
}

function movie(path, width) {
  execFileSync(
    'ffmpeg',
    [
      '-nostdin',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'color=c=blue:s=' + width + 'x90:r=5:d=60',
      '-c:v',
      'libvpx',
      '-threads',
      '1',
      '-speed',
      '8',
      path
    ],
    { timeout: 10_000 }
  )
}

async function draft(t) {
  const fixture = await setup(t)
  const { request, root, project } = fixture
  const created = await request('create', { name: 'Playback', mode: 'video', template: 'blank' })
  const folder = join(root, created.folder, 'Drafts', 'Video')
  await mkdir(folder, { recursive: true })
  const path = join(folder, 'cut.webm')
  movie(path, 160)
  const p = await project(created.id)
  const file = p.files.find((f) => f.kind === 'draft')
  return { ...fixture, p, file, path }
}

test('Review copies an unchanged draft after a remote brief edit without reloading the gallery', async (t) => {
  const { open, p, file, project, request } = await draft(t)
  const { page, reads } = await open(route(p, 'review'))
  const copy = button(page, 'Copy to Release')
  const original = await copy.elementHandle()
  const count = reads()
  const brief = 'Keep the original framing.'
  const updated = await observe(
    page,
    () => request('update/' + p.id, { revision: p.revision, patch: { brief } }),
    (row) => row.id === p.id && row.revision > p.revision && !row.pages.includes('review')
  )
  assert.equal(reads(), count)
  assert.ok(await original.evaluate((el) => el.isConnected))
  // A single click can resolve a disjoint 409 once, after checking fresh inputs.
  const attempts = []
  page.on('response', (res) => {
    if (new URL(res.url()).pathname === '/api/release/' + p.id)
      attempts.push([res.status(), res.request().postDataJSON().revision])
  })
  await copy.click()
  await page.waitForURL('**/' + route(p, 'release')).catch((error) => {
    assert.fail('Copy to Release attempts ' + JSON.stringify(attempts) + ': ' + error.message)
  })
  assert.deepEqual(attempts, [
    ...(attempts.length === 2 ? [[409, p.revision]] : []),
    [200, updated.revision]
  ])
  const saved = await project(p.id)
  assert.equal(saved.brief, brief)
  assert.ok(saved.files.find((f) => f.id === file.id).retired)
  assert.equal(saved.files.filter((f) => f.kind === 'release' && f.sourceId === file.id).length, 1)
})

test('Review defers a replaced video during playback without repeating full state reads', async (t) => {
  const { open, p, file, dir, path } = await draft(t)
  const replacement = join(dir, 'next.webm')
  movie(replacement, 240)
  const { page, reads } = await open(route(p, 'review/' + file.id))
  const video = await page.locator('.rv-frame video').elementHandle()
  await button(page, 'Play').click()
  await page.waitForFunction((v) => !v.paused && v.currentTime > 0 && v.videoWidth === 160, video)
  const count = reads()
  await observe(
    page,
    () => rename(replacement, path),
    (row) => row.id === p.id && row.pages.includes('review')
  )
  const time = await video.evaluate((v) => v.currentTime)
  for (let i = 0; i < 2; i++) {
    const idle = await poll(page)
    assert.deepEqual(idle.changes, [])
    assert.ok(
      await video.evaluate(
        (v, start) => v.isConnected && !v.paused && v.videoWidth === 160 && v.currentTime > start,
        time
      )
    )
  }
  assert.ok(reads() - count <= 1, 'State reads during playback: ' + (reads() - count))
  await button(page, 'Pause').click()
  await page.waitForFunction(() => document.querySelector('.rv-frame video')?.videoWidth === 240)
  const settled = reads()
  await poll(page)
  await poll(page)
  assert.equal(reads(), settled)
})

test('Storage observes an unlinked reference appearing, growing and disappearing', async (t) => {
  const { root, open } = await setup(t)
  const folder = join(root, 'Style references')
  await mkdir(folder, { recursive: true })
  const path = join(folder, 'unused.txt')
  const { page } = await open('#storage')
  const usage = page.locator('.usage > div').filter({ hasText: 'Global references' }).locator('b')
  const total = page.locator('.storage h2').filter({ hasText: 'in this library' })
  const warning = page.locator('.storage p').filter({ hasText: 'unlinked file' })
  async function verify(size) {
    assert.equal(await usage.innerText(), size)
    assert.equal(await total.innerText(), size + ' in this library')
    if (size === '0 B') assert.equal(await warning.count(), 0)
    else assert.ok((await warning.innerText()).includes(size + ' in 1 unlinked file.'))
  }
  await verify('0 B')
  for (const kb of [1, 4, 0]) {
    await observe(
      page,
      () => (kb ? writeFile(path, Buffer.alloc(kb * 1024)) : unlink(path)),
      (row) => !row.id && row.pages.includes('storage')
    )
    await verify(kb ? kb + ' KB' : '0 B')
  }
})

test('Shared assets lists the first new production and tracks renamed and retired destinations', async (t) => {
  const { root, request, open } = await setup(t)
  const owner = await request('create', { name: 'Shared library', projectOnly: true })
  await writeFile(join(root, owner.folder, 'Assets', 'logo.txt'), 'Shared mark')
  const { page, reads } = await open(route(owner, 'assets'))
  const search = page.getByLabel('Find files', { exact: true })
  await search.fill('logo')
  const use = button(page, 'Use in production')
  await use.waitFor()
  const destinations = page.locator('dialog[open] select[name=production]')
  async function check(rows) {
    await use.click()
    await destinations.waitFor()
    assert.deepEqual(
      await destinations
        .locator('option')
        .evaluateAll((options) => options.map((o) => [o.value, o.textContent])),
      rows.map((row) => [row.id, 'Video · ' + row.name])
    )
    await button(page, 'Cancel').click()
    assert.equal(await search.inputValue(), 'logo')
  }
  const output = (name) => request('output/' + owner.id, { mode: 'video', name })
  const child = (row) => row.parentId === owner.id
  const first = await observe(page, () => output('First cut'), child)
  await check([first])
  const count = reads()
  await observe(
    page,
    () =>
      request('update/' + first.id, { revision: first.revision, patch: { brief: 'A new description' } }),
    child
  )
  assert.equal(reads(), count, 'a brief edit does not affect asset destinations')
  const second = await observe(page, () => output('Next cut'), child)
  await check([first, second])
  const renamed = await observe(
    page,
    () =>
      request('update/' + second.id, {
        revision: second.revision,
        patch: { name: 'Final cut' }
      }),
    child
  )
  await check([first, renamed])
  await observe(
    page,
    () => request('retire-production/' + renamed.id, { revision: renamed.revision, retired: true }),
    child
  )
  await check([first])
})

test('Story updates its production picker on sibling rename and retirement', async (t) => {
  const { request, open } = await setup(t)
  const current = await request('create', {
    name: 'Studio',
    projectOnly: true,
    initial: { name: 'Main', mode: 'video' }
  })
  const other = await request('output/' + current.productionId, { name: 'Companion', mode: 'slides' })
  const { page } = await open(route(current, 'story'))
  const tile = (p) => page.locator('.story-tiles a[href="' + route(p, 'story') + '"]')
  const sibling = (row) => row.id === other.id && row.parentId === current.productionId
  await tile(other).getByText(other.name, { exact: true }).waitFor()
  const renamed = await observe(
    page,
    () =>
      request('update/' + other.id, {
        revision: other.revision,
        patch: { name: 'New companion' }
      }),
    sibling
  )
  assert.equal(await tile(other).locator('b').innerText(), 'New companion')
  await observe(
    page,
    () => request('retire-production/' + other.id, { revision: renamed.revision, retired: true }),
    sibling
  )
  assert.equal(await tile(other).count(), 0)
  assert.equal(await tile(current).getAttribute('aria-current'), 'page')
  assert.equal(new URL(page.url()).hash, route(current, 'story'))
})

function proposal(title) {
  return `# ${title}

## TLDR Summary
A walking tour of a small studio.

## Open
Begin with ${title}.

## Beats
- Show how the light falls across the room.
- Follow the path from the desk to the window.

## Close
Return to the first view.

## Why this arc
The audience sees how the space fits together.`
}

// Only the external model client is synthetic. Use the actual scoped Rust MCP
// command issued to each turn, so the round, journal and chat history agree.
test(
  'Story follows button and typed chat refinements of a historical round',
  shellFixture,
  async (t) => {
    const titles = [
      'The doorway',
      'The garden',
      'A wider doorway',
      'The studio entrance',
      'Inside the studio'
    ]
    const rounds = []
    const { request, open, dir, root } = await setup(t, (dir, env) => {
      return fixtures(
        {
          listModels: async () => [{ id: 'local-fixture', name: 'Local fixture', default: true }],
          async runAgent({ mcp, onText }) {
            function options(fields) {
              const projectId = mcp.args[mcp.args.indexOf('--project') + 1]
              const call = {
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: { name: 'story_options', arguments: { projectId, ...fields } }
              }
              const result = JSON.parse(
                execFileSync(mcp.command, mcp.args, {
                  cwd: dir,
                  env: { ...env, ...mcp.env },
                  timeout: 10_000,
                  encoding: 'utf8',
                  input: JSON.stringify(call) + '\n'
                })
              ).result
              assert.ok(!result.isError, result.content[0].text)
              return JSON.parse(result.content[0].text)
            }
            const index = rounds.length
            const title = titles[index]
            if (!title) return onText('The earlier opening is quiet.')
            const { revision } = options({})
            const save = () =>
              options({
                baseRevision: revision,
                ...(index >= 2 && { round: rounds[0] }),
                documents:
                  index >= 2 ? [proposal(title)] : [proposal(title), proposal('The view from the desk')]
              })
            // Deliver the first two refinements before chat finishes. The
            // completion callback must still find them on an empty poll.
            const saved =
              index === 2 || index === 3
                ? await observe(page, save, (row) => row.id === p.id && row.pages.includes('story'))
                : save()
            rounds.push(saved.round)
            if (index >= 2) assert.equal(new URL(page.url()).hash, story + '/' + rounds[0])
            onText('Saved ' + title)
          }
        },
        {},
        { ...env, PARITY_DIR: dir },
        binary,
        []
      )
    })
    const p = await request('create', { name: 'Studio tour', mode: 'slides', template: 'blank' })
    const chat = await request('chat/' + p.id, { action: 'read' })
    assert.equal(chat.toolPermissions, 'allow')
    assert.deepEqual(
      chat.providers.filter((p) => p.executable).map((p) => p.executable),
      [join(dir, 'bin', 'codex')]
    )
    const story = route(p, 'story')
    const { page } = await open(story)
    async function send(index) {
      if (index >= 3)
        await page
          .locator('.agent-composer textarea')
          .fill(
            titles[index]
              ? 'Refine this option with a new opening called ' + titles[index] + '.'
              : 'How does the original opening feel?'
          )
      else await button(page, index === 2 ? 'Refine' : 'Suggest story options').click()
      const [response] = await Promise.all([
        page.waitForResponse(
          (response) =>
            response.url().endsWith('/api/chat/' + p.id) &&
            response.request().postDataJSON().action === 'send'
        ),
        button(page, 'Send message').click()
      ])
      assert.equal(response.status(), 200, await response.text())
      await page
        .locator('.agent-answer')
        .getByText(titles[index] ? 'Saved ' + titles[index] : 'The earlier opening is quiet.', {
          exact: true
        })
        .waitFor()
      await button(page, 'Stop agent').waitFor({ state: 'hidden' })
      return response.request().postDataJSON().surface
    }
    const option = (index) => page.locator('.arc-option').filter({ hasText: titles[index] })
    for (const index of [0, 1]) {
      await send(index)
      await option(index).waitFor()
    }
    const history = page.getByLabel('Proposal round')
    await history.selectOption(story + '/' + rounds[0])
    await page.locator('.arc-document').getByRole('heading', { name: titles[0] }).waitFor()
    // An ordinary Story invalidation must leave an explicit history choice alone.
    await observe(
      page,
      () => writeFile(join(root, p.folder, 'Assets', 'notes.txt'), 'Editorial reference'),
      (row) => row.id === p.id && row.pages.includes('story')
    )
    assert.equal(new URL(page.url()).hash, story + '/' + rounds[0])
    assert.equal(await history.inputValue(), story + '/' + rounds[0])
    for (const index of [2, 3, 4]) {
      // Reverse the order for the last typed request. Hold the real reader
      // until completion, without changing its response or the saved round.
      const release = Promise.withResolvers()
      if (index === 4) {
        const feed = '**/api/changes?**'
        await page.route(
          feed,
          async (route) => {
            await release.promise
            await route.continue()
          },
          { times: 1 }
        )
        await page.waitForRequest(feed)
      }
      const surface = await send(index).finally(release.resolve)
      assert.equal(surface.arc.round, rounds[0])
      const latest = await request('arcs/' + p.id)
      assert.equal(latest.round.parent, rounds[0])
      assert.equal(latest.round.id, rounds[index])
      await poll(page)
      await poll(page)
      assert.equal(new URL(page.url()).hash, story, 'completion should clear the historical round')
      await option(index).waitFor()
      assert.equal(await history.inputValue(), story + '/' + rounds[index])
      await history.selectOption(story + '/' + rounds[0])
      await page.locator('.arc-document').getByRole('heading', { name: titles[0] }).waitFor()
    }
    // The head still refines this historical parent. A chat answer that
    // produced no new round must leave the deliberate selection alone.
    await send(5)
    await poll(page)
    assert.equal(new URL(page.url()).hash, story + '/' + rounds[0])
    assert.equal(await history.inputValue(), story + '/' + rounds[0])
  }
)

test('Review still rejects Copy to Release when the actual draft changed during the click', async (t) => {
  const { open, p, file, project, dir, path } = await draft(t)
  const replacement = join(dir, 'changed.webm')
  movie(replacement, 240)
  const { page, errors } = await open(route(p, 'review'))
  const release = '**/api/release/' + p.id
  let attempts = 0
  page.on('request', (req) => {
    if (new URL(req.url()).pathname === '/api/release/' + p.id) attempts++
  })
  // Change the real file after the UI has chosen a revision but before Rust
  // sees the request. An automatic retry must never stage this different cut.
  await page.route(
    release,
    async (intercept) => {
      await rename(replacement, path)
      await intercept.continue()
    },
    { times: 1 }
  )
  const [response] = await Promise.all([
    page.waitForResponse(release),
    button(page, 'Copy to Release').click()
  ])
  assert.equal(response.status(), 409)
  assert.equal(response.request().postDataJSON().revision, p.revision)
  await page
    .locator('.toast')
    .filter({ hasText: /production changed/i })
    .waitFor()
  await poll(page)
  assert.equal(attempts, 1)
  // The app displays rejected writes via its unhandledrejection toast.
  if (errors.length) assert.equal(errors.shift(), (await response.json()).error)
  const current = await project(p.id)
  assert.ok(current.revision > p.revision)
  assert.equal(current.files.find((f) => f.id === file.id).retired, false)
  assert.ok(!current.files.some((f) => f.kind === 'release'))
  assert.equal(new URL(page.url()).hash, route(p, 'review'))
})
