import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { latestRelease, updateService } from '../lib/updates.js'

const current = 'v2.0.0-alpha.9'
const version = 'v2.0.0-alpha.10'
const repository = 'jedbjorn/storybench-next'
const index = 'https://api.github.com/repos/' + repository + '/releases?per_page=100'
const releases = 'https://github.com/' + repository + '/releases'
const base = releases + '/download/' + version + '/'
const file = 'Storybench-update.json'
const source = 'Storybench-source.tar.gz'
const installer = 'Storybench-Setup-x64.exe'
const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const plugins = { current: 'bundled' }
const bytes = (name) => Buffer.from('fixture: ' + name)
const hash = (name) => createHash('sha256').update(bytes(name)).digest('hex')

function signed(fields = {}) {
  const assets = { [source]: hash(source), [installer]: hash(installer) }
  const manifest = JSON.stringify({ repository, version, assets, ...fields })
  const signature = sign(null, Buffer.from(manifest), privateKey).toString('base64')
  return JSON.stringify({ manifest, signature })
}

function fixture(options = {}) {
  const assets = [file, source, installer].map((name) => ({ name }))
  const calls = [],
    installs = []
  const responses = {
    [index]: JSON.stringify([{ tag_name: version, prerelease: true, assets }]),
    [base + file]: signed(),
    [base + source]: bytes(source),
    [base + installer]: bytes(installer)
  }
  const update = updateService({
    current,
    key: publicKey,
    platform: 'linux',
    async get(url, limit) {
      calls.push([url, limit])
      assert.ok(Object.hasOwn(responses, url), url)
      const body = responses[url]
      if (body instanceof Error) throw body
      return body
    },
    install: (...args) => installs.push(args),
    plugins: () => null,
    highWater: () => 0,
    ...options
  })
  return {
    responses,
    calls,
    installs,
    check: () => update({ action: 'check' }),
    install: (fields) => update({ action: 'install', version, confirm: true, ...fields })
  }
}

test('release selection orders numeric versions and respects stable and alpha channels', () => {
  const stable = { tag_name: 'v2.0.0' }
  const alpha = { tag_name: version, prerelease: true }
  const tags = ['2.0.1', 'v3.0', 'v3.0.01', 'v4.0.0-beta.1', 'v3.0.0-alpha.01', 'v9.0.0/path', null]
  const invalid = tags.map((tag_name) => ({ tag_name }))
  invalid.push({ tag_name: 'v9.0.0', draft: true })
  assert.equal(latestRelease([...invalid, alpha, { tag_name: current }], current), alpha)
  assert.equal(latestRelease([alpha, stable], current), stable)
  assert.equal(latestRelease([alpha, stable], stable.tag_name), undefined)
  const newer = [{ tag_name: 'v2.2.0', prerelease: true }, { tag_name: 'v2.10.0-alpha.1' }]
  assert.equal(latestRelease(newer, stable.tag_name), undefined)
  assert.equal(latestRelease(newer, current), newer[1])
})

for (const platform of ['linux', 'darwin', 'win32']) {
  test(platform + ' installs only the confirmed platform asset', async () => {
    const windows = platform === 'win32'
    const name = windows ? installer : source
    const f = fixture({ platform })
    await assert.rejects(f.install(), /confirm/)
    const url = releases + '/tag/' + version
    assert.deepEqual(await f.check(), { current, version, url, windows, ready: true, plugins })
    await assert.rejects(f.install({ confirm: 'true' }), /confirm/)
    await assert.rejects(f.install({ version: current }), /confirm/)
    assert.deepEqual(await f.install(), { installed: version, windows })
    await assert.rejects(f.install(), /confirm/)
    assert.deepEqual(f.calls, [
      [index, 4_000_000],
      [base + file, 16384],
      [base + name, windows ? 160_000_000 : 32_000_000]
    ])
    assert.deepEqual(f.installs, [[bytes(name), version]])
  })
}

test('no newer release, unavailable installers and incomplete asset lists never offer installation', async () => {
  const f = fixture()
  f.responses[index] = '[]'
  assert.deepEqual(await f.check(), { current, plugins })
  for (const name of [file, source]) {
    f.responses[index] = JSON.stringify([{ tag_name: version, assets: [{ name }] }])
    assert.equal((await f.check()).ready, false)
    await assert.rejects(f.install(), /confirm/)
  }
  assert.equal((await fixture({ install: null }).check()).ready, false)
  assert.ok(f.calls.every(([url]) => url === index))
})

test('rejects invalid signatures and manifests for other repositories, versions or assets', async () => {
  const f = fixture()
  // Keep the parsed manifest valid while changing the bytes that were signed.
  const tampered = JSON.parse(signed())
  tampered.manifest += ' '
  f.responses[base + file] = JSON.stringify(tampered)
  await assert.rejects(f.check(), /Invalid Storybench update signature/)
  await assert.rejects(f.install(), /confirm/)
  for (const body of [
    signed({ repository: 'someone/else' }),
    signed({ version: current }),
    signed({ assets: { [installer]: hash(installer) } }),
    signed({ assets: { [source]: 'invalid' } })
  ]) {
    f.responses[base + file] = body
    await assert.rejects(f.check(), /Invalid Storybench update manifest/)
    await assert.rejects(f.install(), /confirm/)
  }
  assert.deepEqual(f.installs, [])
})

test('failed and corrupted downloads never install, and a failed recheck clears the old offer', async () => {
  const f = fixture()
  await f.check()
  f.responses[base + source] = new Error('offline')
  await assert.rejects(f.install(), /offline/)
  f.responses[base + source] = Buffer.from('damaged')
  await assert.rejects(f.install(), /checksum mismatch/)
  f.responses[index] = new Error('offline')
  await assert.rejects(f.check(), /offline/)
  await assert.rejects(f.install(), /confirm/)
  assert.deepEqual(f.installs, [])
})

test('checks share one request, busy work blocks installation before and after the download', async () => {
  let busy = true
  const f = fixture({ busy: () => busy })
  const checks = Promise.all([f.check(), f.check()])
  await assert.rejects(f.install(), /confirm/)
  await checks
  await assert.rejects(f.install(), /active work/)
  assert.equal(f.calls.length, 2)
  busy = false
  const download = Promise.withResolvers()
  f.responses[base + source] = download.promise
  const pending = f.install()
  await assert.rejects(f.install(), /already in progress/)
  await assert.rejects(f.check(), /already in progress/)
  busy = true
  download.resolve(bytes(source))
  await assert.rejects(pending, /active work/)
  assert.deepEqual(f.installs, [])
  assert.equal(f.calls.length, 3)
})
