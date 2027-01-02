import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

export const repo = resolve(import.meta.dirname, '..')
export const legacyRevision = 'c5abffbb47078b78bdf1b21f54b0803768b90a78'

export function scratch(name) {
  const cache = resolve(process.env.STORYBENCH_TEST_CACHE || join(homedir(), '.cache/storybench-next'))
  mkdirSync(cache, { recursive: true })
  return mkdtempSync(join(realpathSync(cache), name + '-'))
}

export function nativeBinary(checkout = repo) {
  const target = process.env.CARGO_TARGET_DIR || join(checkout, 'target')
  const executable = process.platform === 'win32' ? 'storybench.exe' : 'storybench'
  return realpathSync(resolve(process.env.STORYBENCH_BIN || join(target, 'debug', executable)))
}

export function nativeIdentity(binary) {
  return {
    engine: 'native',
    binary,
    sha256: createHash('sha256').update(readFileSync(binary)).digest('hex')
  }
}

export async function frozenBenchmark(script, args, { quiet = false } = {}) {
  const trial = scratch('benchmark-legacy')
  try {
    const source = join(trial, 'source')
    mkdirSync(source)
    const archive = join(trial, 'source.tar')
    execFileSync('git', ['archive', '--output', archive, legacyRevision], { cwd: repo })
    execFileSync('tar', ['-xf', archive, '-C', source])
    rmSync(archive)
    symlinkSync(join(repo, 'node_modules'), join(source, 'node_modules'), 'junction')
    if (!quiet) console.error('Frozen JavaScript control 3.19.0 (' + legacyRevision + ')')
    const child = spawn(process.execPath, [join(source, 'scripts', script), ...args], {
      cwd: source,
      stdio: 'inherit',
      windowsHide: true
    })
    const [code, signal] = await once(child, 'close')
    if (signal) throw Error(`Frozen benchmark exited on ${signal}`)
    process.exitCode = code
  } finally {
    rmSync(trial, { recursive: true, force: true, maxRetries: 5 })
  }
}

// Provider configuration and credentials are omitted. Only the media tools
// need the inherited executable search path in the offline benchmarks.
export function fixtureEnv(home, media = false) {
  mkdirSync(home, { recursive: true })
  const temp = join(home, 'tmp')
  mkdirSync(temp, { recursive: true })
  const offline = 'http://127.0.0.1:0'
  return {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
    PATH: media ? (process.env.PATH ?? '') : home,
    HTTP_PROXY: offline,
    HTTPS_PROXY: offline,
    ALL_PROXY: offline,
    NO_PROXY: '127.0.0.1,localhost',
    ...(process.platform === 'win32' && {
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR
    })
  }
}

export async function withServer(binary, root, env, run) {
  mkdirSync(root, { recursive: true })
  const child = spawn(binary, ['serve', '--root', root, '--port', '0', '--shutdown-on-stdin-close'], {
    cwd: root,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  })
  let output = ''
  let errors = ''
  const ready = Promise.withResolvers()
  child.stdout.setEncoding('utf8').on('data', (data) => {
    output = (output + data).slice(-6000)
    const url = output.match(/http:\/\/127\.0\.0\.1:[1-9]\d*(?=\s)/)
    if (url) ready.resolve(url[0])
  })
  child.stderr.setEncoding('utf8').on('data', (data) => {
    errors = (errors + data).slice(-6000)
  })
  child.stdin.on('error', ready.reject)
  const closed = new Promise((resolve) =>
    child.once('close', (status, signal) => resolve({ status, signal }))
  )
  child.once('error', ready.reject)
  closed.then(({ status, signal }) =>
    ready.reject(Error(`Storybench exited (${signal ?? status})\n${output}${errors}`))
  )
  const timeout = setTimeout(
    () => ready.reject(Error(`Storybench did not announce a loopback URL\n${output}${errors}`)),
    15000
  )
  let result
  try {
    const url = await ready.promise
    clearTimeout(timeout)
    const post = async (route, body) => {
      const response = await fetch(url + '/api/' + route, {
        method: 'POST',
        headers: { Origin: url, 'X-Storybench': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000)
      })
      const data = await response.json()
      assert(response.ok, `${route} returned HTTP ${response.status}: ${data.error}`)
      return data
    }
    result = await run(url, post)
  } finally {
    clearTimeout(timeout)
    child.stdin.end()
    const kill = setTimeout(() => child.kill('SIGKILL'), 5000)
    try {
      await closed
    } finally {
      clearTimeout(kill)
    }
  }
  const { status, signal } = await closed
  assert.equal(status, 0, `Server shutdown failed (${signal ?? status})\n${errors}`)
  return result
}

export function mcpArguments(root, id) {
  return ['mcp', '--root', root, '--project', id]
}

export async function withMcp(binary, root, id, env, run) {
  const client = new Client({ name: 'storybench-benchmark', version: '1' })
  try {
    await client.connect(
      new StdioClientTransport({
        command: binary,
        args: mcpArguments(root, id),
        cwd: root,
        env,
        stderr: 'inherit'
      }),
      { timeout: 10000 }
    )
    return await run(async (name, args) => {
      const result = await client.callTool({ name, arguments: { projectId: id, ...args } }, undefined, {
        timeout: 240000
      })
      if (result.isError) throw Error(`${name}: ${result.content[0]?.text}`)
      return JSON.parse(result.content[0].text)
    })
  } finally {
    await client.close()
  }
}
