import { spawn } from 'node:child_process'
import {
  accessSync,
  constants,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  closeSync,
  readSync,
  realpathSync,
  rmSync,
  symlinkSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const checkout = resolve(import.meta.dirname, '../..')
const revision = 'c5abffbb47078b78bdf1b21f54b0803768b90a78'
const suites = [
  'agents',
  'arc-inputs',
  'arc-workflow',
  'browser-tools',
  'canva',
  'creative',
  'deck',
  'postures',
  'review-frame',
  'video-audio',
  'video-ingest',
  'video-revision',
  'video-visual',
  'video-workflow',
  'workspace-admin'
]
const [target = 'native', scope = 'all', ...requested] = process.argv.slice(2)
if (
  !['baseline', 'native'].includes(target) ||
  !['all', 'differential', 'replay', 'integration'].includes(scope) ||
  (scope === 'integration' && target !== 'native') ||
  (requested.length && (scope !== 'replay' || requested.some((name) => !suites.includes(name))))
) {
  throw Error(
    'Usage: node test/mcp-parity/run.mjs [native|baseline] [all|differential|replay [suite …]|integration (native only)]'
  )
}

function nativeExecutable() {
  const name = process.platform === 'win32' ? 'storybench.exe' : 'storybench'
  const source = resolve(process.env.STORYBENCH_BIN || join(checkout, 'target', 'release', name))
  try {
    accessSync(source, constants.X_OK)
  } catch {
    throw Error('Build the native CLI or set STORYBENCH_BIN to an executable: ' + source)
  }
  const header = Buffer.alloc(4)
  const fd = openSync(source, 'r')
  try {
    readSync(fd, header)
  } finally {
    closeSync(fd)
  }
  const nativeHeaders = [
    '7f454c46',
    'feedface',
    'cefaedfe',
    'feedfacf',
    'cffaedfe',
    'cafebabe',
    'bebafeca',
    'cafebabf',
    'bfbafeca'
  ]
  if (!nativeHeaders.includes(header.toString('hex')) && header.toString('ascii', 0, 2) !== 'MZ')
    throw Error('STORYBENCH_BIN must point to a native executable: ' + source)
  return { name, source }
}

const executable = target === 'native' ? nativeExecutable() : undefined
// Use a short path outside dot-directories. Several frozen tests also place
// UNIX sockets or candidates for source import underneath TMPDIR.
const trial = realpathSync(mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'sbm-')))

function trialEnvironment(snapshot, binary) {
  const home = join(trial, 'home')
  const temp = join(trial, 'tmp')
  const env = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_CACHE_HOME: join(home, '.cache'),
    TMPDIR: temp,
    TMP: temp,
    TEMP: temp,
    STORYBENCH_ROOT: join(trial, 'library'),
    SB_MCP_TRIAL: trial,
    SB_MCP_SNAPSHOT: snapshot,
    SB_MCP_TARGET: target,
    ...(binary && { SB_MCP_BINARY: binary })
  }
  const passThrough = new Set([
    'PATH',
    'LANG',
    'LC_ALL',
    'SYSTEMROOT',
    'WINDIR',
    'SYSTEMDRIVE',
    'COMSPEC',
    'PROGRAMFILES',
    'PROGRAMFILES(X86)',
    'PROCESSOR_ARCHITECTURE',
    'PATHEXT',
    'CHROMIUM',
    'TESSDATA_PREFIX'
  ])
  for (const [key, value] of Object.entries(process.env)) {
    if (passThrough.has(key.toUpperCase())) env[key] = value
  }
  for (const dir of [home, temp, env.APPDATA, env.LOCALAPPDATA]) mkdirSync(dir, { recursive: true })
  return env
}

function exited(child) {
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (status, signal) => resolve(status ?? (signal ? 1 : 0)))
  })
}

async function extract(snapshot, env) {
  const git = spawn('git', ['archive', revision], {
    cwd: checkout,
    env,
    stdio: ['ignore', 'pipe', 'inherit']
  })
  const tar = spawn('tar', ['-xf', '-', '-C', snapshot], { env, stdio: ['pipe', 'inherit', 'inherit'] })
  tar.stdin.on('error', (error) => git.stdout.destroy(error))
  git.stdout.on('error', () => tar.stdin.destroy())
  git.stdout.pipe(tar.stdin)
  const statuses = await Promise.allSettled([exited(git), exited(tar)])
  for (const result of statuses) {
    if (result.status === 'rejected') throw result.reason
    if (result.value) throw Error('Could not extract frozen Git revision ' + revision)
  }
}

let interrupted = false
async function run(args, cwd, env) {
  const child = spawn(process.execPath, args, { cwd, env, stdio: 'inherit' })
  const interrupt = () => {
    interrupted = true
    child.kill('SIGTERM')
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, interrupt)
  try {
    if (await exited(child)) process.exitCode = 1
  } finally {
    for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, interrupt)
  }
}

try {
  const snapshot = join(trial, 'source')
  const binary = executable && join(snapshot, executable.name)
  const env = trialEnvironment(snapshot, binary)
  mkdirSync(snapshot)
  await extract(snapshot, env)
  const modules = join(checkout, 'node_modules')
  accessSync(join(modules, '@modelcontextprotocol/sdk/package.json'), constants.R_OK)
  symlinkSync(modules, join(snapshot, 'node_modules'), 'junction')
  // Put the supplied binary beside the frozen deck/video plugins, matching
  // an installed payload and the existing assertions about plugin locations.
  if (binary) copyFileSync(executable.source, binary)
  console.log('Storybench MCP oracle 3.19.0 (' + revision + ')')
  console.log('MCP target ' + (binary ? executable.source : 'frozen JavaScript CLI'))
  if (scope === 'all' || scope === 'differential')
    await run(['--test', join(import.meta.dirname, 'differential.test.mjs')], snapshot, env)
  if ((scope === 'all' || scope === 'replay') && !interrupted)
    await run(
      [
        '--import',
        join(import.meta.dirname, 'register-replay.mjs'),
        '--test',
        '--test-timeout=180000',
        '--test-concurrency=2',
        ...(requested.length ? requested : suites).map((name) =>
          join(snapshot, 'test', name + '.test.js')
        )
      ],
      snapshot,
      env
    )
  if (binary && (scope === 'all' || scope === 'integration') && !interrupted)
    await run(['--test', join(import.meta.dirname, 'native-integration.test.mjs')], snapshot, env)
} finally {
  rmSync(trial, { recursive: true, force: true, maxRetries: 5 })
}
