import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { archive, browserScript, distribution, prepareNative, revision } from './prepare.mjs'

const repo = resolve(import.meta.dirname, '../../..')
const [mode, ...filters] = process.argv.slice(2)
const modes = { compare: ['control', 'native'], control: ['control'], native: ['native'], inventory: [] }
assert(Object.hasOwn(modes, mode), 'Use compare | control | native | inventory [sample | deck | poster]')
assert.equal(process.platform, 'linux', 'The disposable installer and browser setup require Linux')
assert.equal(process.arch, 'x64', 'The native update fixture uses the Linux x64 package')
const suites = filters.length ? [...new Set(filters)] : ['sample', 'deck']
assert(suites.every((name) => ['sample', 'deck', 'poster'].includes(name)), 'Unknown presentation suite')

// Keep roots visible to source discovery and short enough for Unix sockets.
const trial = await mkdtemp('/tmp/sbpres-')
const snapshot = join(trial, 'frozen')
let active, interrupted

function killGroup(pid, signal) {
  if (!pid) return
  try {
    process.kill(-pid, signal)
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    interrupted = signal
    active?.kill('SIGTERM')
  })
}

async function run(command, args, options, timeoutMs) {
  assert(!interrupted, 'Interrupted by ' + interrupted)
  const child = spawn(command, args, { ...options, detached: true, stdio: 'inherit' })
  active = child
  let timedOut = false
  const timeout = setTimeout(() => {
    timedOut = true
    killGroup(child.pid, 'SIGKILL')
  }, timeoutMs)
  try {
    const { code, signal, error } = await new Promise((resolve) => {
      child.once('error', (error) => resolve({ error }))
      child.once('close', (code, signal) => resolve({ code, signal }))
    })
    if (error) throw error
    assert(!timedOut, command + ' timed out')
    assert.equal(code, 0, command + ' exited ' + (signal ?? code))
  } finally {
    clearTimeout(timeout)
    killGroup(child.pid, 'SIGKILL')
    active = undefined
  }
}

async function build() {
  const checkout = join(trial, 'source')
  await prepareNative(repo, checkout)
  const cargoHome = join(trial, 'cargo')
  const cache = join(process.env.CARGO_HOME ?? join(homedir(), '.cargo'), 'registry')
  await mkdir(cargoHome)
  await symlink(await realpath(cache), join(cargoHome, 'registry'), 'dir')
  const buildHome = join(trial, 'build-home')
  await mkdir(buildHome)
  const env = {
    HOME: buildHome,
    TMPDIR: trial,
    PATH: process.env.PATH,
    LANG: 'C.UTF-8',
    CARGO_HOME: cargoHome,
    CARGO_NET_OFFLINE: 'true'
  }
  if (process.env.RUSTUP_HOME) env.RUSTUP_HOME = process.env.RUSTUP_HOME
  else {
    const rustup = join(homedir(), '.rustup')
    if (await access(rustup).then(() => true, () => false)) env.RUSTUP_HOME = rustup
  }
  console.log('BUILD disposable native app with loopback update inputs and main-listener observation')
  await run('cargo', ['build', '--offline', '--locked', '--jobs', '6', '--bin', 'storybench'],
    { cwd: checkout, env }, 600000)
  return distribution(repo, join(checkout, 'target/debug/storybench'), join(trial, 'app'))
}

const tools = [
  'python3', 'tar', 'ffmpeg', 'ffprobe', 'pdftoppm', 'pdftocairo', 'pdfinfo', 'pdftotext',
  'nice', 'ionice', 'setsid', 'sh', 'bash', 'env', 'uname', 'cat', 'which', 'dirname', 'readlink'
]

async function environment(dir, binary) {
  const bin = join(dir, 'bin')
  const home = join(dir, 'home')
  const tmp = join(dir, 'tmp')
  const output = join(dir, 'shots')
  for (const path of [dir, bin, home, tmp, output]) await mkdir(path)
  for (const name of tools) {
    const path = '/usr/bin/' + name
    if (await access(path, constants.X_OK).then(() => true, () => false)) await symlink(path, join(bin, name))
  }
  for (const path of ['/usr/bin/chromium', join(bin, 'python3'), join(bin, 'tar')])
    await access(path, constants.X_OK)
  await symlink(process.execPath, join(bin, 'node'))
  const browser = join(bin, 'chromium')
  await writeFile(browser, [
    '#!/bin/sh',
    'printf "%s\\n" "$$" >> "$SB_PRESENTATIONS_DIR/browsers"',
    'exec /usr/bin/chromium --proxy-server=http://127.0.0.1:9 "$@"'
  ].join('\n') + '\n', { mode: 0o700 })
  return {
    PATH: bin,
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local/share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    CHROMIUM: browser,
    TMPDIR: tmp,
    LANG: 'C.UTF-8',
    TZ: 'UTC',
    PYTHONDONTWRITEBYTECODE: '1',
    HTTPS_PROXY: 'http://127.0.0.1:9',
    HTTP_PROXY: 'http://127.0.0.1:9',
    NO_PROXY: '127.0.0.1,localhost',
    STORYBENCH_TEST_OUTPUT: output,
    SB_PRESENTATIONS_DIR: dir,
    ...(binary && { SB_PRESENTATIONS_BIN: binary })
  }
}

async function stopBrowsers(dir) {
  const pids = await readFile(join(dir, 'browsers'), 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return ''
    throw error
  })
  for (const line of pids.trim().split('\n')) {
    if (!/^[1-9]\d*$/.test(line)) continue
    const cmdline = await readFile('/proc/' + line + '/cmdline', 'utf8').catch((error) => {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') return ''
      throw error
    })
    if (cmdline.split('\0').some((arg) => arg.startsWith('--user-data-dir=' + dir + '/')))
      killGroup(Number(line), 'SIGKILL')
  }
}

const failed = []
try {
  console.log('Frozen baseline', revision, 'trial', trial)
  await archive(repo, snapshot)
  for (const name of suites) {
    const script = await browserScript(snapshot, 'native', name)
    execFileSync(process.execPath, ['--check', script])
    console.log('CHECK', name, 'archived assertions and native launch sites')
  }
  if (mode === 'inventory') await prepareNative(repo, join(trial, 'source'))
  for (const engine of modes[mode]) {
    if (interrupted) break
    const binary = engine === 'native' ? await build() : undefined
    for (const name of suites) {
      if (interrupted) break
      const dir = join(trial, engine + '-' + name)
      try {
        console.log('\nRUN', engine, name)
        const env = await environment(dir, binary)
        const script = await browserScript(snapshot, engine, name)
        await run(process.execPath, [join(import.meta.dirname, 'execute.mjs'), engine, script],
          { cwd: snapshot, env }, 180000)
        console.log('PASS', engine, name, name === 'poster' ? '(deck poster excerpt)' : '(complete)')
      } catch (error) {
        failed.push(engine + '/' + name)
        console.error('FAIL', engine, name, error)
      } finally {
        await stopBrowsers(dir)
      }
    }
  }
} finally {
  try {
    const used = execFileSync('du', ['-sk', '--', trial], { encoding: 'utf8' }).split(/\s/)[0]
    console.log('Removing', used, 'KiB of disposable files from', trial)
  } catch {
    console.log('Removing disposable files from', trial)
  } finally {
    await rm(trial, { force: true, recursive: true, maxRetries: 3 })
  }
}
if (interrupted || failed.length) {
  console.error({ failed, interrupted })
  process.exitCode = 1
}
