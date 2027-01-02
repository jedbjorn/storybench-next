import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { once } from 'node:events'
import { browser, contracts, inventory } from './matrix.mjs'
import { nativeBrowser } from './compare/browser.mjs'
import { checkInputs, nativeRunner, nativeSnapshot } from './compare/snapshot.mjs'

const repo = resolve(import.meta.dirname, '../..')
const commit = 'c5abffbb47078b78bdf1b21f54b0803768b90a78'
const build = join(repo, 'target/debug/storybench')
const git = (...args) => execFileSync('git', args, { cwd: repo, maxBuffer: 16 << 20 })
const [mode, ...filters] = process.argv.slice(2)
const engines = {
  repeat: ['control', 'control'],
  control: ['control'],
  native: ['native'],
  compare: ['control', 'native']
}
const files = {
  server: 'server.test.js',
  htmlHost: 'html-host.test.js',
  ...Object.fromEntries(
    Object.keys(browser).map((name) => [name, name === 'browser' ? 'browser.js' : name + '.browser.js'])
  )
}
const excerpts = { sampleReview: 'sample', deckReview: 'deck' }
const groups = {
  contracts: Object.keys(contracts),
  core: [...Object.keys(contracts), 'server', 'htmlHost'],
  browsers: Object.keys(browser),
  all: [...Object.keys(contracts), ...Object.keys(files)]
}
const suites = [
  ...new Set((filters.length ? filters : ['core']).flatMap((name) => groups[name] ?? name))
]
if (mode === 'inventory') {
  checkInputs((file) => git('show', commit + ':' + file))
  inventory(
    (path) => git('show', commit + ':' + path).toString(),
    git('ls-tree', '-r', '--name-only', commit, 'test').toString().trim().split('\n'),
    files
  )
  for (const name of [...groups.browsers, 'server', 'htmlHost', ...Object.keys(excerpts)]) {
    if (browser[name]?.runner) {
      execFileSync(process.execPath, [
        '--check',
        join(import.meta.dirname, browser[name].runner, 'run.mjs')
      ])
      continue
    }
    const source = git('show', commit + ':test/' + files[excerpts[name] ?? name]).toString()
    execFileSync(process.execPath, ['--check', '--input-type=module'], {
      input: adapt(name, 'native', source)
    })
  }
  console.log('Checked pinned inputs, main adapters and standalone runner syntax')
  process.exit(0)
}
assert(
  Object.hasOwn(engines, mode),
  'Use inventory | control | repeat | native | compare [core | browsers | all | suite ...]'
)
assert.equal(process.platform, 'linux', 'Disposable HOME and tool PATH are for the Linux QA host')
for (const name of suites)
  assert(
    Object.hasOwn(excerpts, name) || Object.hasOwn(files, name) || Object.hasOwn(contracts, name),
    'Unknown suite ' + name
  )
if (engines[mode].includes('native'))
  assert(existsSync(build), 'Missing ' + build + ' (build with cargo build --offline --bin storybench)')
const cache = join(homedir(), '.cache/storybench-next')
mkdirSync(cache, { recursive: true })
const trial = mkdtempSync(join(cache, 'parity-'))
const binary = join(trial, 'storybench')
const snapshot = join(trial, 'frozen')
const size = (path) => Number(execFileSync('du', ['-sk', path], { encoding: 'utf8' }).split(/\s/)[0])
let freed = 0
function clean(path) {
  try {
    freed += size(path)
  } finally {
    rmSync(path, { recursive: true, maxRetries: 3 })
  }
}

function environment(dir, engine, name, short) {
  const bin = join(dir, 'bin')
  const tmp = join(dir, 'x')
  const home = join(dir, 'home')
  const output = join(dir, 'shots')
  for (const path of [bin, tmp, home, output]) mkdirSync(path)
  // Chromium and fixture sockets need short paths even under a nested cache.
  const scratch = join(short, 'tmp')
  symlinkSync(tmp, scratch, 'dir')
  assert.equal(realpathSync(scratch), realpathSync(tmp))
  // /usr/bin on the QA host contains live agent executables. Do not inherit PATH or credentials.
  for (const tool of [
    'python3',
    'ffmpeg',
    'ffprobe',
    'pdftoppm',
    'pdftocairo',
    'pdfinfo',
    'pdftotext',
    'chromium',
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
    if (existsSync(file)) symlinkSync(file, join(bin, tool))
  }
  symlinkSync(process.execPath, join(bin, 'node'))
  writeFileSync(join(bin, 'xdg-open'), '#!/bin/sh\nprintf "%s\\n" "$1" >> "$PARITY_DIR/opened"\n', {
    mode: 0o700
  })
  return {
    PARITY_CAMERA: camera,
    HOME: home,
    PATH: bin,
    TMPDIR: scratch,
    PARITY_SCRATCH: tmp,
    LANG: 'C.UTF-8',
    TZ: 'UTC',
    PYTHONDONTWRITEBYTECODE: '1',
    STORYBENCH_TEST_OUTPUT: output,
    PARITY_DIR: dir,
    PARITY_SUITE: name,
    PARITY_ENGINE: engine,
    PARITY_BIN: binary,
    PARITY_SNAPSHOT: snapshot
  }
}

// Run disposable copies through the same fixture setup for either CLI.
function prepare(name, engine) {
  const file = files[excerpts[name] ?? name]
  if (!file) return join(import.meta.dirname, 'contracts.mjs')
  const source = join(snapshot, 'test', file)
  const target = join(snapshot, 'test', 'adapted-' + file)
  writeFileSync(target, adapt(name, engine, readFileSync(source, 'utf8')))
  return target
}

function adapt(name, engine, frozen) {
  const original = engine === 'native' ? nativeBrowser(name, frozen) : frozen
  const adapter = new URL('./app.mjs', import.meta.url).href
  let body = original.replace("'../lib/server.js'", JSON.stringify(adapter))
  assert.notEqual(body, original)
  // Keep the fixture libraries and homes on their canonical cache paths.
  body = body.replace(/\b(?:os\.)?tmpdir\(\)/g, 'process.env.PARITY_SCRATCH')
  // Two independently named excerpts. Neither counts as the full suite.
  if (name === 'sampleReview') {
    body = body
      .replace(
        /const \{ publicKey,[\s\S]*?let browser/,
        'const { url, store, server, deckOrigin } = await start(root, 0, {home:root})\nlet browser'
      )
      .replace(
        /  assert.equal\(checks, 0\)[\s\S]*?  await click\('Try sample deck'\)/,
        "  await click('Try sample deck')"
      )
    assert.doesNotMatch(body, /api\/updates|installed\+\+/)
    assert.match(body, /sample admission/)
  }
  if (name === 'deckReview') {
    body = body.replace(/  \/\/ The thumbnail renderer[\s\S]*?\n\} catch \(error\)/, '} catch (error)')
    assert.doesNotMatch(body, /server.on\(/)
    assert.match(body, /PASS publish deck/)
  }
  if (name === 'questions')
    body = body.replace(
      "  await click('Chat settings')",
      "  await page.locator('#agent-pane textarea:enabled').first().waitFor()\n  await click('Chat settings')"
    )
  if (name === 'assets')
    body = body.replace("join(home, 'Camera')", "join(process.env.PARITY_CAMERA, 'Camera')")
  if (name === 'queue')
    body = body.replace(
      "  await click('Chat settings')",
      "  await page.getByText('studio', {exact:true}).first().waitFor()\n  await click('Chat settings')"
    )
  if (engine === 'native') {
    body = body.replaceAll(
      /process\.execPath,(\s*(?:args: )?\[\s*)'bin\/storybench.js',\s*/g,
      'process.env.PARITY_BIN,$1'
    )
    assert.doesNotMatch(body, /bin\/storybench\.js|process\.execPath/)
  }
  if (!Object.hasOwn(excerpts, name)) {
    const assertions = (source) => source.split('\n').filter((line) => /\bassert[.(]/.test(line))
    assert.deepEqual(assertions(body), assertions(original), name + ' assertion drift')
  }
  return body
}

let active
const camera = join('/tmp', 'storybench-camera-' + randomUUID())
function stop(signal) {
  if (active?.pid) {
    try {
      process.kill(-active.pid, signal)
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }
}
let interrupted = false
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () => {
    interrupted = true
    stop('SIGTERM')
  })
async function run(name, engine) {
  console.log('\nRUN', engine, name)
  const dir = join(trial, 't')
  mkdirSync(dir)
  let timeout,
    kill,
    short,
    linked = false
  try {
    short = mkdtempSync('/tmp/sb-parity-')
    const env = environment(dir, engine, name, short)
    // The local picker requires a visible camera path. Alias only the disposable
    // input directory, keeping the files in the per-run project cache.
    if (['assets', 'imports'].includes(name)) {
      const input = join(dir, 'input')
      mkdirSync(input)
      symlinkSync(input, camera, 'dir')
      linked = true
    }
    const script = prepare(name, engine)
    active = spawn(process.execPath, [script], {
      cwd: snapshot,
      env,
      detached: true,
      stdio: ['ignore', 'inherit', 'inherit']
    })
    timeout = setTimeout(() => {
      console.error('TIMEOUT', engine, name)
      stop('SIGTERM')
      kill = setTimeout(() => stop('SIGKILL'), 3000)
    }, 180000)
    const [code, signal] = await once(active, 'exit')
    assert(!kill && code === 0, engine + ' ' + name + ' exited ' + (signal ?? code))
    if (Object.hasOwn(contracts, name)) return JSON.parse(readFileSync(join(dir, 'observations.json')))
  } finally {
    clearTimeout(timeout)
    clearTimeout(kill)
    stop('SIGKILL')
    active = undefined
    if (short) rmSync(short, { recursive: true, maxRetries: 3 })
    if (linked) rmSync(camera)
    clean(dir)
  }
}
async function runGroup(group, names, engine) {
  const driver =
    engine === 'native' ? nativeRunner(repo, trial, group) : join(import.meta.dirname, group, 'run.mjs')
  console.log('RUN', engine, group, ...names)
  active = spawn(process.execPath, [driver, engine, ...names], {
    cwd: repo,
    env: { ...process.env, STORYBENCH_BIN: binary },
    detached: true,
    stdio: ['ignore', 'inherit', 'inherit']
  })
  try {
    const [code, signal] = await once(active, 'exit')
    assert.equal(code, 0, group + ' exited ' + (signal ?? code))
  } finally {
    active = undefined
  }
}

const failed = []
const separate = Map.groupBy(
  suites.filter((name) => browser[name]?.runner),
  (name) => browser[name].runner
)
const main = suites.filter((name) => !browser[name]?.runner)
try {
  // Cargo can replace the executable during a long UI run. Linux then
  // reports current_exe as "... (deleted)" and subsequent MCP spawns fail.
  if (engines[mode].includes('native')) {
    for (const name of ['web', 'lib', 'examples', 'plugins', 'node_modules'])
      symlinkSync(join(repo, name), join(trial, name), 'dir')
    execFileSync('cp', ['--reflink=auto', build, binary])
    console.log(
      'Native',
      build,
      'SHA256',
      createHash('sha256').update(readFileSync(binary)).digest('hex')
    )
  }
  if (mode === 'native' && !suites.includes('resources')) {
    nativeSnapshot(repo, snapshot)
    console.log('Pinned source fixtures', commit, 'trial', trial)
  } else {
    mkdirSync(snapshot)
    const archive = git(
      'archive',
      commit,
      'bin',
      'lib',
      'test',
      'web',
      'examples',
      'plugins',
      'package.json',
      'package-lock.json'
    )
    execFileSync('tar', ['-xf', '-', '-C', snapshot], { input: archive })
    console.log('Baseline', commit, 'trial', trial)
  }
  const { packages } = JSON.parse(readFileSync(join(snapshot, 'package-lock.json')))
  for (const name of Object.keys(packages[''].dependencies)) {
    const dep = 'node_modules/' + name
    assert.equal(
      JSON.parse(readFileSync(join(repo, dep, 'package.json'))).version,
      packages[dep].version,
      dep
    )
  }
  symlinkSync(join(repo, 'node_modules'), join(snapshot, 'node_modules'), 'dir')
  for (const name of main) {
    if (interrupted) break
    try {
      const results = []
      for (const engine of engines[mode]) {
        if (interrupted) throw Error('Interrupted')
        results.push(await run(name, engine))
      }
      if (results.length === 2 && Object.hasOwn(contracts, name))
        assert.deepStrictEqual(results[1], results[0])
      console.log('PASS', mode, name, Object.hasOwn(excerpts, name) ? '(excerpt only)' : '')
    } catch (error) {
      console.error(error)
      failed.push(name)
    }
  }
  for (const [group, names] of separate) {
    if (interrupted) break
    try {
      for (const engine of engines[mode]) {
        if (interrupted) throw Error('Interrupted')
        await runGroup(group, names, engine)
      }
      console.log('PASS', mode, group, ...names)
    } catch (error) {
      console.error(error)
      failed.push(group)
    }
  }
} finally {
  clean(trial)
  console.log('Removed', freed, 'KiB of disposable trials')
}
console.log({ mode, failed, interrupted })
if (failed.length || interrupted) process.exitCode = 1
