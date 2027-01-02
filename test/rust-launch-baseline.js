import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const checkout = resolve(import.meta.dirname, '..')
const revision = 'c5abffbb47078b78bdf1b21f54b0803768b90a78'
const [mode, ...suites] = process.argv.slice(2)
if (!['unit', 'browser'].includes(mode)) throw Error('Specify unit or browser.')

const cache = resolve(process.env.STORYBENCH_TEST_CACHE || join(homedir(), '.cache/storybench-next'))
mkdirSync(cache, { recursive: true })
const trial = mkdtempSync(join(cache, 'legacy-'))
let scratch
try {
  const snapshot = join(trial, 'source')
  const archive = join(trial, 'baseline.tar')
  mkdirSync(snapshot)
  execFileSync('git', ['archive', '--output', archive, revision], {
    cwd: checkout,
    stdio: 'inherit'
  })
  execFileSync('tar', ['-xf', archive, '-C', snapshot], { stdio: 'inherit' })
  rmSync(archive)
  symlinkSync(join(checkout, 'node_modules'), join(snapshot, 'node_modules'), 'junction')

  // Frozen imports reject dot-prefixed ancestors, and the Linux desktop uses a Unix socket.
  // macOS's usual TMPDIR is too long for these fixtures too.
  const scratchParent = realpathSync(process.platform === 'win32' ? tmpdir() : '/tmp')
  scratch = mkdtempSync(join(scratchParent, 'sb-'))
  // Bound Claude's upward project-settings search within the disposable fixtures.
  mkdirSync(join(scratch, '.git'))
  const home = join(scratch, 'home')
  const temp = join(scratch, 'tmp')
  const testVariables = new Set([
    'PATH',
    'PATHEXT',
    'SYSTEMROOT',
    'WINDIR',
    'SYSTEMDRIVE',
    'COMSPEC',
    'PROGRAMFILES',
    'PROGRAMFILES(X86)',
    'PROGRAMW6432',
    'PROGRAMDATA',
    'LANG',
    'TZ',
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'XAUTHORITY',
    'HEADED',
    'CHROMIUM',
    'PLAYWRIGHT_BROWSERS_PATH',
    'STORYBENCH_BROWSER',
    'PYTHONPATH',
    'HF_HUB_OFFLINE',
    'UV_CONFIG_FILE'
  ])
  const inherited = Object.entries(process.env).filter(
    ([name]) => testVariables.has(name.toUpperCase()) || /^(LC_|STORYBENCH_TEST_)/.test(name)
  )
  const env = {
    ...Object.fromEntries(inherited),
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    XDG_CACHE_HOME: join(home, '.cache'),
    TMPDIR: temp,
    TEMP: temp,
    TMP: temp,
    STORYBENCH_ROOT: join(scratch, 'library')
  }
  for (const dir of [home, temp, env.APPDATA, env.LOCALAPPDATA]) mkdirSync(dir, { recursive: true })
  if (env.STORYBENCH_TEST_OUTPUT) env.STORYBENCH_TEST_OUTPUT = resolve(env.STORYBENCH_TEST_OUTPUT)

  console.log(`JavaScript baseline ${revision}`)
  const run = (args) => execFileSync(process.execPath, args, { cwd: snapshot, env, stdio: 'inherit' })
  if (mode === 'unit') {
    run(['--test', ...(suites.length ? suites : ['test/*.test.js'])])
  } else {
    for (const suite of suites) run([suite])
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = error.status || 1
} finally {
  try {
    if (scratch) rmSync(scratch, { recursive: true, force: true, maxRetries: 5 })
  } finally {
    rmSync(trial, { recursive: true, force: true, maxRetries: 5 })
  }
}
