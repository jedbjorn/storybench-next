import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, chmod, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { assertMovedSource, assertNoImportQueue } from './import-receipt.mjs'
import { argumentsFor, launch } from './launch.mjs'
import { connectWire } from './wire.mjs'

const trial = process.env.SB_MCP_TRIAL

async function desktop(t, root, env = process.env) {
  const child = spawn(
    process.env.SB_MCP_BINARY,
    ['serve', '--root', root, '--port', '0', '--no-open', '--shutdown-on-stdin-close'],
    { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }
  )
  let stdout = ''
  let stderr = ''
  const ready = Promise.withResolvers()
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    stdout += chunk
    const url = stdout.match(/http:\/\/127\.0\.0\.1:[1-9]\d*(?=\s)/)?.[0]
    if (url) ready.resolve(url)
  })
  child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk))
  const exited = once(child, 'close')
  exited.then(([status, signal]) => {
    ready.reject(Error(`Desktop exited (${signal ?? status})\n${stdout}${stderr}`))
  }, ready.reject)
  child.stdin.on('error', ready.reject)

  let stopped
  function stop() {
    return (stopped ??= (async () => {
      child.stdin.end()
      const kill = setTimeout(() => child.kill('SIGKILL'), 5000)
      try {
        const [status, signal] = await exited
        assert.equal(status, 0, `Desktop shutdown (${signal ?? status})\n${stderr}`)
      } finally {
        clearTimeout(kill)
      }
    })())
  }
  t.after(stop)
  const timer = setTimeout(() => ready.reject(Error(`No desktop URL\n${stdout}${stderr}`)), 15000)
  const url = await ready.promise.finally(() => clearTimeout(timer))

  async function request(route, body, status = 200) {
    const response = await fetch(url + '/api/' + route, {
      ...(body === undefined
        ? {}
        : {
            method: 'POST',
            headers: { Origin: url, 'X-Storybench': '1', 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
          }),
      signal: AbortSignal.timeout(10000)
    })
    const data = await response.text()
    assert.equal(response.status, status, route + ': ' + data)
    return JSON.parse(data)
  }
  return { request, stop }
}

async function mcp(t, root) {
  const session = await connectWire(t, argumentsFor(root))
  const hello = await session.request('initialize', {
    protocolVersion: '2025-11-25',
    clientInfo: { name: 'native-integration', version: '1' },
    capabilities: {}
  })
  assert.equal(hello.result?.serverInfo?.name, 'storybench')
  session.notify('notifications/initialized')
  return async (name, args) => {
    const reply = await session.request('tools/call', { name, arguments: args })
    assert.equal(reply.error, undefined)
    assert.equal(reply.result.isError, undefined, name + ': ' + JSON.stringify(reply.result.content))
    return JSON.parse(reply.result.content[0].text)
  }
}

test(
  'desktop chooser imports immediately and the old approval routes are gone',
  {
    timeout: 45000,
    skip: process.platform !== 'linux' && 'This fixture supplies the Linux picker executable.'
  },
  async (t) => {
    const root = join(trial, 'picker library')
    const original = join(trial, 'recording from chooser.mp4')
    const unselected = join(trial, 'unselected recording.mp4')
    const tools = join(trial, 'picker tools')
    const kdialog = join(tools, 'kdialog')
    const zenity = join(tools, 'zenity')
    const title = 'Import into Source · originals are moved'
    await mkdir(tools)
    await writeFile(original, 'desktop take')
    await writeFile(unselected, 'leave me')
    await writeFile(kdialog + '.selection', pathToFileURL(original).href.replaceAll('%20', ' ') + '\n')
    await writeFile(kdialog + '.status', '0')
    await writeFile(zenity + '.selection', unselected + '\n')
    await writeFile(
      kdialog,
      `#!/bin/sh
[ "$#" -eq 6 ] && [ "$1" = --title ] && [ "$2" = '${title}' ] &&
[ "$3" = --getopenurl ] && [ "$4" = "$HOME" ] &&
[ "$5" = --multiple ] && [ "$6" = --separate-output ] || exit 64
/bin/cat "$0.selection" || exit 64
exit "$(/bin/cat "$0.status")"
`,
      { mode: 0o700 }
    )
    await writeFile(
      zenity,
      `#!/bin/sh
[ "$#" -eq 4 ] && [ "$1" = --file-selection ] && [ "$2" = --multiple ] &&
[ "$3" = --separator=// ] && [ "$4" = '--title=${title}' ] || exit 64
exec /bin/cat "$0.selection"
`,
      { mode: 0o700 }
    )

    const call = await mcp(t, root)
    const project = await call('create_project', { name: 'Chooser', template: 'walkthrough' })
    const { request } = await desktop(t, root, launch(argumentsFor(root), { PATH: tools }).env)
    assert.equal((await request('chat/library', { action: 'read' })).toolPermissions, 'allow')
    const receipt = await request('pick-source/' + project.id, {
      folder: 'takes/day 1',
      paths: [unselected]
    })
    const production = join(root, project.folder)
    await assertMovedSource(receipt, {
      from: original,
      path: 'Source/takes/day 1/recording from chooser.mp4',
      text: 'desktop take',
      revision: project.revision + 1,
      production
    })
    // Both tools have a valid selection. KDialog cancellation must discard
    // its output without invoking the other chooser.
    await writeFile(kdialog + '.selection', pathToFileURL(unselected).href.replaceAll('%20', ' ') + '\n')
    await writeFile(kdialog + '.status', '1')
    assert.deepEqual(await request('pick-source/' + project.id, {}), {
      files: [],
      skipped: [],
      bytes: 0
    })
    await request('import-requests/' + project.id, undefined, 404)
    await request('import-request/' + project.id, {}, 404)
    await request('import-source/' + project.id, { paths: [unselected] }, 404)
    assert.equal(await readFile(unselected, 'utf8'), 'leave me')
    const manifest = JSON.parse(await readFile(join(production, '.storybench.json'), 'utf8'))
    assert.equal(manifest.revision, receipt.revision)
    assert.equal(manifest.history.at(-1).actor, 'user')
    await assertNoImportQueue(root)

    // With KDialog unavailable, Zenity returns raw absolute paths separated
    // by // and terminated by one LF. Newlines in source directories survive.
    await chmod(kdialog, 0o600)
    const camera = join(trial, 'Session \n')
    await mkdir(camera)
    const takes = [
      { from: join(camera, 'Été angle.mp4'), path: 'Source/fallback/Été angle.mp4', text: 'angle' },
      { from: join(trial, 'Wide shot.mp4'), path: 'Source/fallback/Wide shot.mp4', text: 'wide' }
    ]
    for (const { from, text } of takes) await writeFile(from, text)
    // A newline in a basename reaches Store intact, where the workspace
    // filename rules reject it. The valid item in the batch stays put.
    const invalid = join(camera, 'Camera\nangle.mp4')
    await writeFile(invalid, 'retained')
    await writeFile(zenity + '.selection', takes[0].from + '//' + invalid + '\n')
    const rejected = await request('pick-source/' + project.id, { folder: 'fallback' }, 400)
    assert.match(rejected.error, /Invalid workspace path/)
    assert.equal(await readFile(invalid, 'utf8'), 'retained')
    assert.equal(await readFile(takes[0].from, 'utf8'), takes[0].text)
    await assert.rejects(access(join(production, 'Source/fallback')), { code: 'ENOENT' })

    await writeFile(zenity + '.selection', takes.map(({ from }) => from).join('//') + '\n')
    const fallback = await request('pick-source/' + project.id, { folder: 'fallback' })
    assert.deepEqual(Object.keys(fallback).sort(), ['bytes', 'files', 'revision', 'skipped'])
    assert.equal(fallback.revision, receipt.revision + 1)
    assert.equal(fallback.bytes, 9)
    assert.deepEqual(fallback.skipped, [])
    assert.deepEqual(
      fallback.files.map(({ from, path, originalRemoved }) => ({ from, path, originalRemoved })),
      takes.map(({ from, path }) => ({ from, path, originalRemoved: true }))
    )
    for (const { from, path, text } of takes) {
      await assert.rejects(access(from), { code: 'ENOENT' })
      assert.equal(await readFile(join(production, path), 'utf8'), text)
    }
    assert.equal(await readFile(unselected, 'utf8'), 'leave me')
    await assertNoImportQueue(root)
  }
)

function assertCursor({ cursor, changes, reset }) {
  assert.ok(Number.isSafeInteger(cursor) && cursor >= 0, 'Expected a durable changes cursor')
  assert.ok(Array.isArray(changes))
  assert.equal(typeof reset, 'boolean')
}

function assertAssetsChange(feed, project, revision, unrelated) {
  assertCursor(feed)
  assert.equal(feed.reset, false, 'The journal must cover the previously issued cursor')
  const row = feed.changes.find(({ id, pages }) => id === project.id && pages.includes('assets'))
  assert.ok(row, 'Expected an Assets invalidation for ' + project.id)
  assert.ok(project.parentId)
  assert.equal(row.parentId, project.parentId)
  assert.equal(row.revision, revision)
  assert.equal(row.removed, false)
  assert.ok(feed.changes.every(({ id }) => id !== unrelated.id && id !== unrelated.parentId))
}

test(
  'HTTP changes cursor catches an MCP import and an offline file edit after restart',
  {
    timeout: 45000
  },
  async (t) => {
    const root = join(trial, 'cursor library')
    const original = join(trial, 'recording from agent.mp4')
    await writeFile(original, 'agent take')
    const call = await mcp(t, root)
    const project = await call('create_project', { name: 'Cursor', template: 'walkthrough' })
    const unrelated = await call('create_project', { name: 'Unrelated', template: 'walkthrough' })
    const first = await desktop(t, root)
    const baseline = await first.request('changes')
    assertCursor(baseline)
    assert.equal(baseline.reset, false)
    assert.deepEqual(baseline.changes, [])
    const state = await first.request('state?project=' + project.id)
    assert.ok(Number.isSafeInteger(state.cursor) && state.cursor >= baseline.cursor)

    const receipt = await call('import_source', { projectId: project.id, paths: [original] })
    const production = join(root, project.folder)
    const file = await assertMovedSource(receipt, {
      from: original,
      path: 'Source/recording from agent.mp4',
      text: 'agent take',
      revision: project.revision + 1,
      production
    })
    // If the user navigates away while a write is in flight, their selected ID
    // must not filter this page's invalidation out of the replayable feed.
    const since = (cursor) => 'changes?since=' + cursor + '&project=' + unrelated.id
    const changed = await first.request(since(state.cursor))
    assertAssetsChange(changed, project, receipt.revision, unrelated)
    assert.ok(changed.cursor > state.cursor)
    const idle = await first.request(since(changed.cursor))
    assertCursor(idle)
    assert.equal(idle.reset, false)
    assert.deepEqual(idle.changes, [])
    await first.stop()

    const updated = 'the edited take has a different size'
    await writeFile(join(production, file.path), updated)
    const next = await desktop(t, root)
    const resumed = await next.request(since(state.cursor))
    assertAssetsChange(resumed, project, receipt.revision + 1, unrelated)
    assert.ok(resumed.cursor > changed.cursor)
    const refreshed = await next.request('state?project=' + project.id)
    const selected = refreshed.projects.find(({ id }) => id === project.id)
    assert.equal(selected?.revision, receipt.revision + 1)
    assert.equal(selected.files.find(({ id }) => id === file.id)?.size, Buffer.byteLength(updated))
    const reset = await next.request(since(Number.MAX_SAFE_INTEGER))
    assertCursor(reset)
    assert.equal(reset.reset, true)
    assert.ok(reset.cursor >= resumed.cursor)
  }
)
