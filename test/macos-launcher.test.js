import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { cp, mkdtemp, mkdir, writeFile, readFile, symlink, lstat, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { probe } from '../lib/instance.js'

test('Finder opens only an existing matching loopback library', async (t) => {
  const identity = { app: 'storybench-next', root: tmpdir() }
  let status = 200
  let body = JSON.stringify(identity)
  const server = createServer((req, res) => {
    assert.equal(req.url, '/api/identity')
    res.writeHead(status, { Location: '/redirect' })
    res.end(body)
  })
  t.after(() => server.close())
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok))
  const port = server.address().port
  const check = () => probe(tmpdir(), port)
  assert.equal(await check(), 'open')
  await assert.rejects(probe('/another library', port), /busy/)
  status = 302
  await assert.rejects(check(), /busy/)
  status = 200
  for (body of ['invalid', ' '.repeat(10000), JSON.stringify({ ...identity, app: 'other' })]) {
    await assert.rejects(check(), /busy/)
  }
  await new Promise((ok) => server.close(ok))
  assert.equal(await check(), 'start')
})

test(
  'macOS CLI survives a minimal client environment and uninstall protects libraries',
  { skip: process.platform === 'win32' },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'mac test $-'))
    t.after(() => rm(home, { recursive: true, force: true }))
    const base = join(home, '.local/share/storybench-next')
    const release = join(base, 'release-current')
    const older = join(base, 'release-older')
    const app = join(home, 'Applications/Storybench Next.app')
    const launcher = join(home, '.local/bin/storybench-next')
    const env = { HOME: home, PATH: home + ':/usr/bin:/bin' }
    const uninstall = () =>
      execFileSync('/bin/bash', ['scripts/install-macos.sh', '--uninstall'], { env, stdio: 'pipe' })
    await writeFile(join(home, 'uname'), '#!/bin/sh\necho Darwin\n', { mode: 0o700 })
    for (const dir of [release, older]) {
      await mkdir(dir, { recursive: true })
      await writeFile(join(dir, '.storybench-release'), 'storybench-next:' + dir)
    }
    await mkdir(join(older, '.storybench'))
    await mkdir(dirname(launcher), { recursive: true })
    await mkdir(dirname(app), { recursive: true })
    await writeFile(app, 'unrelated')
    await symlink('release-current', join(base, 'current'))
    await symlink(join(base, 'current/scripts/macos/cli'), launcher)
    await symlink(resolve('scripts'), join(release, 'scripts'))
    await symlink(resolve('bin'), join(release, 'bin'))
    await writeFile(join(release, 'runtime-path'), dirname(process.execPath))
    const help = execFileSync('/bin/bash', [launcher, '--help'], { env, encoding: 'utf8' })
    assert.ok(help.includes(join(home, 'Storybench')))
    const alt = join(home, 'client')
    const fromClient = execFileSync(launcher, ['--help'], {
      env: { ...env, HOME: alt },
      encoding: 'utf8'
    })
    assert.ok(fromClient.includes(join(alt, 'Storybench')))
    assert.throws(uninstall, /Preserving unrelated item/)
    assert.equal(await readFile(app, 'utf8'), 'unrelated')
    await rm(app)
    await symlink(join(base, 'current/Storybench Next.app'), app)
    // Exercise runtime verification independently of the native code signing tools.
    await mkdir(join(release, 'Storybench Next.app'))
    await writeFile(join(home, 'codesign'), '#!/bin/sh\nexit 0\n', { mode: 0o700 })
    // A ZIP extractor may discard executable permissions on both installer scripts.
    const archive = join(home, 'Archive')
    await mkdir(join(archive, 'scripts'), { recursive: true })
    for (const script of ['install.sh', 'scripts/install-macos.sh'])
      await writeFile(join(archive, script), await readFile(script), { mode: 0o600 })
    const verify = () =>
      execFileSync('/bin/bash', ['install.sh', '--verify'], { cwd: archive, env, stdio: 'pipe' })
    assert.throws(verify, /Cannot load the Storybench runtime/)
    await symlink(resolve('lib'), join(release, 'lib'))
    verify()
    // New releases have a physical app, replacing the older symlink.
    await rm(app)
    const original = join(release, 'Storybench Next.app')
    await mkdir(join(original, 'Contents/Resources'), { recursive: true })
    await writeFile(join(original, 'Contents/Resources/storybench-launcher'), base + '\n')
    await cp(original, app, { recursive: true })
    assert.ok(!(await lstat(app)).isSymbolicLink())
    verify()
    const edited = join(app, 'custom-file')
    await writeFile(edited, 'preserve')
    assert.throws(verify, /changed application/)
    assert.throws(uninstall, /changed application/)
    assert.equal(await readFile(edited, 'utf8'), 'preserve')
    await rm(edited)
    uninstall()
    for (const item of [release, launcher, app, join(base, 'current')])
      await assert.rejects(lstat(item), { code: 'ENOENT' })
    assert.ok((await lstat(join(older, '.storybench'))).isDirectory())
  }
)

test('macOS compiles the menu bar applet', { skip: process.platform !== 'darwin' }, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'storybench-compile-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const bundle = join(temp, 'Storybench Next.app')
  execFileSync('/usr/bin/osacompile', ['-x', '-s', '-o', bundle, 'scripts/macos/Storybench.applescript'])
  assert.ok((await lstat(join(bundle, 'Contents/MacOS/applet'))).isFile())
})
