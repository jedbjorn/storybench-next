import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'

export async function windowsUpdate(bytes) {
  const cwd = await mkdtemp(join(tmpdir(), 'Storybench-'))
  const file = join(cwd, 'Storybench-Setup-x64.exe')
  try {
    await writeFile(file, bytes, { flag: 'wx' })
    await new Promise((ok, fail) => {
      const verifier = spawn(
        join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
        [
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          join(import.meta.dirname, 'update.ps1'),
          file,
          createHash('sha256').update(bytes).digest('hex'),
          String(process.ppid)
        ],
        { cwd, detached: true, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
      )
      verifier.once('error', fail)
      verifier.once('exit', () =>
        fail(Error('Could not verify the Windows installer and its publisher.'))
      )
      // The helper waits for the tray mutex to be released before starting Setup.
      const lines = createInterface({ input: verifier.stdout })
      lines.on('line', (line) => {
        if (line !== 'READY') return
        lines.close()
        verifier.stdout.destroy()
        verifier.unref()
        ok()
      })
    })
  } catch (error) {
    await rm(cwd, { recursive: true, force: true })
    throw error
  }
}
