import { execFile, spawn } from 'node:child_process'
import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve, posix, win32 } from 'node:path'
import { promisify } from 'node:util'
export const rootPath = (value) =>
  resolve(value || process.env.STORYBENCH_ROOT || join(homedir(), 'Storybench'))

const exec = promisify(execFile)
export function windowsEnvValue(env, name) {
  const key = Object.keys(env).find((key) => key.toUpperCase() === name)
  return key === undefined ? undefined : env[key]
}
const windowsPathDirs = (value = '') =>
  value
    .split(';')
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(win32.isAbsolute)

// Finder and desktop MCP clients don't normally source the user's shell profile.
// Prefer explicit PATH entries, then try the native and alternate Homebrew prefixes.
export function runtimeEnv(
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  node = process.execPath
) {
  if (platform === 'win32') {
    const result = { ...env }
    const dirs = windowsPathDirs(windowsEnvValue(result, 'PATH'))
    for (const key of Object.keys(result)) if (key.toUpperCase() === 'PATH') delete result[key]
    // Locate the Windows package's media tools relative to Node. This also covers
    // stdio MCP sessions started directly with the bundled node.exe.
    const runtime = win32.dirname(node)
    const media = [
      'media/ffmpeg/bin',
      'media/poppler/Library/bin',
      'media/production/python/Scripts',
      'media/production/uv',
      'media/production/ucrt64/bin'
    ]
      .map((dir) => win32.resolve(runtime, '..', dir))
      .filter(existsSync)
    const tessdata = win32.resolve(runtime, '../media/production/ucrt64/share/tessdata')
    if (existsSync(tessdata) && !windowsEnvValue(env, 'TESSDATA_PREFIX'))
      result.TESSDATA_PREFIX = tessdata
    const prefixes = [runtime, ...media]
    const keys = new Set(prefixes.map((dir) => dir.toLowerCase()))
    result.PATH = [...prefixes, ...dirs.filter((dir) => !keys.has(dir.toLowerCase()))].join(';')
    return result
  }
  if (platform !== 'darwin') return env
  const dirs = (env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin').split(':').filter(Boolean)
  const brew = ['/opt/homebrew/bin', '/usr/local/bin']
  if (arch === 'x64') brew.reverse()
  return { ...env, PATH: [...new Set([...dirs, ...brew])].join(':') }
}

export function executable(file) {
  try {
    accessSync(file, constants.X_OK)
    return statSync(file).isFile()
  } catch {
    return false
  }
}

// Returning undefined lets Playwright use its own installed headless shell.
export function chromiumExecutable({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  available = executable,
  bundled
} = {}) {
  if (env.CHROMIUM) return env.CHROMIUM
  const candidates = []
  if (platform === 'darwin') {
    for (const app of ['Google Chrome', 'Chromium', 'Brave Browser', 'Microsoft Edge']) {
      for (const dir of ['/Applications', posix.join(home, 'Applications')]) {
        candidates.push(posix.join(dir, app + '.app', 'Contents', 'MacOS', app))
      }
    }
    for (const dir of runtimeEnv(env, platform).PATH.split(':')) {
      if (posix.isAbsolute(dir)) candidates.push(posix.join(dir, 'chromium'))
    }
  } else if (platform === 'linux') {
    candidates.push('/usr/bin/chromium', '/usr/bin/google-chrome', '/usr/bin/chromium-browser')
  } else if (platform === 'win32') {
    const places = [
      ['Google/Chrome', 'chrome.exe'],
      ['Chromium', 'chrome.exe'],
      ['BraveSoftware/Brave-Browser', 'brave.exe'],
      ['Microsoft/Edge', 'msedge.exe']
    ]
    // Stdio clients may omit ProgramFiles(x86), where Windows ships Edge.
    const drive =
      windowsEnvValue(env, 'SYSTEMDRIVE') ||
      win32.parse(windowsEnvValue(env, 'SYSTEMROOT') || '').root ||
      'C:'
    const roots = [
      windowsEnvValue(env, 'PROGRAMFILES') || win32.join(drive, '\\Program Files'),
      windowsEnvValue(env, 'PROGRAMFILES(X86)') || win32.join(drive, '\\Program Files (x86)'),
      windowsEnvValue(env, 'LOCALAPPDATA') || win32.join(home, 'AppData', 'Local')
    ].filter(win32.isAbsolute)
    for (const [app, name] of places) {
      for (const root of roots) candidates.push(win32.join(root, app, 'Application', name))
    }
    for (const dir of windowsPathDirs(windowsEnvValue(env, 'PATH'))) {
      for (const name of new Set(places.map(([, name]) => name))) candidates.push(win32.join(dir, name))
    }
  }
  if (bundled) candidates.push(bundled)
  return candidates.find(available)
}

// Targets are constructed by the app. No user-supplied commands.
export async function openLocal(target) {
  if (process.platform === 'win32') {
    const powershell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
    await exec(
      powershell,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Start-Process -FilePath $env:STORYBENCH_OPEN_TARGET -ErrorAction Stop'
      ],
      { env: { ...process.env, STORYBENCH_OPEN_TARGET: target }, timeout: 10000, windowsHide: true }
    )
    return
  }
  return new Promise((ok, fail) => {
    const command = process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open'
    const child = spawn(command, [target], { stdio: 'ignore', detached: true })
    child.once('error', fail)
    child.once('spawn', () => {
      child.unref()
      ok()
    })
  })
}

const pickerTimeout = 30 * 60000
const pickerTitle = 'Import into Source · originals are moved'

function pickerLines(stdout, separator = /\r?\n/) {
  return stdout
    .split(separator)
    .map((line) => line.trim())
    .filter((line) => line && isAbsolute(line))
}

// A native dialog on this computer chooses existing files by path. Returns
// an empty list on cancel. The browser can't reveal where a file came from.
export async function pickFiles({ platform = process.platform, env = process.env } = {}) {
  const cancelled = (error) => error?.code === 1 || error?.code === -128
  const run = async (file, args, options = {}) => {
    try {
      return (await exec(file, args, { timeout: pickerTimeout, maxBuffer: 4 << 20, ...options })).stdout
    } catch (error) {
      if (cancelled(error)) return ''
      throw error
    }
  }
  if (platform === 'win32') {
    const powershell = join(
      env.SystemRoot || 'C:\\Windows',
      'System32/WindowsPowerShell/v1.0/powershell.exe'
    )
    const script = [
      '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
      'Add-Type -AssemblyName System.Windows.Forms',
      '$d = New-Object System.Windows.Forms.OpenFileDialog',
      '$d.Multiselect = $true',
      '$d.Title = $env:STORYBENCH_PICKER_TITLE',
      "if ($d.ShowDialog() -eq 'OK') { $d.FileNames }"
    ].join('; ')
    const out = await run(
      powershell,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-Command', script],
      {
        env: { ...env, STORYBENCH_PICKER_TITLE: pickerTitle },
        windowsHide: true
      }
    )
    return out
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => win32.isAbsolute(line))
  }
  if (platform === 'darwin') {
    const out = await run('/usr/bin/osascript', [
      '-e',
      `set picked to choose file with prompt "${pickerTitle}" with multiple selections allowed`,
      '-e',
      'set out to ""',
      '-e',
      'repeat with f in picked',
      '-e',
      'set out to out & POSIX path of f & linefeed',
      '-e',
      'end repeat',
      '-e',
      'return out'
    ])
    return pickerLines(out)
  }
  const dirs = (env.PATH || '/usr/bin:/bin').split(':').filter(isAbsolute)
  const find = (name) => dirs.map((dir) => join(dir, name)).find(executable)
  const kdialog = find('kdialog')
  if (kdialog)
    return pickerLines(
      await run(kdialog, [
        '--title',
        pickerTitle,
        '--getopenfilename',
        env.HOME || '/',
        '--multiple',
        '--separate-output'
      ])
    )
  const zenity = find('zenity')
  if (zenity)
    return pickerLines(
      await run(zenity, ['--file-selection', '--multiple', '--separator=\n', '--title=' + pickerTitle])
    )
  throw Object.assign(
    new Error('No file picker found. Install kdialog or zenity, or ask your agent to import.'),
    {
      status: 501,
      statusCode: 501
    }
  )
}
