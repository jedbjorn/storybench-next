import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const repo = resolve(import.meta.dirname, '../../..')
const commit = 'c5abffbb47078b78bdf1b21f54b0803768b90a78'
const [mode, ...filters] = process.argv.slice(2)
const modes = {
  control: ['control'],
  native: ['native'],
  compare: ['control', 'native'],
  wire: ['wire']
}
const all = ['delegation', 'deliverables']
const suites = filters.length ? [...new Set(filters)] : all
assert.equal(process.platform, 'linux')
assert(
  Object.hasOwn(modes, mode) && suites.every((name) => all.includes(name)),
  'Use control | native | compare | wire [delegation] [deliverables]'
)
const trial = mkdtempSync('/tmp/sbcr-')
const frozen = join(trial, 'frozen')
const binary = join(frozen, 'storybench')
const read = (file) => readFileSync(file, 'utf8')

function prepare() {
  const archive = execFileSync(
    'git',
    [
      'archive',
      commit,
      'bin',
      'lib',
      'test',
      'web',
      'plugins',
      'examples',
      'package.json',
      'package-lock.json'
    ],
    { cwd: repo, maxBuffer: 32 << 20 }
  )
  mkdirSync(frozen)
  execFileSync('tar', ['-xf', '-', '-C', frozen], { input: archive })
  const { packages } = JSON.parse(read(join(frozen, 'package-lock.json')))
  for (const dep of Object.keys(packages[''].dependencies)) {
    const path = 'node_modules/' + dep
    assert.equal(JSON.parse(read(join(repo, path, 'package.json'))).version, packages[path].version, dep)
  }
  symlinkSync(join(repo, 'node_modules'), join(frozen, 'node_modules'))
  console.log('Baseline', commit, 'trial', trial)
  if (modes[mode].includes('native')) {
    const build = resolve(process.env.STORYBENCH_BIN ?? join(repo, 'target/debug/storybench'))
    execFileSync('cp', ['--reflink=auto', build, binary])
    const bytes = readFileSync(binary)
    assert.equal(bytes.toString('ascii', 1, 4), 'ELF')
    console.log('Native', build, 'SHA256', createHash('sha256').update(bytes).digest('hex'))
  }
}

function script(name, engine) {
  const original = join(frozen, 'test', name + '.browser.js')
  if (engine === 'control') return original
  const source = read(original)
  const adapter = new URL('./app.mjs', import.meta.url).href
  const adapted = source.replace("'../lib/server.js'", JSON.stringify(adapter))
  assert.notEqual(adapted, source)
  assert.equal(adapted.replace(JSON.stringify(adapter), "'../lib/server.js'"), source)
  const copy = join(frozen, 'test', 'adapted-' + name + '.browser.js')
  writeFileSync(copy, adapted)
  return copy
}

function environment(dir, engine, name) {
  const bin = join(dir, 'bin')
  const home = join(dir, 'home')
  const tmp = join(dir, 'tmp')
  for (const path of [dir, bin, home, tmp]) mkdirSync(path)
  for (const tool of [
    'chromium',
    'ffmpeg',
    'ffprobe',
    'python3',
    'nice',
    'ionice',
    'setsid',
    'sh',
    'bash',
    'env',
    'uname',
    'cat',
    'which',
    'dirname',
    'readlink'
  ])
    symlinkSync('/usr/bin/' + tool, join(bin, tool))
  symlinkSync(process.execPath, join(bin, 'node'))
  // Chromium uses the frozen Playwright authorization route. No external DNS or traffic.
  const chrome = join(bin, 'browser')
  writeFileSync(
    chrome,
    '#!/bin/sh\nexec /usr/bin/chromium --host-resolver-rules="MAP * ~NOTFOUND, EXCLUDE 127.0.0.1" --proxy-server=http://127.0.0.1:1 "$@"\n',
    { mode: 0o700 }
  )
  return {
    HOME: home,
    PATH: bin,
    TMPDIR: tmp,
    LANG: 'C.UTF-8',
    TZ: 'UTC',
    CHROMIUM: chrome,
    PYTHONDONTWRITEBYTECODE: '1',
    STORYBENCH_TEST_OUTPUT: join(dir, 'shots'),
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: '127.0.0.1,localhost',
    NODE_USE_ENV_PROXY: '1',
    PARITY_DIR: dir,
    PARITY_SUITE: name,
    PARITY_SNAPSHOT: frozen,
    PARITY_ENGINE: engine === 'native' ? 'native' : 'control',
    PARITY_BIN: binary
  }
}

let active,
  interrupted = false
function stop(signal) {
  if (!active?.pid) return
  try {
    process.kill(-active.pid, signal)
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () => {
    interrupted = true
    stop('SIGTERM')
  })

async function run(name, engine) {
  console.log('RUN', engine, name)
  const env = environment(join(trial, engine + '-' + name), engine, name)
  active = spawn(process.execPath, [script(name, engine)], {
    env,
    cwd: frozen,
    detached: true,
    stdio: ['ignore', 'inherit', 'inherit']
  })
  let timedOut = false
  const timeout = setTimeout(() => {
    timedOut = true
    stop('SIGKILL')
  }, 120000)
  try {
    const [code, signal] = await once(active, 'exit')
    assert(!timedOut && code === 0, timedOut ? 'Timeout' : 'Exited ' + (signal ?? code))
    console.log('PASS', engine, name)
  } finally {
    clearTimeout(timeout)
    stop('SIGKILL')
    active = undefined
  }
}

try {
  prepare()
  for (const name of suites)
    for (const engine of modes[mode]) {
      if (interrupted) break
      try {
        await run(name, engine)
      } catch (error) {
        console.error('FAIL', engine, name, error)
        process.exitCode = 1
      }
    }
  if (interrupted) process.exitCode = 1
} finally {
  try {
    const size = execFileSync('du', ['-sk', trial], { encoding: 'utf8' }).split(/\s/)[0]
    console.log('Cleaning', size, 'KiB from', trial)
  } finally {
    rmSync(trial, { recursive: true, maxRetries: 3 })
  }
}
