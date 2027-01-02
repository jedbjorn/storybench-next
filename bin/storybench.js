#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { constants } from 'node:os'
import { join, resolve } from 'node:path'

const executable = process.platform === 'win32' ? 'storybench.exe' : 'storybench'
const target = process.env.CARGO_TARGET_DIR || join(import.meta.dirname, '..', 'target')
const binary = resolve(process.env.STORYBENCH_BIN || join(target, 'release', executable))

function launchError(error) {
  console.error(`Could not launch Storybench at ${binary}: ${error.message}`)
  if (error.code === 'ENOENT' && !process.env.STORYBENCH_BIN) {
    console.error('Build the development binary with cargo build --locked --release --bin storybench.')
  }
  process.exitCode = 1
}

try {
  const child = spawn(binary, process.argv.slice(2), { stdio: 'inherit' })
  const interrupt = () => {
    // The Windows console sends Ctrl+C to the child too. child.kill would force it to exit.
    if (process.platform !== 'win32') child.kill('SIGINT')
  }
  const terminate = () => child.kill('SIGTERM')
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', terminate)
  child.once('close', () => {
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', terminate)
  })
  child.once('error', launchError)
  child.once('exit', (code, signal) => {
    process.exitCode = code ?? 128 + constants.signals[signal]
  })
} catch (error) {
  launchError(error)
}
