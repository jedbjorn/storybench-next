import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { browser } from '../matrix.mjs'
import { installBrowserFixtures } from './fixtures.mjs'

const inputs = [
  ...Object.keys(browser).map((name) => (name === 'browser' ? 'browser.js' : name + '.browser.js')),
  'server.test.js',
  'html-host.test.js',
  'browser-driver.js',
  'test-platform.js',
  'chat-leads.js',
  'canva-fixture.js',
  'plugin-setup.test.js'
].sort()

// SHA256 of the sorted fixture SHA256s (one hex digest per line). Inventory
// checks this pin against Git. Source releases need no repository metadata.
export function checkInputs(read) {
  const digest = createHash('sha256')
  for (const file of inputs) {
    digest.update(
      createHash('sha256')
        .update(read('test/' + file))
        .digest('hex') + '\n'
    )
  }
  assert.equal(
    digest.digest('hex'),
    '795a3c07dcb2817e98be4059249b4862b458d1681adb6a90e41c62d3ab79d3b3',
    'Browser inputs differ from c5abffb'
  )
}

function copy(root, destination, names) {
  execFileSync('cp', ['-R', '--reflink=auto', '--', ...names, destination], { cwd: root })
}

export function nativeSnapshot(repo, target) {
  mkdirSync(target, { recursive: true })
  copy(repo, target, ['web', 'examples', 'plugins', 'package.json', 'package-lock.json'])
  installBrowserFixtures(repo, target)
  const tests = join(target, 'test')
  mkdirSync(tests)
  copy(join(repo, 'test'), tests, inputs)
  checkInputs((file) => readFileSync(join(target, file)))
  const leads = join(tests, 'chat-leads.js')
  const body = readFileSync(leads, 'utf8')
  const old = "'**/api/changes'"
  assert.equal(body.split(old).length, 3)
  writeFileSync(leads, body.replaceAll(old, "'**/api/changes?**'"))
}

// The standalone runners archive the old web directory beside their binaries,
// which takes precedence over current resources. Replace only their archive
// acquisition in private copies. Preserve their builds, adapters, dependency
// checks, process isolation, timeouts, teardown and assertion checks.
export function nativeRunner(repo, trial, group) {
  const root = join(trial, 'runners')
  mkdirSync(root, { recursive: true })
  const harness = join(repo, 'test/rust')
  copy(harness, root, [group])
  if (group !== 'presentations') copy(harness, root, ['app.mjs', 'fixtures.mjs'])
  const driver = join(root, group, 'run.mjs')
  const src = readFileSync(driver, 'utf8')
  const anchor = "resolve(import.meta.dirname, '../../..')"
  assert.equal(src.split(anchor).length, 2)
  writeFileSync(
    driver,
    src.replace(anchor, () => JSON.stringify(repo))
  )
  const file = group === 'presentations' ? join(root, group, 'prepare.mjs') : driver
  const body = readFileSync(file, 'utf8')
  const archive =
    /  const (?:archive|frozen) = execFileSync\(\s*'git',\s*\[\s*'archive',[^;]*?  execFileSync\('tar', \['-xf', '-', '-C', (snapshot|frozen)\], \{ input: (?:archive|frozen) \}\)/g
  const matches = [...body.matchAll(archive)]
  assert.equal(matches.length, 1, 'Check archive setup for ' + group)
  writeFileSync(
    file,
    'import { nativeSnapshot } from ' +
      JSON.stringify(import.meta.url) +
      '\n' +
      body.replace(archive, '  nativeSnapshot(repo, $1)')
  )
  return driver
}
