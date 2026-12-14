import { execFileSync } from 'node:child_process'
import { copyFile, link, symlink } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { test } from 'node:test'

export const windows = process.platform === 'win32'
export const directoryLink = windows ? 'junction' : 'dir'
export const python = windows ? 'python' : 'python3'
export const clientName = (executable) => basename(executable, windows ? '.exe' : '')
export const shellFixture = {
  skip:
    windows && 'The fixture is a POSIX executable script. Use the native client integration on Windows.'
}
export const nativeFixtureTest = (name, callback) => test(name, shellFixture, callback)

export function powershell(script, variables = {}) {
  return execFileSync(
    join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '[Console]::OutputEncoding = [Text.Encoding]::UTF8; ' + script
    ],
    { env: { ...process.env, ...variables }, encoding: 'utf8' }
  )
}

export function captureFromCommand(command, output) {
  if (windows) {
    return powershell(
      `Invoke-Expression ($env:FRAME_COMMAND + " --output '" + $env:FRAME_OUTPUT.Replace("'", "''") + "'")`,
      { FRAME_COMMAND: command, FRAME_OUTPUT: output }
    )
  }
  return execFileSync('/bin/sh', ['-c', command + ' --output "$1"', 'frame', output])
}

export async function fixtureClient(directory, id) {
  const file = join(directory, id + (windows ? '.exe' : ''))
  if (windows) {
    try {
      await link(process.execPath, file)
    } catch (error) {
      if (error.code !== 'EXDEV') throw error
      await copyFile(process.execPath, file)
    }
  } else {
    await symlink(process.execPath, file)
  }
  return file
}
