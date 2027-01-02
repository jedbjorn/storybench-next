import { spawnSync } from 'node:child_process'
import { join, resolve } from 'node:path'

const repo = resolve(import.meta.dirname, '..')
const env = { ...process.env }
const mode = process.argv[2] ?? 'source'
const tests = ['test/rust-launch.js']

function run(command, args) {
  const result = spawnSync(command, args, { cwd: repo, env, stdio: 'inherit' })
  if (result.error) {
    console.error(result.error.message)
    process.exit(1)
  }
  if (result.status !== 0) process.exit(result.status ?? 1)
}

if (mode === 'source') {
  env.CARGO_NET_OFFLINE ||= 'true'
  env.STORYBENCH_TEST_NODE ||= process.execPath
  run('cargo', ['test', '--locked', '--jobs', '4', '--workspace'])
  run('cargo', ['build', '--locked', '--jobs', '4', '--bin', 'storybench'])
  const executable = process.platform === 'win32' ? 'storybench.exe' : 'storybench'
  env.STORYBENCH_BIN = resolve(repo, env.CARGO_TARGET_DIR || 'target', 'debug', executable)
  env.STORYBENCH_TEST_RESOURCES = ''
  tests.push('test/feedback-wire.native.js', 'test/opencode-managed.native.js')
} else if (mode === 'package') {
  if (!env.STORYBENCH_BIN || !env.STORYBENCH_TEST_RESOURCES) {
    console.error(
      'Set STORYBENCH_BIN and STORYBENCH_TEST_RESOURCES to the packaged executable and payload root.'
    )
    process.exit(1)
  }
  for (const name of ['STORYBENCH_BIN', 'STORYBENCH_TEST_RESOURCES']) {
    env[name] = resolve(env[name])
  }
} else {
  console.error('Usage: node test/current-check.mjs [source|package]')
  process.exit(1)
}

run(process.execPath, ['--test', ...tests.map((file) => join(repo, file))])
