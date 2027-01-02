import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { join, resolve } from 'node:path'
import { build } from './build.mjs'

const repo = resolve(import.meta.dirname, '../../..')
const commit = 'c5abffbb47078b78bdf1b21f54b0803768b90a78'
const [mode, ...filters] = process.argv.slice(2)
const engines = {
  control: ['control'],
  native: ['native'],
  compare: ['control', 'native'],
  'diagnose-workers': ['native', 'age-clock']
}
const all = ['chat', 'workers', 'quota']
const diagnose = mode === 'diagnose-workers'
const suites = diagnose ? ['workers'] : filters.length ? filters : all
assert.equal(process.platform, 'linux')
assert(
  Object.hasOwn(engines, mode),
  'Use control | native | compare [chat | workers | quota | leads ...] or diagnose-workers'
)
for (const name of suites) assert([...all, 'leads'].includes(name), 'Unknown suite ' + name)
const trial = mkdtempSync('/tmp/sbp-')
const snapshot = join(trial, 'frozen')
const stock = join(snapshot, 'storybench')
const binary = join(snapshot, 'storybench-fixtures')
const diagnostic = diagnose ? join(snapshot, 'storybench-age-clock') : undefined
const read = (file) => readFileSync(file, 'utf8')
const failures = []
let active,
  interrupted = false,
  removed = 0

function clean(path) {
  if (!existsSync(path)) return
  try {
    removed += parseInt(execFileSync('du', ['-sk', path]))
  } finally {
    rmSync(path, { recursive: true, maxRetries: 3 })
  }
}

function prepare() {
  console.log('Frozen', commit, 'trial', trial)
  mkdirSync(snapshot)
  const archive = execFileSync(
    'git',
    [
      'archive',
      commit,
      'bin',
      'lib',
      'web',
      'test',
      'examples',
      'plugins',
      'package.json',
      'package-lock.json'
    ],
    { cwd: repo, maxBuffer: 32 << 20 }
  )
  execFileSync('tar', ['-xf', '-', '-C', snapshot], { input: archive })
  const { packages } = JSON.parse(read(join(snapshot, 'package-lock.json')))
  for (const dep of Object.keys(packages[''].dependencies)) {
    const file = 'node_modules/' + dep
    assert.equal(JSON.parse(read(join(repo, file, 'package.json'))).version, packages[file].version, dep)
  }
  symlinkSync(join(repo, 'node_modules'), join(snapshot, 'node_modules'))
  if (!engines[mode].includes('native')) return

  // Keep the uninstrumented server for chat-leads, including all its MCP launches.
  const hash = (file) => console.log(execFileSync('sha256sum', [file], { encoding: 'utf8' }).trim())
  if (suites.some((s) => all.includes(s))) {
    // Both servers in chat must reflect the very same revision, even when
    // target/debug/storybench predates a concurrent fix in the chat crate.
    const needsStock = suites.includes('chat') || suites.includes('leads')
    build(repo, trial, binary, needsStock ? stock : undefined, diagnostic)
    if (needsStock) hash(stock)
    hash(binary)
    if (diagnostic) hash(diagnostic)
    for (const path of ['target', 'build', 'source']) clean(join(trial, path))
  } else {
    execFileSync('cp', ['--reflink=auto', join(repo, 'target/debug/storybench'), stock])
    hash(stock)
  }

  const app = read(join(import.meta.dirname, '../app.mjs'))
  assert(app.includes("'./fixtures.mjs'") && app.includes('process.env.PARITY_BIN'))
  const adapted = app
    .replace("'./fixtures.mjs'", JSON.stringify(new URL('./fixtures.mjs', import.meta.url).href))
    .replace(
      "const cwd = native ? join(import.meta.dirname, '../..') : snapshot",
      'const cwd = snapshot'
    )
  writeFileSync(join(snapshot, 'app.mjs'), adapted)
  writeFileSync(
    join(snapshot, 'stock.mjs'),
    adapted.replace('process.env.PARITY_BIN', 'process.env.PARITY_STOCK')
  )
}

// Change import paths only. The control runs the original files directly.
function script(name, engine) {
  const native = engine === 'native'
  const test = join(snapshot, 'test')
  function copy(file, lead = false) {
    const original = read(join(test, file))
    const body = original
      .replace("'../lib/server.js'", lead ? "'../stock.mjs'" : "'../app.mjs'")
      .replace("'./chat-leads.js'", "'./native-chat-leads.js'")
      .replace("'../lib/agents.js'", JSON.stringify(new URL('./fixtures.mjs', import.meta.url).href))
    const code = (source) => source.split('\n').filter((s) => !s.startsWith('import '))
    assert.deepEqual(code(body), code(original))
    assert(!body.includes('../lib/server.js') && !body.includes('../lib/agents.js'))
    const target = join(test, 'native-' + file)
    writeFileSync(target, body)
    return target
  }
  if (native && ['chat', 'leads'].includes(name)) copy('chat-leads.js', true)
  if (name === 'leads') {
    // Independently runnable even if the earlier sidebar assertions fail.
    const path = join(test, 'leads-only.mjs')
    writeFileSync(
      path,
      [
        "import { launchBrowser } from './browser-driver.js'",
        "import { fixtureClient } from './test-platform.js'",
        "import { checkChatLeads } from './" + (native ? 'native-' : '') + "chat-leads.js'",
        "for (const id of ['codex', 'claude', 'opencode']) await fixtureClient(process.env.HOME, id)",
        'const browser = await launchBrowser()',
        'try { await checkChatLeads(browser, process.env.HOME, process.env.STORYBENCH_TEST_OUTPUT) }',
        'finally { await browser.close() }'
      ].join('\n')
    )
    return path
  }
  const file = name + '.browser.js'
  return native ? copy(file) : join(test, file)
}

function stop(signal) {
  if (active?.pid) {
    try {
      process.kill(-active.pid, signal)
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () => {
    interrupted = true
    stop('SIGTERM')
  })

async function run(name, engine) {
  console.log('RUN', engine, name)
  const ageClock = engine === 'age-clock'
  if (ageClock) console.log('DIAGNOSTIC ONLY, 3-second age clock. Primary result unchanged.')
  const dir = mkdtempSync(join(trial, 't'))
  let timeout, kill
  try {
    const env = {
      HOME: join(dir, 'home'),
      TMPDIR: join(dir, 'tmp'),
      PATH: join(dir, 'bin'),
      STORYBENCH_TEST_OUTPUT: join(dir, 'shots'),
      LANG: 'C.UTF-8',
      TZ: 'UTC',
      PARITY_DIR: dir,
      PARITY_ENGINE: ageClock ? 'native' : engine,
      PARITY_SUITE: name,
      PARITY_STOCK: stock,
      PARITY_BIN: ageClock ? diagnostic : binary,
      PARITY_SNAPSHOT: snapshot,
      PYTHONDONTWRITEBYTECODE: '1'
    }
    for (const path of [env.HOME, env.TMPDIR, env.PATH, env.STORYBENCH_TEST_OUTPUT]) mkdirSync(path)
    for (const tool of [
      'chromium',
      'ffmpeg',
      'ffprobe',
      'python3',
      'pdftoppm',
      'pdfinfo',
      'pdftotext',
      'pdftocairo',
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
    ]) {
      const file = join('/usr/bin', tool)
      if (existsSync(file)) symlinkSync(file, join(env.PATH, tool))
    }
    symlinkSync(process.execPath, join(env.PATH, 'node'))
    active = spawn(process.execPath, [script(name, env.PARITY_ENGINE)], {
      cwd: snapshot,
      detached: true,
      env,
      stdio: ['ignore', 'inherit', 'inherit']
    })
    timeout = setTimeout(() => {
      console.error('TIMEOUT', engine, name)
      stop('SIGTERM')
      kill = setTimeout(() => stop('SIGKILL'), 3000)
    }, 240000)
    const [code, signal] = await once(active, 'exit')
    assert(!kill && code === 0, 'Exit ' + (signal ?? code))
    console.log(ageClock ? 'DIAGNOSTIC completed' : 'PASS full', engine, name)
  } finally {
    clearTimeout(timeout)
    clearTimeout(kill)
    stop('SIGKILL')
    active = undefined
    clean(dir)
  }
}

try {
  prepare()
  for (const name of suites)
    for (const engine of engines[mode]) {
      if (interrupted) break
      try {
        await run(name, engine)
      } catch (error) {
        console.error('FAIL', engine, name, error)
        failures.push(engine + '/' + name)
      }
    }
} finally {
  clean(trial)
  console.log('Removed', removed, 'KiB of trial data')
}
console.log({ failures, interrupted })
if (failures.length || interrupted) process.exitCode = 1
