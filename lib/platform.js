import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
export const rootPath = (value) =>
  resolve(value || process.env.STORYBENCH_ROOT || join(homedir(), 'Storybench'))
// Targets are constructed by the app. No user-supplied commands.
export function openLocal(target) {
  return new Promise((ok, fail) => {
    const command =
      process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer.exe' : 'xdg-open'
    const child = spawn(command, [target], { stdio: 'ignore', detached: true })
    child.once('error', fail)
    child.once('spawn', () => {
      child.unref()
      ok()
    })
  })
}
