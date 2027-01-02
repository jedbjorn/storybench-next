// Run only via sh test/tailnet/run.sh. The wrapper owns the private network and temporary HOME.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { Agent, get } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright-core'

const { HOME, TMPDIR, STORYBENCH_BIN, CHROMIUM } = process.env
const root = join(HOME, 'Library')
const wait = 20_000
const client = { TailscaleIPs: ['100.66.1.1'], Tags: ['tag:sb-client'], Online: true }
const server = {
  TailscaleIPs: ['100.66.1.2'],
  Tags: ['tag:sb-server'],
  Online: true,
  DNSName: 'desk.test.'
}

async function launch(t, role, self, peer, ...args) {
  const home = join(HOME, role)
  mkdirSync(home)
  // Only this CLI is on PATH. The marker switches status atomically on the next real poll.
  const status = (Peer) => JSON.stringify({ BackendState: 'Running', Self: self, Peer })
  writeFileSync(
    join(home, 'tailscale'),
    `#!/bin/sh
[ "$*" = "status --json" ] || exit 1
if [ -f removed ]; then
  echo polled > observed
  echo '${status({})}'
else
  echo '${status({ peer })}'
fi
`,
    { mode: 0o700 }
  )
  const child = spawn(STORYBENCH_BIN, [role, ...args, '--port', '0', '--no-open'], {
    env: { HOME: home, PATH: home, TMPDIR },
    cwd: home,
    stdio: ['ignore', 'pipe', 'inherit']
  })
  const ready = Promise.withResolvers()
  let output = ''
  child.on('error', ready.reject)
  child.once('close', (code) => ready.reject(Error(`${role} exited (${code})\n${output}`)))
  child.stdout.setEncoding('utf8').on('data', (data) => {
    output += data
    if (output.includes('Press Ctrl+C')) ready.resolve()
  })
  t.after(async () => {
    if (!child.pid) return
    assert.equal(child.exitCode ?? child.signalCode, null, role + ' exited unexpectedly')
    const closed = once(child, 'close')
    child.kill()
    const kill = setTimeout(() => child.kill('SIGKILL'), 5000)
    await closed.finally(() => clearTimeout(kill))
  })
  const timer = setTimeout(() => ready.reject(Error(`${role} did not start\n${output}`)), wait)
  await ready.promise.finally(() => clearTimeout(timer))
  assert.ok(output.includes(role === 'server' ? 'Tailscale TCP 4717' : 'Server • desk.test'), output)
  return output.match(/Storybench • (http:\/\/127\.0\.0\.1:\d+)\s/)[1]
}

test('native tailnet desktop, sample preview, automatic asset refresh and peer removal', async (t) => {
  assert.equal(process.getuid(), 0, 'use sh test/tailnet/run.sh')
  assert.equal(realpathSync(HOME), realpathSync(TMPDIR))
  const links = JSON.parse(execFileSync('ip', ['-j', 'address', 'show']))
  assert.deepEqual(
    links.map((link) => link.ifname),
    ['lo']
  )
  assert.deepEqual(
    links[0].addr_info
      .filter((a) => a.family === 'inet')
      .map((a) => a.local)
      .sort(),
    [...client.TailscaleIPs, ...server.TailscaleIPs, '127.0.0.1']
  )

  const desktop = await launch(t, 'server', server, client, '--root', root)
  const relay = await launch(t, 'client', client, server, 'desk')
  const browser = await chromium.launch({
    executablePath: CHROMIUM,
    args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
  })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
  page.setDefaultTimeout(wait)
  const getDesktop = () => fetch(desktop + '/api/identity', { signal: AbortSignal.timeout(wait) })
  const local = await getDesktop()
  assert.deepEqual(await local.json(), { app: 'storybench-next', root })
  const remote = await page.goto(relay)
  assert.equal(remote.status(), 200)
  const identity = () =>
    page.evaluate(async () =>
      (await fetch('/api/identity', { signal: AbortSignal.timeout(5000) })).json()
    )
  assert.deepEqual(await identity(), { app: 'storybench-next-client', root })

  const click = (name) => page.getByRole('button', { name, exact: true }).click()
  await click('Try sample deck')
  const [created] = await Promise.all([
    page.waitForResponse(relay + '/api/sample'),
    click('Create sample')
  ])
  const sample = await created.json()
  const deck = page.frameLocator('iframe[title="Live deck"]')
  await deck.locator('#departure.is-active').waitFor()
  // Both desktops share this namespace. A leaked desktop preview port would also load.
  const preview = new URL(await deck.owner().getAttribute('src')).origin
  assert.ok(remote.headers()['content-security-policy'].includes(preview))
  assert.ok(!local.headers.get('content-security-policy').includes(preview))
  await click('Next slide')
  await deck.locator('#route.is-active').waitFor()
  await click('Close review')

  await page.goto(relay + '/#p/' + sample.id + '/assets')
  const search = page.getByRole('searchbox', { name: 'Find files' })
  await search.fill('relay')
  const original = await page.evaluateHandle(() => document)
  const isPoll = (r) => r.ok() && r.url().startsWith(relay + '/api/changes?since=')
  const baseline = await (await page.waitForResponse(isPoll)).json()
  const changed = page.waitForResponse(async (r) => {
    if (!isPoll(r)) return false
    const feed = await r.json()
    return (
      !feed.reset &&
      feed.cursor > baseline.cursor &&
      feed.changes.some((row) => row.id === sample.id && row.pages.includes('assets'))
    )
  })
  writeFileSync(join(root, sample.folder, 'Assets/relay.txt'), '0123456789')
  assert.equal(new URL((await changed).url()).searchParams.get('since'), String(baseline.cursor))
  const card = page.locator('[data-path="assets/relay.txt"]')
  await card.waitFor()
  assert.equal(await search.inputValue(), 'relay')
  assert.ok(await original.evaluate((doc) => doc === document))
  assert.equal(await page.locator('#alert [data-do=refresh]').count(), 0)
  const range = await card.locator('a[download]').evaluate(async (link) => {
    const r = await fetch(link.href, { headers: { Range: 'bytes=4-6' } })
    return [r.status, r.headers.get('content-range'), await r.text()]
  })
  assert.deepEqual(range, [206, 'bytes 4-6/10', '456'])

  // Keep a known-good tunnel open across the client's ten-second discovery poll.
  const agent = new Agent({ keepAlive: true })
  t.after(() => agent.destroy())
  const [response] = await once(
    get(relay + '/api/identity', { agent, signal: AbortSignal.timeout(wait) }),
    'response'
  )
  assert.equal(response.statusCode, 200)
  const closed = once(response.socket, 'close', { signal: AbortSignal.timeout(wait) })
  response.resume()
  writeFileSync(join(HOME, 'client/removed'), '')
  await closed
  assert.ok(existsSync(join(HOME, 'client/observed')))
  await assert.rejects(identity(), /Failed to fetch/)
  assert.deepEqual(await (await getDesktop()).json(), { app: 'storybench-next', root })
})
