import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, copyFile, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { windows } from './test-platform.js'

const repo = resolve(import.meta.dirname, '..')
const executable = windows ? 'storybench.exe' : 'storybench'
const target = resolve(process.env.CARGO_TARGET_DIR || join(repo, 'target'))
const developmentBinary = join(target, 'release', executable)

export async function nativeClientFixture(providers, { libraryName = 'Library', clientPath = [] } = {}) {
  const inputs = []
  for (const id of providers) {
    const key = 'STORYBENCH_TEST_' + id.toUpperCase()
    let file = process.env[key]
    if (!file) {
      for (const directory of clientPath) {
        const candidate = join(directory, id + (windows ? '.exe' : ''))
        if (
          await access(candidate, constants.X_OK).then(
            () => true,
            () => false
          )
        ) {
          file = candidate
          break
        }
      }
    }
    assert(file && isAbsolute(file), 'Set ' + key + ' to an absolute CLI executable path.')
    inputs.push([id, file])
  }
  const cache = resolve(process.env.STORYBENCH_TEST_CACHE || join(homedir(), '.cache/storybench-next'))
  await mkdir(cache, { recursive: true })
  const dir = await mkdtemp(join(await realpath(cache), 'native-clients-'))
  const home = join(dir, 'home')
  const bin = join(dir, 'bin')
  const temp = join(dir, 'tmp')
  const root = join(dir, libraryName)
  const blockedProxy = 'http://127.0.0.1:1'
  const env = {
    PATH: [bin, ...(windows ? [join(process.env.SystemRoot, 'System32')] : ['/usr/bin', '/bin'])].join(
      delimiter
    ),
    HOME: home,
    CODEX_HOME: join(home, '.codex'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local/share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_STATE_HOME: join(home, '.local/state'),
    TMPDIR: temp,
    NO_PROXY: '127.0.0.1,localhost',
    HTTP_PROXY: blockedProxy,
    HTTPS_PROXY: blockedProxy,
    ALL_PROXY: blockedProxy,
    NODE_USE_ENV_PROXY: '1',
    TERM: 'dumb',
    NO_COLOR: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_AUTOUPDATER: '1',
    OPENCODE_DISABLE_AUTOUPDATE: 'true',
    OPENCODE_DISABLE_DEFAULT_PLUGINS: 'true',
    OPENCODE_DISABLE_MODELS_FETCH: 'true',
    ...(windows && {
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      USERPROFILE: home,
      APPDATA: join(home, 'AppData/Roaming'),
      LOCALAPPDATA: join(home, 'AppData/Local'),
      TEMP: temp,
      TMP: temp
    })
  }
  const dispose = () => rm(dir, { recursive: true, force: true, maxRetries: 3 })
  try {
    for (const path of [
      bin,
      root,
      temp,
      env.CODEX_HOME,
      env.CLAUDE_CONFIG_DIR,
      env.APPDATA,
      env.LOCALAPPDATA
    ]) {
      if (path) await mkdir(path, { recursive: true })
    }
    const clis = {}
    for (const [id, file] of [...inputs, ['node', process.execPath]]) {
      const source = await realpath(file)
      const command = join(bin, id + (windows ? '.exe' : ''))
      if (windows) await copyFile(source, command)
      else await symlink(source, command)
      clis[id] = command
    }
    const rates = join(env.XDG_STATE_HOME, 'storybench-next')
    await mkdir(rates, { recursive: true })
    await writeFile(join(rates, 'rates.json'), JSON.stringify({ attempted: Date.now() }))
    return { dir, env, home, root, clis, dispose }
  } catch (error) {
    await dispose()
    throw error
  }
}

export function configureCodex(env, endpoint) {
  return writeFile(
    join(env.CODEX_HOME, 'config.toml'),
    `model_provider="local_test"
check_for_update_on_startup=false
[model_providers.local_test]
name="Test"
wire_api="responses"
base_url="${endpoint}/v1"
requires_openai_auth=false
request_max_retries=0
stream_max_retries=0
`
  )
}

export async function startNativeClientServer(
  { dir, env, root },
  binary = process.env.STORYBENCH_BIN || developmentBinary
) {
  assert(isAbsolute(binary), 'STORYBENCH_BIN must be an absolute path.')
  await access(binary)
  const args = ['serve', '--root', root, '--port', '0', '--no-open', '--shutdown-on-stdin-close']
  const child = spawn(binary, args, { cwd: dir, env, stdio: ['pipe', 'pipe', 'pipe'] })
  const ready = Promise.withResolvers()
  let output = ''
  let errors = ''
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    output = (output + chunk).slice(-6000)
    const url = output.match(/http:\/\/127\.0\.0\.1:[1-9]\d*(?=\s)/)
    if (url) ready.resolve(url[0])
  })
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    errors = (errors + chunk).slice(-6000)
  })
  const exited = new Promise((resolve) => {
    child.once('error', (error) => ready.reject(error))
    child.once('close', (status, signal) => resolve({ status, signal }))
  })
  exited.then(({ status, signal }) =>
    ready.reject(Error(`Storybench exited (${signal ?? status})\n${output}${errors}`))
  )
  child.stdin.on('error', (error) => ready.reject(error))
  const timeout = setTimeout(
    () => ready.reject(Error(`No native server URL\n${output}${errors}`)),
    15000
  )
  async function stop() {
    child.stdin.end()
    const kill = setTimeout(() => child.kill('SIGKILL'), 5000)
    try {
      const { status, signal } = await exited
      assert.equal(status, 0, `Native server shutdown failed (${signal ?? status})\n${errors}`)
    } finally {
      clearTimeout(kill)
    }
  }
  try {
    const url = await ready.promise
    async function request(route, body) {
      const response = await fetch(url + '/api/' + route, {
        signal: AbortSignal.timeout(60000),
        ...(body !== undefined && {
          method: 'POST',
          headers: { origin: url, 'x-storybench': '1', 'content-type': 'application/json' },
          body: JSON.stringify(body)
        })
      })
      const data = await response.json()
      assert(response.ok, `${route} (${response.status}): ${data.error}`)
      return data
    }
    const identity = await request('identity')
    assert.equal(identity.app, 'storybench-next')
    assert.equal(await realpath(identity.root), await realpath(root))
    return { url, request, stop }
  } catch (error) {
    child.kill('SIGKILL')
    await exited
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

export async function localPage(browser, viewport) {
  const context = await browser.newContext({ viewport })
  await context.route('**/*', (route) =>
    new URL(route.request().url()).hostname === '127.0.0.1' ? route.continue() : route.abort()
  )
  return context.newPage()
}

export async function screenshot(page, name) {
  const output = process.env.STORYBENCH_TEST_OUTPUT
  if (!output) return
  await mkdir(output, { recursive: true })
  await page.screenshot({ path: join(output, name) })
}
