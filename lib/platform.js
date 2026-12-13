import { spawn } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
export const rootPath = (value) =>
  resolve(value || process.env.STORYBENCH_ROOT || join(homedir(), 'Storybench'))

// Finder and desktop MCP clients don't normally source the user's shell profile.
// Prefer explicit PATH entries, then try the native and alternate Homebrew prefixes.
export function runtimeEnv(env = process.env, platform = process.platform, arch = process.arch) {
  if (platform !== 'darwin') return env
  const dirs = (env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin').split(':').filter(Boolean)
  const brew = ['/opt/homebrew/bin', '/usr/local/bin']
  if (arch === 'x64') brew.reverse()
  return { ...env, PATH: [...new Set([...dirs, ...brew])].join(':') }
}

function executable(file) {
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
      for (const dir of ['/Applications', join(home, 'Applications')]) {
        candidates.push(join(dir, app + '.app', 'Contents', 'MacOS', app))
      }
    }
    for (const dir of runtimeEnv(env, platform).PATH.split(':')) {
      if (isAbsolute(dir)) candidates.push(join(dir, 'chromium'))
    }
  } else if (platform === 'linux') {
    candidates.push('/usr/bin/chromium', '/usr/bin/google-chrome', '/usr/bin/chromium-browser')
  }
  if (bundled) candidates.push(bundled)
  return candidates.find(available)
}

// Targets are constructed by the app. No user-supplied commands.
export function openLocal(target) {
  return new Promise((ok, fail) => {
    const command =
      process.platform === 'darwin'
        ? '/usr/bin/open'
        : process.platform === 'win32'
          ? 'explorer.exe'
          : 'xdg-open'
    const child = spawn(command, [target], { stdio: 'ignore', detached: true })
    child.once('error', fail)
    child.once('spawn', () => {
      child.unref()
      ok()
    })
  })
}
