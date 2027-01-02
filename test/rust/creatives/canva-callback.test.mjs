// Linux loopback test for the native desktop, using the existing disposable OAuth and MCP fixture.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { canvaFixture } from '../../canva-fixture.js'
import { loopbackCanva } from './canva.mjs'

test(
  'closing the callback tab completes sign-in once, while Disconnect cancels it',
  {
    timeout: 15000,
    skip: process.platform !== 'linux'
  },
  async (t) => {
    const binary = resolve(process.env.STORYBENCH_BIN || 'target/debug/storybench')
    await access(binary)
    const cache = process.env.STORYBENCH_TEST_CACHE || join(homedir(), '.cache/storybench-next')
    await mkdir(cache, { recursive: true })
    const home = await mkdtemp(join(cache, 'canva-callback-'))
    const fixture = canvaFixture()
    const requests = []
    let pauseAt, started, release, proxy, child, exited
    const previous = new Map(
      ['PARITY_DIR', 'HTTPS_PROXY', 'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS'].map((key) => [
        key,
        process.env[key]
      ])
    )
    t.after(async () => {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
      release?.resolve()
      try {
        if (child) {
          child.stdin.end()
          const kill = setTimeout(() => child.kill('SIGKILL'), 4000)
          try {
            assert.deepEqual(await exited, [0, null])
          } finally {
            clearTimeout(kill)
          }
        }
      } finally {
        proxy?.close()
        await rm(home, { recursive: true, force: true })
      }
    })

    process.env.PARITY_DIR = home
    proxy = await loopbackCanva(async (url, init) => {
      const path = new URL(url).pathname
      const op = path === '/mcp' && init.body ? JSON.parse(init.body).method : path
      if (op === '/token' || op === 'tools/list') requests.push(op)
      if (op === pauseAt) {
        started.resolve()
        await release.promise
      }
      return fixture.canvaFetch(url, init)
    })
    const { HTTPS_PROXY, SSL_CERT_FILE } = process.env
    child = spawn(
      binary,
      ['serve', '--port', '0', '--root', join(home, 'Library'), '--shutdown-on-stdin-close'],
      {
        cwd: home,
        env: { HOME: home, TMPDIR: home, PATH: join(home, 'empty-bin'), HTTPS_PROXY, SSL_CERT_FILE },
        stdio: ['pipe', 'pipe', 'inherit']
      }
    )
    exited = once(child, 'close')
    const [line] = await once(createInterface({ input: child.stdout }), 'line')
    const url = new URL(line.split(' • ')[1])
    async function canva(action) {
      const response = await fetch(new URL('/api/canva', url), {
        method: 'POST',
        headers: { Origin: url.origin, 'X-Storybench': '1' },
        body: JSON.stringify({ action })
      })
      assert.equal(response.status, 200)
      return response.json()
    }
    async function begin(stage) {
      pauseAt = stage
      requests.length = 0
      started = Promise.withResolvers()
      release = Promise.withResolvers()
      const auth = new URL((await canva('connect')).authorizationUrl)
      const state = auth.searchParams.get('state')
      return `/oauth/callback?state=${state}&state=ignored&code=fake&code=ignored`
    }

    for (const stage of ['/token', 'tools/list']) {
      const path = await begin(stage)
      const tab = connect(Number(url.port), url.hostname)
      tab.write(`GET ${path} HTTP/1.1\r\nHost: ${url.host}\r\n\r\n`)
      await started.promise
      tab.resetAndDestroy()
      await once(tab, 'close')
      assert.equal((await fetch(new URL(path, url))).status, 403)
      release.resolve()
      for (let i = 0; i < 100 && !(await canva('status')).connected; i++) await delay(20)
      assert.equal((await canva('status')).connected, true, stage)
      assert.deepEqual(requests, ['/token', 'tools/list'])
      assert.equal((await canva('disconnect')).connected, false)
    }

    const callback = fetch(new URL(await begin('/token'), url))
    await started.promise
    assert.equal((await canva('disconnect')).connected, false)
    // The attempt's own cancellation must finish even with the exchange still blocked.
    assert.equal((await callback).status, 200)
    release.resolve()
    assert.equal((await canva('status')).connected, false)
    assert.deepEqual(requests, ['/token'])
  }
)
