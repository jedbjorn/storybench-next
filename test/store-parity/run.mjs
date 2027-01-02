import { spawn } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  clockAvailable,
  directImports,
  frozenRevision,
  httpOnly,
  jsOnly,
  outsideNative,
  outsideStore,
  requiresClock,
  storeTests,
  supplemental
} from './suite.mjs'

const harness = dirname(fileURLToPath(import.meta.url))
const repo = resolve(harness, '../..')
const [mode = 'compare', ...selection] = process.argv.slice(2)
const windows = process.platform === 'win32'
const driver =
  process.env.STORYBENCH_STORE_CONTRACT_BIN ??
  join(repo, 'target', 'debug', 'examples', windows ? 'contract.exe' : 'contract')
const known = [...storeTests, ...jsOnly, supplemental]
let interrupted = false

function skippedNames(names) {
  const quote = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return '--test-skip-pattern=^(?:' + names.map(quote).join('|') + ')$'
}

function exclusions(native) {
  return {
    ...outsideStore,
    ...(native && outsideNative),
    ...(native &&
      !clockAvailable &&
      Object.fromEntries(
        requiresClock.map((name) => [name, 'Requires the Linux test-only frozen wall clock.'])
      ))
  }
}

function report(native) {
  for (const [file, reason] of Object.entries(httpOnly)) console.log(`Out of scope: ${file} — ${reason}`)
  for (const [test, reason] of Object.entries(exclusions(native)))
    console.log(`Unexercised: ${test} — ${reason}`)
  if (native) {
    console.log('JS-only suites run in baseline mode: ' + jsOnly.join(', '))
    if (!clockAvailable)
      console.log('Unexercised: consumed-cleanup.test.js — requires the frozen wall clock.')
  }
}

function safeEnv(temp, home) {
  const inherited = new Set([
    'PATH',
    'PATHEXT',
    'SYSTEMROOT',
    'WINDIR',
    'COMSPEC',
    'SYSTEMDRIVE',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'TZ'
  ])
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => inherited.has(key.toUpperCase()))
    ),
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'roaming'),
    LOCALAPPDATA: join(home, 'local'),
    XDG_CACHE_HOME: join(home, 'cache'),
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_DATA_HOME: join(home, 'data'),
    XDG_STATE_HOME: join(home, 'state'),
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp
  }
}

function runProcess(command, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: 'inherit', windowsHide: true })
    const forward = (signal) => {
      interrupted = true
      child.kill(signal)
    }
    process.on('SIGINT', forward)
    process.on('SIGTERM', forward)
    child.once('error', reject)
    child.once('close', (code, signal) => {
      process.off('SIGINT', forward)
      process.off('SIGTERM', forward)
      if (signal) console.error(`${command} exited on ${signal}`)
      resolve(code ?? 1)
    })
  })
}

async function extract(snapshot) {
  const archive = join(dirname(snapshot), 'frozen.tar')
  const archived = await runProcess(
    'git',
    [
      'archive',
      '--output=' + archive,
      frozenRevision,
      'package.json',
      'lib',
      'web',
      'plugins',
      'examples',
      'test/test-platform.js',
      ...[...storeTests, ...jsOnly].map((name) => 'test/' + name)
    ],
    { cwd: repo }
  )
  if (archived || interrupted) throw Error('Could not archive the frozen Store tests')
  const extracted = await runProcess('tar', ['-xf', archive, '-C', snapshot])
  if (extracted || interrupted) throw Error('Could not extract the frozen Store tests')
  await rm(archive)
}

async function run(kind, trial, snapshot) {
  const native = kind === 'native'
  const supported = native
    ? [
        ...storeTests.filter((file) => clockAvailable || file !== 'consumed-cleanup.test.js'),
        supplemental,
        directImports
      ]
    : known
  const files = selection.length ? selection.filter((file) => supported.includes(file)) : supported
  if (selection.length) {
    for (const file of selection.filter((file) => !supported.includes(file)))
      console.log(`Unexercised in ${kind}: ${file}`)
  } else report(native)

  if (!files.length) {
    console.error(`No ${kind} tests selected`)
    return 1
  }

  const temp = join(trial, kind + '-t')
  const home = join(trial, kind + '-h')
  const cwd = join(trial, kind + '-wd')
  await Promise.all([temp, home, cwd].map((directory) => mkdir(directory)))
  const env = {
    ...safeEnv(temp, home),
    STORE_CONTRACT_SNAPSHOT: snapshot,
    ...(native && { STORE_CONTRACT_BIN: driver })
  }
  console.log(
    `\n${kind === 'native' ? 'Rust Store' : 'Frozen JS Store'} with frozen ${frozenRevision}\n`
  )
  return runProcess(
    process.execPath,
    [
      ...(native ? ['--import', join(harness, 'preload.mjs')] : []),
      '--test',
      '--test-isolation=none',
      '--test-concurrency=1',
      '--test-timeout=90000',
      skippedNames(Object.keys(exclusions(native))),
      ...files.map((file) => join(snapshot, 'test', file))
    ],
    { cwd, env }
  )
}

async function main() {
  if (mode === 'list') {
    console.log('Frozen native candidates: ' + storeTests.join(', '))
    console.log('Supplemental Store assertions: ' + supplemental)
    console.log('Native direct-import assertions: ' + directImports)
    report(true)
    return 0
  }
  if (
    !['baseline', 'native', 'compare'].includes(mode) ||
    selection.some((file) => !known.includes(file) && file !== directImports)
  )
    throw Error('Usage: node test/store-parity/run.mjs baseline|native|compare|list [test-file ...]')
  if (mode !== 'baseline' && (!isAbsolute(driver) || !existsSync(driver))) {
    throw Error(
      'Build the Store contract example or set STORYBENCH_STORE_CONTRACT_BIN to its absolute path.'
    )
  }
  const modules = join(repo, 'node_modules')
  if (!existsSync(modules))
    throw Error('Install the frozen npm dependencies with npm ci --ignore-scripts first.')

  // Use the ordinary system temp location, with short, non-hidden paths.
  const trial = await mkdtemp(join(windows ? tmpdir() : '/tmp', 'sbp-'))
  try {
    const snapshot = join(trial, 'v')
    await mkdir(snapshot)
    await extract(snapshot)
    await symlink(modules, join(snapshot, 'node_modules'), windows ? 'junction' : 'dir')
    await copyFile(join(harness, supplemental), join(snapshot, 'test', supplemental))
    await copyFile(join(harness, directImports), join(snapshot, 'test', directImports))
    const modes = mode === 'compare' ? ['baseline', 'native'] : [mode]
    let status = 0
    for (const kind of modes) {
      if (interrupted) break
      status |= await run(kind, trial, snapshot)
    }
    return interrupted ? 1 : status
  } finally {
    await rm(trial, { recursive: true, force: true, maxRetries: 3 })
  }
}

try {
  process.exitCode = await main()
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
