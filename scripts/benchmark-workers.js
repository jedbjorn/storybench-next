import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { realpathSync } from 'node:fs'
import { join } from 'node:path'
import { frozenBenchmark, nativeBinary, nativeIdentity, repo } from './benchmark-runtime.mjs'

const [mode, checkout = '.', ...rest] = process.argv.slice(2)
if (mode === '--offline') {
  const binary = nativeBinary()
  console.log(JSON.stringify(nativeIdentity(binary)))
  const child = spawn(process.execPath, [join(repo, 'test/client-parity/run.mjs'), 'native', 'worker'], {
    cwd: repo,
    env: { ...process.env, STORYBENCH_BIN: binary },
    stdio: 'inherit',
    windowsHide: true
  })
  const [code, signal] = await once(child, 'close')
  if (signal) throw Error(`Native worker check exited on ${signal}`)
  process.exitCode = code
} else if (mode === '--live') {
  const target = realpathSync(checkout)
  // The documented current-checkout argument selects the frozen backend.
  // Explicit older checkouts still work with the historical server callback.
  if (target !== repo) console.error('Historical backend ' + target)
  await frozenBenchmark('benchmark-workers.js', [mode, target === repo ? '.' : target, ...rest])
} else {
  console.log(
    'Use --offline for the native synthetic-client check or --live [historical checkout] [65|150] for the metered JavaScript control.'
  )
}
