import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { chromium } from 'playwright-core'
import { chromiumExecutable } from '../../lib/platform.js'

const repo = resolve(import.meta.dirname, '../..')
const windows = process.platform === 'win32'
const target = resolve(process.env.CARGO_TARGET_DIR || join(repo, 'target'))
const binary = resolve(
  process.env.STORYBENCH_BIN || join(target, 'debug', windows ? 'storybench.exe' : 'storybench')
)
const cache = resolve(process.env.STORYBENCH_TEST_CACHE || join(tmpdir(), 'storybench-next'))

export async function nativeFixture(t, timeout) {
  await mkdir(cache, { recursive: true })
  const trial = await mkdtemp(join(await realpath(cache), 'page-'))
  const root = join(trial, 'Library')
  const profile = join(trial, 'home')
  const scratch = join(trial, 'tmp')
  const env = {
    PATH: join(trial, 'bin'),
    HOME: profile,
    USERPROFILE: profile,
    APPDATA: join(profile, 'roaming'),
    LOCALAPPDATA: join(profile, 'local'),
    XDG_CONFIG_HOME: join(profile, 'config'),
    XDG_DATA_HOME: join(profile, 'data'),
    XDG_STATE_HOME: join(profile, 'state'),
    XDG_CACHE_HOME: join(profile, 'cache'),
    TMPDIR: scratch,
    TMP: scratch,
    TEMP: scratch,
    TOKIO_WORKER_THREADS: '2'
  }
  for (const key of ['SystemRoot', 'WINDIR']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  let browser, browserTemp, desktop, exited
  let output = ''
  let errors = ''
  t.after(async () => {
    try {
      await browser?.close()
    } finally {
      try {
        if (exited) {
          if (windows) desktop.kill()
          else desktop.stdin.end()
          const kill = setTimeout(() => desktop.kill('SIGKILL'), 5000)
          try {
            const { status, signal } = await exited
            if (!windows)
              assert.equal(status, 0, `Native server exited (${signal ?? status})\n${errors}`)
          } finally {
            clearTimeout(kill)
          }
        }
      } finally {
        await Promise.all(
          [trial, browserTemp]
            .filter(Boolean)
            .map((dir) => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
        )
      }
    }
  })
  await Promise.all(
    [root, scratch, env.PATH, env.APPDATA, env.LOCALAPPDATA].map((dir) =>
      mkdir(dir, { recursive: true })
    )
  )
  const args = ['serve', '--root', root, '--port', '0', '--no-open']
  if (!windows) args.push('--shutdown-on-stdin-close')
  desktop = spawn(binary, args, { cwd: trial, env, stdio: ['pipe', 'pipe', 'pipe'] })
  const ready = Promise.withResolvers()
  desktop.once('error', ready.reject)
  desktop.stdin.on('error', ready.reject)
  desktop.stdout.setEncoding('utf8').on('data', (chunk) => {
    output = (output + chunk).slice(-6000)
    const match = output.match(/Storybench • (http:\/\/127\.0\.0\.1:[1-9]\d*)\s/)
    if (match) ready.resolve(match[1])
  })
  desktop.stderr.setEncoding('utf8').on('data', (chunk) => {
    errors = (errors + chunk).slice(-6000)
  })
  exited = new Promise((resolve) => {
    desktop.once('close', (status, signal) => {
      ready.reject(Error(`Native server exited (${signal ?? status})\n${errors}${output}`))
      resolve({ status, signal })
    })
  })
  const deadline = setTimeout(
    () => ready.reject(Error(`Native server did not start\n${errors}${output}`)),
    timeout
  )
  const origin = await ready.promise.finally(() => clearTimeout(deadline))

  async function api(path, body) {
    const response = await fetch(origin + '/api/' + path, {
      signal: AbortSignal.timeout(timeout),
      ...(body === undefined
        ? {}
        : {
            method: 'POST',
            headers: { Origin: origin, 'X-Storybench': '1' },
            body: JSON.stringify(body)
          })
    })
    assert.ok(
      response.ok,
      `${path}: HTTP ${response.status} ${response.ok ? '' : await response.text()}`
    )
    return response.json()
  }

  assert.deepEqual(await api('identity'), { app: 'storybench-next', root })
  async function browserFor() {
    if (!browser) {
      const browserEnv = { ...env, PATH: windows ? env.PATH : '/usr/bin:/bin' }
      if (!windows) {
        // Chromium's Unix socket needs a short path even in a deeply nested test cache.
        browserTemp = await mkdtemp('/tmp/sb-pg-')
        browserEnv.TMPDIR = browserEnv.TMP = browserEnv.TEMP = join(browserTemp, 'tmp')
        await symlink(scratch, browserEnv.TMPDIR, 'dir')
      }
      for (const key of ['DISPLAY', 'XAUTHORITY']) {
        if (process.env[key]) browserEnv[key] = process.env[key]
      }
      browser = await chromium.launch({
        executablePath: chromiumExecutable({ bundled: chromium.executablePath() }),
        headless: !process.env.HEADED,
        env: browserEnv,
        args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
      })
    }
    return browser
  }
  return { trial, root, origin, api, browserFor }
}
