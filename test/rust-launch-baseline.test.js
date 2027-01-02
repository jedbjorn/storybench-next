import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const launcher = join(import.meta.dirname, 'rust-launch-baseline.js')

test('frozen fixtures use short real paths and both trial directories are cleaned up', (t) => {
  const caller = mkdtempSync(join(realpathSync(tmpdir()), 'baseline-check-'))
  t.after(() => rmSync(caller, { recursive: true, force: true }))

  mkdirSync(join(caller, '.claude'))
  writeFileSync(
    join(caller, '.claude', 'settings.json'),
    JSON.stringify({ enabledPlugins: { 'ancestor@fixture': true } })
  )
  const cache = join('.cache', 'custom archive cache')
  const output = 'retained screenshots'
  const probe = join(caller, 'probe.mjs')
  writeFileSync(
    probe,
    `import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'

const home = homedir()
const temp = tmpdir()
const library = process.env.STORYBENCH_ROOT
const scratch = dirname(temp)
for (const path of [home, temp, library]) {
  assert.equal(dirname(path), scratch)
  assert.ok(path.split(sep).every((part) => !part.startsWith('.')), path)
}
assert.equal(realpathSync(home), home)
assert.equal(realpathSync(temp), temp)

const workspace = mkdtempSync(join(temp, 'storybench claude-'))
const { claudeToolSettings } = await import(pathToFileURL(resolve('lib/chat-tool-scope.js')))
assert.equal(claudeToolSettings(workspace).enabledPlugins, undefined)

if (process.platform === 'linux') {
  const fixture = mkdtempSync(join(temp, 'storybench $-'))
  const socket = join(fixture, '.local/share/storybench-next/desktop.sock')
  assert.ok(Buffer.byteLength(socket) <= 107, socket)
}

mkdirSync(process.env.STORYBENCH_TEST_OUTPUT, { recursive: true })
console.log(JSON.stringify({ scratch, archive: dirname(process.cwd()) }))
process.exitCode = Number(process.env.STORYBENCH_TEST_PROBE_EXIT)
`
  )

  for (const status of [0, 17]) {
    const result = spawnSync(process.execPath, [launcher, 'browser', probe], {
      cwd: caller,
      env: {
        ...process.env,
        TMPDIR: caller,
        TMP: caller,
        TEMP: caller,
        STORYBENCH_TEST_CACHE: cache,
        STORYBENCH_TEST_OUTPUT: output,
        STORYBENCH_TEST_PROBE_EXIT: String(status)
      },
      encoding: 'utf8'
    })
    assert.ifError(result.error)
    assert.equal(result.status, status, result.stdout + result.stderr)
    const { scratch, archive } = JSON.parse(result.stdout.trim().split('\n').at(-1))
    assert.deepEqual(readdirSync(join(caller, cache)), [])
    assert.equal(existsSync(scratch), false)
    assert.equal(existsSync(join(caller, output)), true)
    assert.ok(archive.startsWith(join(caller, cache, 'legacy-')), archive)
  }
})
